import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { wasmBuild } from './wasm-build.mjs';

export async function bundleDemoAi(entry, define = {}) {
  const { outputFiles } = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome157',
    legalComments: 'eof',
    nodePaths: [fileURLToPath(new URL('./node_modules/', import.meta.url))],
    loader: { '.wasm': 'binary' },
    plugins: [await wasmBuild()],
    define,
  });
  const [bundle] = outputFiles;
  if (!bundle.text.includes('"13.3.0"') ||
      /register_web_device|memoed-chrome-cloud-goal-v1|signInWithPopup|initializeAppCheck/.test(bundle.text)) {
    throw new Error('Unexpected SDK version or cloud route in the demo AI module');
  }
  return bundle.contents;
}

export async function bundleGoalSender(entry) {
  const { outputFiles: [bundle] } = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'chrome157',
  });
  return bundle.contents;
}
