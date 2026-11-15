import {createMemoedCore as createRuntime} from './memoed.mjs';
export interface MemoedWasm { process_bytes(input: Uint8Array): Uint8Array }
export interface MemoedEnvelope { schemaVersion: 1; operation: string; [key: string]: unknown }
export type MemoedResponse =
 | {schemaVersion: 1; ok: true; result: unknown}
 | {schemaVersion: 1; ok: false; error: {code: string}};
/** A typed facade over the same runtime used by plain browser JavaScript. */
export function createMemoedCore(wasm: MemoedWasm): (request: MemoedEnvelope)=>MemoedResponse {
 return createRuntime(wasm);
}
