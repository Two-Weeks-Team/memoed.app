/** Typecheck and bundle the Chrome document companion from its own lock.
 * Output: dist/{index.html,main.js,build-identity.json}. No credentials,
 * Firebase configuration, network or runtime evidence enter the build. */
import {build,version as esbuildVersion} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const here=fileURLToPath(new URL('./',import.meta.url));
const installed=async name=>JSON.parse(await readFile(new URL('./node_modules/'+name+'/package.json',import.meta.url),'utf8')).version;
const versions={firebase:await installed('firebase'),'@firebase/ai':await installed('@firebase/ai'),typescript:await installed('typescript'),esbuild:esbuildVersion};
if(versions.firebase!=='13.3.0'||versions['@firebase/ai']!=='3.1.0'||versions.typescript!=='7.0.2'||versions.esbuild!=='0.28.2')throw new Error('COMPANION_LOCK_MISMATCH '+JSON.stringify(versions));
execFileSync(process.execPath,[fileURLToPath(new URL('./node_modules/typescript/bin/tsc',import.meta.url)),'-p',fileURLToPath(new URL('./tsconfig.json',import.meta.url))],{stdio:'inherit'});
const dist=new URL('./dist/',import.meta.url);
await rm(dist,{recursive:true,force:true});await mkdir(dist,{recursive:true});
await build({absWorkingDir:here,entryPoints:['src/main.ts'],outfile:'dist/main.js',bundle:true,format:'esm',platform:'browser',target:'chrome157',legalComments:'eof',logLevel:'error'});
await copyFile(new URL('./index.html',import.meta.url),new URL('index.html',dist));
const bundle=await readFile(new URL('main.js',dist),'utf8');
// The pinned SDK is inside the bundle; no remote script is loaded.
if(!bundle.includes('"13.3.0"')||/\bimport\s*\(\s*["']https?:/.test(bundle)||/<script[^>]+src=["']https?:/i.test(await readFile(new URL('index.html',dist),'utf8')))throw new Error('COMPANION_BUNDLE_UNEXPECTED');
const sha=async name=>createHash('sha256').update(await readFile(new URL(name,dist))).digest('hex');
const identity={versions,files:{'index.html':await sha('index.html'),'main.js':await sha('main.js')}};
await writeFile(new URL('build-identity.json',dist),JSON.stringify(identity,null,1)+'\n');
console.log(JSON.stringify(identity));
