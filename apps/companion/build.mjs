/** Typecheck and bundle the Chrome document companion from its own lock.
 * Output: dist/{index.html,main.js,companion.css,build-identity.json}, and with
 * MEMOED_CLOUD_OPTIONS the separate cloud page dist/cloud/{index.html,main.js}.
 * Only public Web app options enter the build; no credentials, tokens, keys,
 * network or runtime evidence do. */
import {build,version as esbuildVersion} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {wasmBuild} from './wasm-build.mjs';
const here=fileURLToPath(new URL('./',import.meta.url));
const installed=async name=>JSON.parse(await readFile(new URL('./node_modules/'+name+'/package.json',import.meta.url),'utf8')).version;
const versions={firebase:await installed('firebase'),'@firebase/ai':await installed('@firebase/ai'),typescript:await installed('typescript'),esbuild:esbuildVersion};
if(versions.firebase!=='13.3.0'||versions['@firebase/ai']!=='3.1.0'||versions.typescript!=='7.0.2'||versions.esbuild!=='0.28.2')throw new Error('COMPANION_LOCK_MISMATCH '+JSON.stringify(versions));
execFileSync(process.execPath,[fileURLToPath(new URL('./node_modules/typescript/bin/tsc',import.meta.url)),'-p',fileURLToPath(new URL('./tsconfig.json',import.meta.url))],{stdio:'inherit'});
const dist=new URL('./dist/',import.meta.url);
await rm(dist,{recursive:true,force:true});await mkdir(dist,{recursive:true});
const extensionId = process.env.MEMOED_CHROME_EXTENSION_ID;
if (extensionId !== undefined && !/^[a-p]{32}$/.test(extensionId)) throw new Error('INVALID_CHROME_EXTENSION_ID');
const extensionOrigin = extensionId ? 'chrome-extension://' + extensionId : null;
let config = null;
if (process.env.MEMOED_LOCAL_FIREBASE_CONFIG) {
  const raw = JSON.parse(await readFile(process.env.MEMOED_LOCAL_FIREBASE_CONFIG, 'utf8'));
  if (!extensionOrigin || !raw || Object.keys(raw).sort().join(',') !== 'apiKey,appId,projectId'
    || Object.values(raw).some(value => typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(value))) {
    throw new Error('INVALID_LOCAL_FIREBASE_OPTIONS');
  }
  config = raw;
}
// Cloud page (D-13): a separate document at /cloud/ with its own CSP. It is built
// only with explicit cloud options; the on-device page is the same either way.
let cloud = null;
if (process.env.MEMOED_CLOUD_OPTIONS) {
  const raw = JSON.parse(await readFile(process.env.MEMOED_CLOUD_OPTIONS, 'utf8'));
  const origin = typeof raw?.authorityOrigin === 'string' ? URL.parse(raw.authorityOrigin) : null;
  const policy = value => !!value && Object.keys(value).sort().join(',') === 'digest,id'
    && /^[A-Za-z0-9._:-]{1,128}$/.test(value.id) && /^[0-9a-f]{64}$/.test(value.digest);
  if (!config || !raw || Object.keys(raw).sort().join(',') !== 'appCheckSiteKey,authorityOrigin,policies'
    || origin?.protocol !== 'https:' || origin.origin !== raw.authorityOrigin
    || typeof raw.appCheckSiteKey !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(raw.appCheckSiteKey)
    || Object.keys(raw.policies ?? {}).sort().join(',') !== 'explain,plan' || !policy(raw.policies.plan) || !policy(raw.policies.explain)
    || raw.policies.plan.id === raw.policies.explain.id) {
    throw new Error('INVALID_CLOUD_OPTIONS');
  }
  cloud = raw;
}
const appCheckDebug = process.env.MEMOED_APPCHECK_DEBUG === '1';
const judgeOrigin = process.env.MEMOED_JUDGE_WORKSPACE_ORIGIN ?? null;
if (judgeOrigin && (new URL(judgeOrigin).origin !== judgeOrigin || !judgeOrigin.startsWith('https://') || appCheckDebug)) {
  throw new Error('INVALID_JUDGE_WORKSPACE_ORIGIN');
}
// D-24: the on-device Translator route for Korean Goals is off unless explicitly enabled.
const koreanOnDevice = process.env.MEMOED_KOREAN_ON_DEVICE === '1';
if (appCheckDebug && !cloud) throw new Error('APPCHECK_DEBUG_WITHOUT_CLOUD');
await build({absWorkingDir:here,entryPoints:['src/main.ts'],outfile:'dist/main.js',bundle:true,format:'esm',platform:'browser',
  target:'chrome157',legalComments:'eof',logLevel:'error',loader:{'.wasm':'binary'},
  plugins:[await wasmBuild({enabled:!!extensionOrigin})],
  define:{MEMOED_CHROME_EXTENSION_ORIGIN:JSON.stringify(extensionOrigin),MEMOED_LOCAL_FIREBASE_CONFIG:JSON.stringify(config),MEMOED_KOREAN_ON_DEVICE:JSON.stringify(koreanOnDevice),
    MEMOED_JUDGE_WORKSPACE_ORIGIN:'null'}});
