#![forbid(unsafe_code)]
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn process_bytes(input: &[u8]) -> Vec<u8> {
    memoed_core::process_json(input)
}

#[wasm_bindgen]
pub fn process_original_bytes(input: &[u8], original: &[u8]) -> Vec<u8> {
    memoed_core::process_original_bytes(input, original)
}
