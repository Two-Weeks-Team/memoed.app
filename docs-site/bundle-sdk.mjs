/** Bundle only locked public SDK/source. No credentials or runtime evidence. */
import {build,version} from 'esbuild';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const sdk=JSON.parse(await readFile(new URL('../scripts/core/sdk-smoke/node_modules/firebase/package.json',import.meta.url),'utf8'));
if(version!=='0.28.2'||sdk.version!=='13.3.0')throw new Error('SDK_BUNDLE_LOCK_MISMATCH');
const idb=JSON.parse(await readFile(new URL('../scripts/core/sdk-smoke/node_modules/idb/package.json',import.meta.url),'utf8'));
const idbLicense=await readFile(new URL('./vendor/idb-LICENSE.txt',import.meta.url),'utf8');
if(idb.version!=='7.1.1'||idbLicense!==await readFile(new URL('../scripts/core/sdk-smoke/node_modules/idb/LICENSE',import.meta.url),'utf8')||idbLicense.includes('*/'))throw new Error('IDB_LICENSE_LOCK_MISMATCH');
await mkdir(new URL('../target/docs-sdk/',import.meta.url),{recursive:true});
await build({absWorkingDir:root,entryPoints:['docs-site/site/local-sdk.mjs'],outfile:'target/docs-sdk/local-sdk.mjs',nodePaths:[root+'scripts/core/sdk-smoke/node_modules'],bundle:true,format:'esm',platform:'browser',target:'chrome157',external:['./memoed_wasm.js'],legalComments:'inline',banner:{js:'/*! idb '+idb.version+'\n'+idbLicense+'*/'},logLevel:'error'});
await writeFile(new URL('../target/docs-sdk/bundle-identity.json',import.meta.url),JSON.stringify({esbuild:version,firebase:sdk.version,idb:idb.version,idbLicenseSha256:createHash('sha256').update(idbLicense).digest('hex')})+'\n');
