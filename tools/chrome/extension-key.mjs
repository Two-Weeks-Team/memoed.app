#!/usr/bin/env node
/** M4-01 lane (d3): a fixed Chrome extension ID.
 *
 * Chrome derives an unpacked extension's ID from the manifest `key` (the
 * base64 DER SubjectPublicKeyInfo of an RSA key): the first 32 hex digits of
 * SHA-256(DER), each digit 0-f mapped to a-p. With `key` in the manifest the ID
 * is the same on every machine and profile, so the Companion can be built for
 * exactly that extension origin (MEMOED_CHROME_EXTENSION_ID).
 *
 *   node tools/chrome/extension-key.mjs id           print ID of apps/chrome/manifest.json `key`
 *   node tools/chrome/extension-key.mjs create       create the private key if missing (outside the repo)
 *   node tools/chrome/extension-key.mjs write-manifest   put the public key into apps/chrome/manifest.json
 *
 * The private key (default ~/.config/memoed/chrome/extension-key.pem, 0600)
 * is only needed to pack a .crx; loading unpacked needs the public key only.
 * It never enters the repository. */
import {createHash, createPrivateKey, createPublicKey, generateKeyPairSync} from 'node:crypto';
import {chmod, mkdir, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const manifestPath = resolve(repo, 'apps/chrome/manifest.json');
const keyPath = resolve(process.env.MEMOED_CHROME_EXTENSION_KEY ?? resolve(homedir(), '.config/memoed/chrome/extension-key.pem'));

export function extensionId(publicKeyBase64) {
  const der = Buffer.from(publicKeyBase64, 'base64');
  if (der.toString('base64') !== publicKeyBase64) throw new Error('INVALID_MANIFEST_KEY');
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('');
}
function outsideRepo(path) {
  const rel = relative(repo, path);
  if (!rel.startsWith('..') && !isAbsolute(rel)) throw new Error('PRIVATE_KEY_INSIDE_REPOSITORY');
}
async function privateKey() {
  outsideRepo(keyPath);
  return createPrivateKey(await readFile(keyPath));
}
const publicBase64 = key => createPublicKey(key).export({type: 'spki', format: 'der'}).toString('base64');

const command = import.meta.main ? process.argv[2] : null;
if (command === null) {
  // Imported for extensionId(); no command.
} else if (command === 'id') {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (typeof manifest.key !== 'string') { console.error('manifest has no key'); process.exit(1); }
  console.log(extensionId(manifest.key));
} else if (command === 'create') {
  outsideRepo(keyPath);
  try {
    await readFile(keyPath);
    console.log(JSON.stringify({exists: keyPath, id: extensionId(publicBase64(await privateKey()))}));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(keyPath), {recursive: true, mode: 0o700});
    const {privateKey: key} = generateKeyPairSync('rsa', {modulusLength: 2048});
    await writeFile(keyPath, key.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600, flag: 'wx'});
    await chmod(keyPath, 0o600);
    console.log(JSON.stringify({created: keyPath, id: extensionId(publicBase64(key))}));
  }
} else if (command === 'write-manifest') {
  const key = publicBase64(await privateKey());
  const text = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(text);
  // Keep the key directly after the version for a readable diff.
  const ordered = {};
  for (const [name, value] of Object.entries(manifest)) {
    if (name === 'key') continue;
    ordered[name] = value;
    if (name === 'version') ordered.key = key;
  }
  await writeFile(manifestPath, JSON.stringify(ordered, null, 2) + '\n');
  console.log(JSON.stringify({manifest: manifestPath, id: extensionId(key)}));
} else {
  console.error('usage: extension-key.mjs id|create|write-manifest');
  process.exit(2);
}
