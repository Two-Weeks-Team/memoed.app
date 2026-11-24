import { createRequire } from 'node:module';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const locked = process.env.MEMOED_COMPANION_DEPS
  ? pathToFileURL(process.env.MEMOED_COMPANION_DEPS.replace(/\/$/u, '') + '/')
  : new URL('../../companion/', import.meta.url);
const require = createRequire(new URL('package.json', locked));
const { build, version } = require('esbuild');
const installed = async (name) => JSON.parse(await readFile(new URL('node_modules/' + name + '/package.json', locked), 'utf8')).version;
if (version !== '0.28.2' || await installed('firebase') !== '13.3.0' || await installed('@firebase/ai') !== '3.1.0')
  throw new Error('COMPANION_LOCK_MISMATCH');
const dist = new URL('dist/', import.meta.url);
await mkdir(dist, { recursive: true });
await build({ entryPoints: [fileURLToPath(new URL('main.mjs', import.meta.url))], outfile: fileURLToPath(new URL('main.js', dist)),
  nodePaths: [fileURLToPath(new URL('node_modules/', locked))], bundle: true, format: 'esm', platform: 'browser', target: 'chrome157', legalComments: 'eof' });
await copyFile(new URL('index.html', import.meta.url), new URL('index.html', dist));
