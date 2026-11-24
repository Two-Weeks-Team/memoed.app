declare module '#memoed-wasm' {
  export default function loadWasm(): {
    process_bytes(input: Uint8Array): Uint8Array;
    process_original_bytes(input: Uint8Array, original: Uint8Array): Uint8Array;
  };
}
declare const MEMOED_CHROME_EXTENSION_ORIGIN: string | null;
declare const MEMOED_LOCAL_FIREBASE_CONFIG: {apiKey: string; appId: string; projectId: string} | null;
