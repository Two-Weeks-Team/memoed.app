#!/usr/bin/env node
/** M4-01 lane (d1): Chrome build inputs kept outside the repository.
 *
 *   node tools/chrome/build-inputs.mjs web-config [--source FILE] [--out FILE]
 *     Reads the registered Firebase Web app config (default
 *     ~/.config/memoed/firebase/memoed-app-20261125/web-config.json) and writes
 *     only apiKey, appId and projectId (default
 *     ~/.config/memoed/chrome/build/firebase-web-options.json). This is the file
 *     for MEMOED_LOCAL_FIREBASE_CONFIG.
 *
 *   node tools/chrome/build-inputs.mjs cloud-options --authority-origin URL \
 *       --app-check-site-key KEY --plan ID:DIGEST --explain ID:DIGEST [--out FILE]
 *     Writes the cloud page options (default ~/.config/memoed/chrome/build/cloud-options.json)
 *     for MEMOED_CLOUD_OPTIONS. All values are public identifiers, not secrets.
 *
 * Outputs are mode 0600 in a 0700 directory and are refused inside the
 * repository. Values are never printed; only key names and SHA-256 are. */
import {createHash} from 'node:crypto';
import {chmod, mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, relative, resolve, isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const home = homedir();
const defaults = {
  source: resolve(home, '.config/memoed/firebase/memoed-app-20261125/web-config.json'),
  webOut: resolve(home, '.config/memoed/chrome/build/firebase-web-options.json'),
  cloudOut: resolve(home, '.config/memoed/chrome/build/cloud-options.json'),
};
const VALUE = /^[A-Za-z0-9:_-]{1,200}$/;

function args(argv) {
  const out = {_: []};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}
function outside(path) {
  const rel = relative(repo, path);
  if (!rel.startsWith('..') && !isAbsolute(rel)) throw new Error('OUTPUT_INSIDE_REPOSITORY ' + path);
  return path;
}
async function writePrivate(path, value) {
  outside(path);
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  await chmod(dirname(path), 0o700);
  const text = JSON.stringify(value, null, 1) + '\n';
  const temp = path + '.tmp-' + process.pid;
  await writeFile(temp, text, {mode: 0o600});
  await rename(temp, path);
  await chmod(path, 0o600);
  return createHash('sha256').update(text).digest('hex');
}

async function webConfig(options) {
  const source = resolve(options.source ?? defaults.source);
  const raw = JSON.parse(await readFile(source, 'utf8'));
  const picked = {apiKey: raw?.apiKey, appId: raw?.appId, projectId: raw?.projectId};
  for (const [key, value] of Object.entries(picked)) {
    if (typeof value !== 'string' || !VALUE.test(value)) throw new Error('INVALID_WEB_CONFIG_FIELD ' + key);
  }
  if (!/^1:[0-9]+:web:[0-9a-f]+$/.test(picked.appId)) throw new Error('NOT_A_WEB_APP_ID');
  const out = resolve(options.out ?? defaults.webOut);
  const sha256 = await writePrivate(out, picked);
  console.log(JSON.stringify({wrote: out, keys: Object.keys(picked), projectId: picked.projectId, sha256,
    dropped: Object.keys(raw).filter(key => !(key in picked)).sort()}));
}

function policy(text, name) {
  const match = /^([A-Za-z0-9._:-]{1,128}):([0-9a-f]{64})$/.exec(text ?? '');
  if (!match) throw new Error('INVALID_POLICY ' + name + ' (expected ID:SHA256)');
  return {id: match[1], digest: match[2]};
}
async function cloudOptions(options) {
  const origin = URL.parse(options['authority-origin'] ?? '');
  if (origin?.protocol !== 'https:' || origin.origin !== options['authority-origin']) throw new Error('INVALID_AUTHORITY_ORIGIN');
  const siteKey = options['app-check-site-key'];
  if (typeof siteKey !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(siteKey)) throw new Error('INVALID_APP_CHECK_SITE_KEY');
  const value = {authorityOrigin: origin.origin, appCheckSiteKey: siteKey,
    policies: {plan: policy(options.plan, 'plan'), explain: policy(options.explain, 'explain')}};
  if (value.policies.plan.id === value.policies.explain.id) throw new Error('POLICIES_MUST_DIFFER');
  const out = resolve(options.out ?? defaults.cloudOut);
  console.log(JSON.stringify({wrote: out, sha256: await writePrivate(out, value), authorityOrigin: value.authorityOrigin,
    policies: [value.policies.plan.id, value.policies.explain.id]}));
}

const options = args(process.argv.slice(2));
const command = options._[0];
if (command === 'web-config') await webConfig(options);
else if (command === 'cloud-options') await cloudOptions(options);
else {
  console.error('usage: build-inputs.mjs web-config [--source FILE] [--out FILE]\n'
    + '       build-inputs.mjs cloud-options --authority-origin URL --app-check-site-key KEY --plan ID:SHA256 --explain ID:SHA256 [--out FILE]');
  process.exit(2);
}