await copyFile(new URL('./index.html',import.meta.url),new URL('index.html',dist));
await copyFile(new URL('./companion.css',import.meta.url),new URL('companion.css',dist));
const bundle=await readFile(new URL('main.js',dist),'utf8');
// The pinned SDK is inside the bundle; no remote script is loaded.
if(!bundle.includes('"13.3.0"')||/\bimport\s*\(\s*["']https?:/.test(bundle)||/<script[^>]+src=["']https?:/i.test(await readFile(new URL('index.html',dist),'utf8')))throw new Error('COMPANION_BUNDLE_UNEXPECTED');
// The on-device page carries no cloud route: no App Check, Auth, enrollment or cloud channel.
if(/initializeAppCheck|register_web_device|memoed-chrome-cloud-goal-v1|signInWithPopup/.test(bundle))throw new Error('COMPANION_LOCAL_BUNDLE_HAS_CLOUD');
const files=['index.html','main.js','companion.css'];
if(cloud){
  await mkdir(new URL('cloud/',dist),{recursive:true});
  await build({absWorkingDir:here,entryPoints:['src/cloud-main.ts'],outfile:'dist/cloud/main.js',bundle:true,format:'esm',platform:'browser',
    target:'chrome157',legalComments:'eof',logLevel:'error',loader:{'.wasm':'binary'},plugins:[await wasmBuild({enabled:true})],
    define:{MEMOED_CHROME_EXTENSION_ORIGIN:JSON.stringify(extensionOrigin),MEMOED_LOCAL_FIREBASE_CONFIG:JSON.stringify(config),
      MEMOED_CLOUD_OPTIONS:JSON.stringify(cloud),MEMOED_APPCHECK_DEBUG:JSON.stringify(appCheckDebug),MEMOED_KOREAN_ON_DEVICE:'false',
      MEMOED_JUDGE_WORKSPACE_ORIGIN:JSON.stringify(judgeOrigin)}});
  const project=config.projectId;
  if(!/^[a-z0-9-]{6,30}$/.test(project))throw new Error('CLOUD_PAGE_UNEXPECTED');
  const csp=["default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval' https://apis.google.com https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/",
    'connect-src '+[...(judgeOrigin ? ["'self'"] : []),'https://firebasevertexai.googleapis.com','https://content-firebaseappcheck.googleapis.com','https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com','https://www.google.com/recaptcha/',cloud.authorityOrigin].join(' '),
    "frame-src 'self' https://"+project+".firebaseapp.com https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/",
    "img-src 'self' data: https://www.gstatic.com/recaptcha/","style-src 'self' 'unsafe-inline'","base-uri 'none'","form-action 'none'"].join('; ');
  const page=(await readFile(new URL('./cloud.html',import.meta.url),'utf8')).replace('__MEMOED_CLOUD_CSP__',csp);
  if(page.includes('__MEMOED_'))throw new Error('CLOUD_PAGE_UNEXPECTED');
  await writeFile(new URL('cloud/index.html',dist),page);
  const cloudBundle=await readFile(new URL('cloud/main.js',dist),'utf8');
  if(!cloudBundle.includes('"13.3.0"')||/\bimport\s*\(\s*["']https?:/.test(cloudBundle))throw new Error('CLOUD_BUNDLE_UNEXPECTED');
  files.push('cloud/index.html','cloud/main.js');
}
const sha=async name=>createHash('sha256').update(await readFile(new URL(name,dist))).digest('hex');
const identity={versions,files:Object.fromEntries(await Promise.all(files.map(async name=>[name,await sha(name)])))};
if(extensionOrigin)identity.extensionOrigin=extensionOrigin;
identity.koreanOnDevice=koreanOnDevice;
if(cloud)identity.cloud={authorityOrigin:cloud.authorityOrigin,appCheckDebug,policies:[cloud.policies.plan.id,cloud.policies.explain.id]};
await writeFile(new URL('build-identity.json',dist),JSON.stringify(identity,null,1)+'\n');
console.log(JSON.stringify(identity));
