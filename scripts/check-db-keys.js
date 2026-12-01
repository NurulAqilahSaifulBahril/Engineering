// Release check: the bundled NUrul_DB keys must actually connect, so a wrong or blank
// secret stops the build instead of shipping an installer that cannot share data.
const fs = require('node:fs'), path = require('node:path');
const { parseEnv, hasKeys, createStore, createOmSchedule } = require('../om-db');

const env = parseEnv(fs.readFileSync(path.join(__dirname, '..', 'bundled', 'om-db.env'), 'utf8'));
if (!hasKeys(env)) { console.error('check-db-keys: bundled/om-db.env has no NUrul_DB keys'); process.exit(1); }
createStore(env).ping()
  .then(() => console.log('check-db-keys: NUrul_DB connection OK'))
  .catch(e => { console.error('check-db-keys: NUrul_DB rejected the keys - ' + (e.message || e)); process.exit(1); });

// The O&M Schedule's read-only prod_main keys must also work.
const omRead = createOmSchedule(env);
if (!omRead) { console.error('check-db-keys: bundled/om-db.env has no prod_main (PG_PROXY_*) keys'); process.exit(1); }
omRead()
  .then(rows => console.log('check-db-keys: prod_main O&M Schedule OK (' + rows.length + ' pending + solved tickets)'))
  .catch(e => { console.error('check-db-keys: prod_main rejected the keys - ' + (e.message || e)); process.exit(1); });
