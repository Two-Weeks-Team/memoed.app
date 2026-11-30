declare module '#memoed-wasm' {
  export default function loadWasm(): {
    process_bytes(input: Uint8Array): Uint8Array;
    process_original_bytes(input: Uint8Array, original: Uint8Array): Uint8Array;
  };
}
declare const MEMOED_COMPANION_URL: string | null;
/** The separate cloud page (D-13), or null when the cloud route is not built. */
declare const MEMOED_COMPANION_CLOUD_URL: string | null;

declare const MEMOED_JUDGE_WORKSPACE_ORIGIN: string | null;
