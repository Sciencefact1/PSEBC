/**
 * The test suites start by dropping every table. Before they do, make sure the database is a throwaway one:
 * a database stamped as development or production (see src/db/environment.ts) is never wiped.
 */
type Query = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

export async function assertDisposableDatabase(query: Query): Promise<void> {
  let stamp: unknown = null;
  try {
    const [row] = await query(`SELECT value FROM settings WHERE key = 'app_environment'`);
    stamp = row?.value ?? null;
  } catch {
    return; // no settings table yet: a fresh database
  }
  if (stamp) {
    throw new Error(
      `TEST_DATABASE_URL points at the ${String(stamp).toUpperCase()} database. The tests wipe their database, ` +
        'so they only run against a local Postgres or a separate Neon test branch.',
    );
  }
}
