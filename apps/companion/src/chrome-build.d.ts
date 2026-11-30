declare module '#memoed-wasm' {
  export default function loadWasm(): {
    process_bytes(input: Uint8Array): Uint8Array;
    process_original_bytes(input: Uint8Array, original: Uint8Array): Uint8Array;
  };
}
declare const MEMOED_CHROME_EXTENSION_ORIGIN: string | null;
declare const MEMOED_LOCAL_FIREBASE_CONFIG: {apiKey: string; appId: string; projectId: string} | null;
/** Cloud page only (D-13): authority origin, reCAPTCHA Enterprise site key and the server's web policies. */
declare const MEMOED_CLOUD_OPTIONS: {
  authorityOrigin: string; appCheckSiteKey: string;
  policies: {plan: {id: string; digest: string}; explain: {id: string; digest: string}};
} | null;
/** Local test builds only; the deploy script refuses a build with this set. */
declare const MEMOED_APPCHECK_DEBUG: boolean;
/** D-24: Korean Goals on the device through Chrome's Translator. False in the submission build. */
declare const MEMOED_KOREAN_ON_DEVICE: boolean;
declare const MEMOED_JUDGE_WORKSPACE_ORIGIN: string | null;
