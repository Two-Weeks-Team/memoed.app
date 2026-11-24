declare module '#memoed-wasm' {
  export default function loadWasm(): {
    process_bytes(input: Uint8Array): Uint8Array;
    process_original_bytes(input: Uint8Array, original: Uint8Array): Uint8Array;
  };
}
declare const MEMOED_COMPANION_URL: string | null;
