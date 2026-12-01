// Writes bundled/om-db.env (the three NUrul_DB keys plus the three read-only prod_main keys
// for the O&M Schedule), which electron-builder ships inside the installer (extraResources)
// so installed PCs connect with no setup.
//
// Keys come from environment variables (the release workflow sets them from Actions
// secrets), else from a .env in this folder or the folder above (local builds).
// In CI a missing or blank key fails the build. Locally it writes a key-free file, and
// the installed app then saves on each PC until File → Database Connection… is used.
const fs = require('node:fs'), path = require('node:path');
const { parseEnv, hasKeys, KEYS, OM_KEYS } = require('../om-db');

const root = path.join(__dirname, '..');
const hasOm = e => OM_KEYS.every(k => e && e[k]);
const fromProcess = keys => Object.fromEntries(keys.map(k => [k, (process.env[k] || '').trim()]));
const files = [path.join(root, '.env'), path.join(root, '..', '.env')].map(p => { try { return parseEnv(fs.readFileSync(p, 'utf8')); } catch { return {}; } });
let env = fromProcess(KEYS);
if (!hasKeys(env)) env = files.find(hasKeys) || env;
let om = fromProcess(OM_KEYS);
if (!hasOm(om)) om = files.find(hasOm) || om;

const out = path.join(root, 'bundled', 'om-db.env');
fs.mkdirSync(path.dirname(out), { recursive: true });
if (process.env.CI && !hasOm(om)) {
  console.error('make-db-bundle: missing or blank ' + OM_KEYS.join(' / ') + ' - add them under Settings > Secrets and variables > Actions');
  process.exit(1);
}
const omLines = hasOm(om) ? OM_KEYS.map(k => `${k}=${om[k]}`) : [];
console.log(hasOm(om) ? 'make-db-bundle: prod_main O&M Schedule keys bundled' : 'make-db-bundle: no prod_main keys found, O&M Schedule will not load');
if (hasKeys(env)) {
  fs.writeFileSync(out, [...KEYS.map(k => `${k}=${env[k]}`), ...omLines].join('\n') + '\n');
  console.log('make-db-bundle: NUrul_DB keys bundled');
} else if (process.env.CI) {
  console.error('make-db-bundle: missing or blank ' + KEYS.join(' / ') + ' - add them under Settings > Secrets and variables > Actions');
  process.exit(1);
} else {
  fs.writeFileSync(out, ['# No NUrul_DB keys bundled in this build', ...omLines].join('\n') + '\n');
  console.log('make-db-bundle: no keys found, building without NUrul_DB');
}
