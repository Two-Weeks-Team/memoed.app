/** Bundle only locked public SDK/source. No credentials or runtime evidence. */
import {build,version} from 'esbuild';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const sdk=JSON.parse(await readFile(new URL('../scripts/core/sdk-smoke/node_modules/firebase/package.json',import.meta.url),'utf8'));
if(version!=='0.28.2'||sdk.version!=='13.3.0')throw new Error('SDK_BUNDLE_LOCK_MISMATCH');
await mkdir(new URL('../target/docs-sdk/',import.meta.url),{recursive:true});
await build({absWorkingDir:root,entryPoints:['docs-site/site/local-sdk.mjs'],outfile:'target/docs-sdk/local-sdk.mjs',nodePaths:[root+'scripts/core/sdk-smoke/node_modules'],bundle:true,format:'esm',platform:'browser',target:'chrome157',external:['./memoed_wasm.js'],legalComments:'inline',logLevel:'error'});
await writeFile(new URL('../target/docs-sdk/bundle-identity.json',import.meta.url),JSON.stringify({esbuild:version,firebase:sdk.version})+'\n');
