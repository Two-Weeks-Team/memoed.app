import {build, version as esbuildVersion} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, cp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {wasmBuild} from '../companion/wasm-build.mjs';
import {JUDGE_EXTENSION_VERSION} from '../web/src/workspace/chrome-setup.js';

const dir = fileURLToPath(new URL('./', import.meta.url));
const {values: {outdir}} = parseArgs({options: {outdir: {type: 'string'}}});
const out = outdir === undefined ? new URL('./dist/', import.meta.url) : pathToFileURL(resolve(outdir) + sep);
const preview = new URL('../../preview/chrome-review/extension/', import.meta.url);
const tsPath = new URL('node_modules/typescript/', import.meta.url);
const versions = {esbuild: esbuildVersion, typescript: JSON.parse(await readFile(new URL('package.json', tsPath), 'utf8')).version};
if (versions.esbuild !== '0.28.2' || versions.typescript !== '7.0.2') throw new Error('CHROME_LOCK_MISMATCH');

const judgeOrigin = process.env.MEMOED_JUDGE_WORKSPACE_ORIGIN ?? null;
const judgeLocal = judgeOrigin ? new URL('/workspace/companion/local/', judgeOrigin).href : null;
const judgeCloud = judgeOrigin ? new URL('/workspace/companion/cloud/', judgeOrigin).href : null;
if (judgeOrigin && (new URL(judgeOrigin).origin !== judgeOrigin || !judgeOrigin.startsWith('https:')
  || (process.env.MEMOED_COMPANION_URL && process.env.MEMOED_COMPANION_URL !== judgeLocal)
  || (process.env.MEMOED_COMPANION_CLOUD_URL && process.env.MEMOED_COMPANION_CLOUD_URL !== judgeCloud))) {
  throw new TypeError('INVALID_CHROME_JUDGE_ORIGIN_OR_COMPANION');
}
const configured = judgeLocal ?? process.env.MEMOED_COMPANION_URL;
let companionUrl = null;
if (configured) {
  const url = new URL(configured);
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(configured)) {
    throw new TypeError('INVALID_CHROME_COMPANION_URL');
  }
  companionUrl = url.href;
}
// The cloud page (D-13) is a separate compiled destination; absent means no cloud route.
let companionCloudUrl = null;
const configuredCloud = judgeCloud ?? process.env.MEMOED_COMPANION_CLOUD_URL;
if (configuredCloud) {
  const url = new URL(configuredCloud);
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(configuredCloud)
    || !companionUrl || url.href === companionUrl) {
    throw new TypeError('INVALID_CHROME_COMPANION_CLOUD_URL');
  }
  companionCloudUrl = url.href;
}
execFileSync(process.execPath, [fileURLToPath(new URL('bin/tsc', tsPath)), '-p', dir], {stdio: 'inherit'});

if (outdir === undefined) await rm(out, {recursive: true, force: true});
await mkdir(out);
const plugins = [await wasmBuild()];
const shared = {absWorkingDir: dir, outdir: fileURLToPath(out), bundle: true, platform: 'browser',
  target: 'chrome157', legalComments: 'eof', define: {MEMOED_COMPANION_URL: JSON.stringify(companionUrl), MEMOED_COMPANION_CLOUD_URL: JSON.stringify(companionCloudUrl),
    MEMOED_JUDGE_WORKSPACE_ORIGIN: JSON.stringify(judgeOrigin)},
  loader: {'.wasm': 'binary'}};
await build({...shared, entryPoints: ['src/background.ts', 'src/sidepanel.ts'], format: 'esm', plugins});
await build({...shared, entryPoints: ['src/content.ts'], format: 'iife'});
for (const name of ['sidepanel.html', 'sidepanel.css']) {
  await copyFile(new URL('src/' + name, import.meta.url), new URL(name, out));
}
await copyFile(new URL('sidepanel.css', preview), new URL('reading.css', out));
await cp(new URL('icons/', preview), new URL('icons/', out), {recursive: true});
const manifest = JSON.parse(await readFile(new URL('manifest.json', import.meta.url), 'utf8'));
if (judgeOrigin) {
  const host = new URL(judgeOrigin).hostname;
  manifest.version = JUDGE_EXTENSION_VERSION;
  manifest.externally_connectable = { matches: [`https://${host}/workspace/*`] };
}
await writeFile(new URL('manifest.json', out), JSON.stringify(manifest, null, 2) + '\n');

const files = {};
for (const name of ['manifest.json', 'background.js', 'content.js', 'sidepanel.js', 'sidepanel.html', 'sidepanel.css', 'reading.css']) {
  files[name] = createHash('sha256').update(await readFile(new URL(name, out))).digest('hex');
}
console.log(JSON.stringify({versions, files}));
