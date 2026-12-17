/**
 * ACT-25 / DPIA action DA14 — end-to-end test of the safeguarding controls the DPIA relies on.
 *
 *   1. A driver's access to a member's details ends at safeguarding sign-off.
 *   2. Concern alerts reach the safeguarding lead AND the deputy (ACT-22).
 *   3. Drivers whose checks have expired are never invited (and can't accept an old invite).
 *   4. Notifications hold no personal details where they can be seen by others
 *      (phone/desktop alerts), and no notification on any channel carries health data or a home address.
 *
 * Runs against a real Postgres database, like the journey test:
 *   TEST_DATABASE_URL=postgresql://psebc:psebc@localhost:5432/psebc_test npx vitest run test/act-25-dpia-e2e.test.ts
 *
 * The final test prints an evidence summary for Oromona to record in the DPIA (ACT-25 "record evidence").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { authenticator } from 'otplib';
import type { Express } from 'express';
import { assertDisposableDatabase } from './support/disposable-db';

const DB = process.env.TEST_DATABASE_URL ?? 'postgresql://psebc:psebc@localhost:5432/psebc_test';
process.env.DATABASE_URL = DB;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-that-is-long-enough-123456';
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.RUN_SCHEDULER = 'false';
process.env.NOTIFY_EMAIL_DRIVER = 'none';
process.env.NOTIFY_SMS_DRIVER = 'none';
process.env.VAPID_PUBLIC_KEY = 'BOrCuS0f0qMcFSmo6QuSbxBo0kLZE0CHqwFWlSaaXJ-mBnu-jMr9cl3zHk4_Gx6qWJvKdKmD8jN5QXJfiGwDeQ0';
process.env.VAPID_PRIVATE_KEY = 'test-private-key';

const { createApp } = await import('../src/app');
const { getDb, closeDb } = await import('../src/db/client');
const query = async <T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> => (await getDb().$client.query(text, params)).rows as T[];
const { seed } = await import('../src/db/seed');
const jobs = await import('../src/jobs/tasks');
const { flushOutbox } = await import('../src/services/notify');
const pushSent: { endpoint: string; payload: { title: string; body: string; url: string; tag: string } }[] = [];
(await import('../src/services/push')).setPushSender({
  async send(sub, payload) {
    pushSent.push({ endpoint: sub.endpoint, payload });
  },
});

const PASSWORD = 'ChangeMe-2026!';
type Agent = ReturnType<typeof request.agent>;
let app: Express;

const inDays = (d: number, h = 9, m = 45) => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + d);
  t.setUTCHours(h, m, 0, 0);
  return t.toISOString();
};
const dateIn = (d: number) => inDays(d).slice(0, 10);

// Margaret's personal details, as seeded. None of these may leak where the DPIA says they must not.
const MEMBER = {
  name: /Margaret|Evans/,
  address: /12 Example Road/,
  phone: /\+?44\s?7700\s?900456|07700\s?900456|\+447700900456/,
  health: /Diabetes|snack or drink|diabetes/,
  fullPostcode: /CF62\s?\dAA|CF62 \d[A-Z]{2}/,
};

const evidence: { check: string; result: string }[] = [];
const record = (check: string, result: string) => evidence.push({ check, result });

async function drainOutbox() {
  for (let i = 0; i < 100; i++) {
    await flushOutbox(500);
    const [left] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE delivered = false AND channel IN ('email','sms','push') AND attempts < 5`);
    if (left!.n === 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('outbox did not drain');
}

async function login(email: string): Promise<Agent> {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  if (res.body.next === 'mfa_setup') {
    const setup = await agent.post('/api/auth/mfa/setup').send();
    const v = await agent.post('/api/auth/mfa/verify').send({ code: authenticator.generate(setup.body.secret) });
    expect(v.status).toBe(200);
  }
  return agent;
}

async function subscribe(agent: Agent, name: string): Promise<string> {
  const endpoint = `https://push.example.test/${name}`;
  const res = await agent.post('/api/notifications/push-subscribe').send({ endpoint, keys: { p256dh: 'p256dh-key-for-tests-0123456789', auth: 'auth-key-1234' } });
  expect(res.status).toBe(201);
  return endpoint;
}

const ridePayload = (over: Record<string, unknown> = {}) => ({
  pickupAt: inDays(5),
  pickupFromHome: true,
  destination: 'Princes Street Church: Sunday service',
  returnNeeded: false,
  returnAt: null,
  companion: false,
  ...over,
});

const invitedNames = async (rideId: string) =>
  (await query<{ full_name: string }>(`SELECT d.full_name FROM ride_invites i JOIN drivers d ON d.id = i.driver_id WHERE i.ride_id = $1 AND i.status = 'sent' ORDER BY 1`, [rideId])).map((r) => r.full_name);

beforeAll(async () => {
  await assertDisposableDatabase(query);
  await query('DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await seed(() => undefined);
  app = createApp();
});

afterAll(async () => {
  // Evidence summary for the DPIA record (ACT-25: Oromona records the evidence).
  console.log('\nACT-25 evidence summary\n' + evidence.map((e, i) => `${i + 1}. ${e.check}: ${e.result}`).join('\n') + '\n');
  await closeDb();
});

describe('ACT-25 / DPIA DA14: end-to-end safeguarding controls', () => {
  let admin: Agent;
  let lead: Agent;
  let deputy: Agent;
  let margaret: Agent;
  let david: Agent;
  let peter: Agent;
  let rideId: string;
  const endpoints: Record<string, string> = {};

  it('setup: a deputy safeguarding login exists alongside the lead (ACT-22)', async () => {
    admin = await login('admin@psebc.example');
    lead = await login('mathias@psebc.example');
    const created = await admin.post('/api/admin/users').send({ email: 'deputy@psebc.example', fullName: 'Deputy Lead', role: 'safeguarding', phone: '07700 900111', password: PASSWORD });
    expect(created.status).toBe(201);
    deputy = await login('deputy@psebc.example');
    margaret = await login('margaret@psebc.example');
    david = await login('david@psebc.example');
    peter = await login('peter@psebc.example');
    for (const [name, agent] of Object.entries({ lead, deputy, david, peter, margaret })) endpoints[name] = await subscribe(agent, name);
    expect((await deputy.get('/api/concerns')).status).toBe(200); // the deputy has safeguarding access
    record('Deputy login', 'deputy created with safeguarding role, MFA enforced at first sign-in, can open the concerns list');
  });

  // ---------------------------------------------------------------- 3. expired drivers
  it('3a. a driver whose insurance has lapsed is not invited, even before the nightly expiry job runs', async () => {
    await query(`UPDATE drivers SET insurance_expiry = current_date - 1 WHERE full_name = 'Peter Morgan'`);
    const res = await margaret.post('/api/rides').send(ridePayload({ pickupAt: inDays(3, 10, 0) }));
    expect(res.status).toBe(201);
    const names = await invitedNames(res.body.id);
    expect(names).toContain('David Thomas');
    expect(names).not.toContain('Peter Morgan');
    expect(names).not.toContain('Helen Price'); // pending, never approved
    const why = await query(`SELECT 1 FROM audit_log WHERE details::text LIKE '%check_expired%'`);
    expect(why.length).toBeGreaterThan(0);
    record('Expired driver not invited', `Peter (insurance expired yesterday, status still "approved") not invited; invited: ${names.join(', ')}; reason "check_expired" audited`);
    // tidy up this ride so it doesn't affect the main trip
    await margaret.post(`/api/rides/${res.body.id}/cancel`).send({ reason: 'other' });
  });

  it('3b. the expiry job marks the driver Expired, withdraws open invites and tells safeguarding', async () => {
    const result = await jobs.checkDriverExpiry();
    expect(result.expired).toBeGreaterThanOrEqual(1);
    const [p] = await query<{ status: string }>(`SELECT status FROM drivers WHERE full_name = 'Peter Morgan'`);
    expect(p!.status).toBe('expired');
    const told = await query<{ email: string }>(`SELECT DISTINCT u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.kind = 'driver_expired' AND u.role = 'safeguarding'`);
    expect(told.map((t) => t.email).sort()).toEqual(['deputy@psebc.example', 'mathias@psebc.example']);
    record('Expiry job', 'Peter set to "expired" automatically; lead and deputy notified');
  });

  it('3c. a check that will have lapsed by the ride date blocks the invite', async () => {
    const [david0] = await query<{ dbs_renewal_date: string }>(`SELECT dbs_renewal_date FROM drivers WHERE full_name = 'David Thomas'`);
    await query(`UPDATE drivers SET dbs_renewal_date = current_date + 10 WHERE full_name = 'David Thomas'`);
    const res = await margaret.post('/api/rides').send(ridePayload({ pickupAt: inDays(14, 10, 0) }));
    expect(await invitedNames(res.body.id)).not.toContain('David Thomas');
    record('Future expiry', 'David (DBS renewal due in 10 days) not invited to a lift in 14 days');
    await margaret.post(`/api/rides/${res.body.id}/cancel`).send({ reason: 'other' });
    await query(`UPDATE drivers SET dbs_renewal_date = $1 WHERE full_name = 'David Thomas'`, [david0!.dbs_renewal_date]);
  });

  it('3d. a driver whose check lapses after the invite cannot accept it', async () => {
    const res = await margaret.post('/api/rides').send(ridePayload({ pickupAt: inDays(4, 10, 0) }));
    expect(await invitedNames(res.body.id)).toContain('David Thomas');
    const [david0] = await query<{ insurance_expiry: string }>(`SELECT insurance_expiry FROM drivers WHERE full_name = 'David Thomas'`);
    await query(`UPDATE drivers SET insurance_expiry = current_date - 1 WHERE full_name = 'David Thomas'`);
    await david.post('/api/drivers/me/lone-working').send();
    const accept = await david.post(`/api/rides/${res.body.id}/accept`).send();
    expect(accept.status).toBeGreaterThanOrEqual(400);
    const [r] = await query<{ driver_id: string | null }>(`SELECT driver_id FROM rides WHERE id = $1`, [res.body.id]);
    expect(r!.driver_id).toBeNull();
    record('Acceptance re-check', `David's insurance lapsed after the invite; accepting returned ${accept.status} and no driver was assigned`);
    await query(`UPDATE drivers SET insurance_expiry = $1 WHERE full_name = 'David Thomas'`, [david0!.insurance_expiry]);
    await margaret.post(`/api/rides/${res.body.id}/cancel`).send({ reason: 'other' });
  });

  // ---------------------------------------------------------------- main trip
  it('trip: an in-date driver accepts and, while the trip is live, sees what he needs (audited)', async () => {
    const res = await margaret.post('/api/rides').send(ridePayload());
    rideId = res.body.id;
    expect(await invitedNames(rideId)).toEqual(['David Thomas']);
    expect((await david.post(`/api/rides/${rideId}/accept`).send()).status).toBe(200);
    const view = await david.get(`/api/rides/${rideId}`);
    expect(view.body.view).toBe('driver_trip');
    expect(JSON.stringify(view.body)).toMatch(MEMBER.address);
    expect(view.body.member.healthNotes.join(' ')).toMatch(MEMBER.health);
    const audited = await query(`SELECT 1 FROM audit_log WHERE action = 'member.view_needs' AND details->>'via' = 'driver_trip'`);
    expect(audited.length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------- 2. concern alerts
  it('2. a concern reaches the lead AND the deputy at once, on every channel, and no one else', async () => {
    await david.post(`/api/rides/${rideId}/progress`).send({ event: 'picked_up' });
    await david.post(`/api/rides/${rideId}/progress`).send({ event: 'dropped_off' });
    await david.post(`/api/rides/${rideId}/logs/driver`).send({ wentAsPlanned: true, anythingToReport: true, needsChanged: false });
    const pushMark = pushSent.length;
    const concern = await david.post('/api/concerns').send({
      rideId,
      occurredWhen: '10:05 am',
      occurredWhere: 'Church car park',
      kinds: ['unwell'],
      description: 'Margaret felt shaky getting out of the car.',
      actionTaken: 'Sat her down',
      anyoneHurt: false,
      emergencyServicesCalled: false,
      familyTold: 'yes',
    });
    expect(concern.status).toBe(201);
    await drainOutbox();

    const rows = await query<{ email: string; channel: string; delivered: boolean }>(
      `SELECT u.email, n.channel, n.delivered FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.kind = 'concern' ORDER BY 1, 2`,
    );
    const by = (e: string) => rows.filter((r) => r.email === e).map((r) => r.channel).sort();
    expect(by('mathias@psebc.example')).toEqual(expect.arrayContaining(['email', 'in_app', 'push']));
    expect(by('deputy@psebc.example')).toEqual(['email', 'in_app', 'push', 'sms']); // deputy has a phone on file → text too
    expect(rows.every((r) => r.delivered)).toBe(true);
    expect(new Set(rows.map((r) => r.email))).toEqual(new Set(['mathias@psebc.example', 'deputy@psebc.example']));

    const pushedTo = pushSent.slice(pushMark).filter((p) => p.payload.tag === 'concern').map((p) => p.endpoint).sort();
    expect(pushedTo).toEqual([endpoints.deputy, endpoints.lead].sort());

    // Only safeguarding can read it; the deputy sees the same as the lead.
    expect((await admin.get('/api/concerns')).status).toBe(403);
    expect((await deputy.get('/api/concerns')).body.concerns.length).toBe(1);
    expect((await lead.get('/api/concerns')).body.concerns.length).toBe(1);
    record(
      'Concern alerts',
      `lead: ${by('mathias@psebc.example').join('+')}; deputy: ${by('deputy@psebc.example').join('+')}; all delivered; phone alerts sent to both devices; admin gets 403 on concerns`,
    );
  });

  // ---------------------------------------------------------------- 1. access ends at sign-off
  it('1. sign-off (by the deputy) ends the driver\'s access to the member\'s details', async () => {
    await margaret.post(`/api/rides/${rideId}/logs/member`).send({ onTime: 'yes', feltSafe: true, rating: 5, callbackRequested: false });
    const trip = await deputy.get(`/api/safeguarding/trips/${rideId}`);
    expect(trip.status).toBe(200);
    await deputy.post(`/api/concerns/${trip.body.concerns[0].id}/review`).send({ outcome: 'no_action', notes: 'Checked with family' });
    const ok = await deputy.post(`/api/safeguarding/trips/${rideId}/signoff`).send({ outcome: 'no_action', notes: 'ACT-25 test' });
    expect(ok.status).toBe(200);

    const after = await david.get(`/api/rides/${rideId}`);
    expect(after.body.view).toBe('driver_record');
    const text = JSON.stringify(after.body);
    for (const [what, re] of Object.entries(MEMBER)) expect(text, `driver still sees member ${what}`).not.toMatch(re);

    // Nor through the driver's own trip lists.
    const home = await david.get('/api/drivers/me');
    if (home.status === 200) {
      const homeText = JSON.stringify(home.body);
      for (const re of [MEMBER.address, MEMBER.phone, MEMBER.health]) expect(homeText).not.toMatch(re);
    }
    const [r] = await query<{ status: string; signed_off_by_name: string }>(`SELECT status, signed_off_by_name FROM rides WHERE id = $1`, [rideId]);
    expect(r).toMatchObject({ status: 'signed_off', signed_off_by_name: 'Deputy Lead' });
    record('Access ends at sign-off', 'after sign-off the driver gets "driver_record" only: no name, address, phone, postcode or health notes');
  });

  // ---------------------------------------------------------------- 4. notifications
  it('4a. phone/desktop alerts (lock screen) carry no personal details at all', async () => {
    await drainOutbox();
    const all = await query<{ kind: string; title: string; body: string }>(`SELECT kind, title, body FROM notifications WHERE channel = 'push'`);
    expect(all.length).toBeGreaterThan(0);
    for (const n of all) expect(n.body).toBe('');
    expect(pushSent.length).toBeGreaterThan(0);
    for (const p of pushSent) {
      const t = JSON.stringify(p.payload);
      expect(t).toContain('Open PSEBC Lifts to see the details.');
      for (const [what, re] of Object.entries(MEMBER)) expect(t, `push leaks ${what}`).not.toMatch(re);
      expect(t).not.toMatch(/Barry|CF6\d|Church car park|\d{1,2}:\d{2}/);
    }
    record('Phone alerts', `${pushSent.length} push payloads checked: generic title + "Open PSEBC Lifts to see the details." only`);
  });

  it('4b. no notification on any channel carries health information, a home address or a full postcode', async () => {
    const rows = await query<{ channel: string; kind: string; title: string; body: string }>(`SELECT channel, kind, title, body FROM notifications`);
    for (const n of rows) {
      const t = `${n.title} ${n.body}`;
      expect(t, `${n.channel}/${n.kind} has health data`).not.toMatch(MEMBER.health);
      expect(t, `${n.channel}/${n.kind} has the home address`).not.toMatch(MEMBER.address);
      expect(t, `${n.channel}/${n.kind} has the full postcode`).not.toMatch(/\bCF6\d \d[A-Z]{2}\b/);
    }
    record('Email / SMS / in-app', `${rows.length} notifications checked: no health data, home address or full postcode`);
  });

  it('4c. finding to record: which email/SMS messages still name a person or include a phone number', async () => {
    // Not a failure: these go only to the person concerned or to office/safeguarding staff, but the DPIA wording
    // "notifications hold no personal details" is stricter than the build. Anna decides the wording under ACT-27.
    const rows = await query<{ kind: string; title: string; body: string }>(
      `SELECT DISTINCT kind, title, body FROM notifications WHERE channel IN ('email','sms','phone_task')`,
    );
    const named = rows.filter((n) => /Margaret|Evans|Edna|David Thomas|Peter Morgan|Helen Price|\+44\d{10}|07\d{3}\s?\d{6}/.test(`${n.title} ${n.body}`));
    const kinds = [...new Set(named.map((n) => n.kind))].sort();
    record('Email/SMS containing names or numbers (for ACT-27)', kinds.length ? kinds.join(', ') : 'none in this run');
    expect(true).toBe(true);
  });
});
