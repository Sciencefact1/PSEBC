import { count, eq } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { env, type AppEnv } from '../config/env';
import { closeDb, db } from './client';
import { settings, users } from './schema';

/**
 * Keeps development and production data apart.
 *
 * Every database is stamped (settings.app_environment) with the APP_ENV of the server that owns it.
 * A server refuses to start, seed or run jobs against a database stamped for another environment,
 * so a dev server (or a laptop) pointed at the production database by mistake stops instead of
 * writing to it.
 *
 *   - Production stamps an unstamped database the first time it starts.
 *   - Development stamps a database only if it is empty (no logins). An unstamped database that
 *     already has data might be production, so development refuses it; if you are sure it is not,
 *     run `npm run db:stamp -- development`.
 */
export const ENV_SETTING = 'app_environment';

export async function readStamp(): Promise<AppEnv | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, ENV_SETTING));
  return (row?.value as AppEnv | undefined) ?? null;
}

async function writeStamp(appEnv: AppEnv): Promise<void> {
  await db
    .insert(settings)
    .values({ key: ENV_SETTING, value: appEnv })
    .onConflictDoUpdate({ target: settings.key, set: { value: appEnv, updatedAt: new Date() } });
}

export class WrongDatabaseError extends Error {}

/** Call after migrations, before anything reads or writes data. Throws if this database belongs elsewhere. */
export async function checkDatabaseEnvironment(log: (m: string) => void = console.log): Promise<AppEnv> {
  const want = env().APP_ENV;
  const stamp = await readStamp();
  if (stamp === want) return want;
  if (stamp) {
    throw new WrongDatabaseError(
      `DATABASE_URL points at the ${stamp.toUpperCase()} database, but this server is APP_ENV=${want}. ` +
        `Refusing to continue so ${want} cannot change ${stamp} data. Point DATABASE_URL at the ${want} database.`,
    );
  }
  if (want === 'production') {
    await writeStamp('production');
    log('database stamped as production');
    return want;
  }
  const [row] = await db.select({ n: count() }).from(users);
  if ((row?.n ?? 0) > 0) {
    throw new WrongDatabaseError(
      'This database already has data but no environment stamp, so it may be PRODUCTION. Refusing to use it from development. ' +
        'If you are certain it is not production, run: npm run db:stamp -- development',
    );
  }
  await writeStamp('development');
  log('empty database stamped as development');
  return want;
}

/** `npm run db:stamp -- development|production [--force]`. Changing an existing stamp needs --force. */
async function cli(): Promise<void> {
  const target = process.argv[2];
  if (target !== 'development' && target !== 'production') throw new Error('usage: npm run db:stamp -- development|production [--force]');
  const current = await readStamp();
  if (current && current !== target && !process.argv.includes('--force')) {
    throw new Error(`database is already stamped ${current}; pass --force to change it (be sure this is not the live database)`);
  }
  await writeStamp(target);
  console.log(`database stamped as ${target}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  cli()
    .catch((e) => {
      console.error((e as Error).message);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
