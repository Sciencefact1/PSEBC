import { closeDb } from '../db/client';
import { checkDatabaseEnvironment } from '../db/environment';
import { runAll } from './tasks';

checkDatabaseEnvironment()
  .then(() => runAll())
  .then((r) => console.log(JSON.stringify(r, null, 2)))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
