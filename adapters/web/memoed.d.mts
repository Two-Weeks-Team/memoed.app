export declare function createMemoedCore(wasm: {process_bytes(input: Uint8Array): Uint8Array}):
    (request: unknown) => {schemaVersion: 1; ok: true; result: unknown} |
                         {schemaVersion: 1; ok: false; error: {code: string}};
