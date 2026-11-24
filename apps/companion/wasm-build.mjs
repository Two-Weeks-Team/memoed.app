import { access } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function wasmBuild({enabled = true} = {}) {
  const dir = process.env.MEMOED_WASM_DIR
    ? resolve(process.env.MEMOED_WASM_DIR)
    : fileURLToPath(new URL('../../target/web-pkg/', import.meta.url));
  const glue = join(dir, 'memoed_wasm.js');
  const binary = join(dir, 'memoed_wasm_bg.wasm');
  if (enabled) for (const path of [glue, binary]) await access(path);
  return {
    name: 'packaged-memoed-wasm',
    setup(build) {
      build.onResolve({filter: /^#memoed-wasm$/}, () => ({path: 'memoed-wasm', namespace: 'memoed-wasm'}));
      build.onLoad({filter: /.*/, namespace: 'memoed-wasm'}, () => ({
        resolveDir: dir,
        loader: 'js',
        contents: enabled ? `import {initSync,process_bytes,process_original_bytes} from './memoed_wasm.js';
import module from './memoed_wasm_bg.wasm';
let wasm;
export default function() {
  if (!wasm) {initSync({module}); wasm = {process_bytes,process_original_bytes};}
  return wasm;
}` : 'export default function() { throw new Error("CORE_WASM_NOT_CONFIGURED"); }',
      }));
      build.onResolve({filter: /memoed_wasm\.(js|wasm)$|memoed_wasm_bg\.wasm$/}, args => {
        if (args.namespace !== 'memoed-wasm') return undefined;
        return {path: extname(args.path) === '.js' ? glue : binary};
      });
    },
  };
}
