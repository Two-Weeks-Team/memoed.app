//! C ABI: no allocation or ownership crosses this boundary. See adapters/native/memoed.h.
use memoed_core::{MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, process_json, process_original_bytes};
use std::panic::{UnwindSafe, catch_unwind};
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct NativeResult {
    pub status: u32,
    pub len: usize,
}
fn result(status: u32, len: usize) -> NativeResult {
    NativeResult { status, len }
}
fn guarded(f: impl FnOnce() -> NativeResult + UnwindSafe) -> NativeResult {
    catch_unwind(f).unwrap_or_else(|_| result(4, 0))
}
/// Processes one JSON envelope. Transport errors are returned in `status`; domain errors in JSON.
///
/// # Safety
/// Non-null input must designate `input_len` initialized readable bytes for this call;
/// non-null output must designate `output_capacity` writable bytes. Buffers must not overlap,
/// and no other thread may mutate them during the call. Null is allowed only with zero length.
/// Invalid/dangling foreign pointers cannot be validated and violate this contract.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn memoed_process_v1(
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_capacity: usize,
) -> NativeResult {
    // SAFETY: this entry point carries the shared transport's memory contract.
    unsafe { process((input, input_len), None, (output, output_capacity)) }
}

/// Processes JSON metadata and the selected original in separate bounded buffers.
///
/// # Safety
/// Both inputs follow the readable-memory contract of `memoed_process_v1` and
/// must remain immutable during this call. Output must be disjoint from both inputs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn memoed_process_original_v1(
    input: *const u8,
    input_len: usize,
    original: *const u8,
    original_len: usize,
    output: *mut u8,
    output_capacity: usize,
) -> NativeResult {
    // SAFETY: callers own the readable buffers and the disjoint writable buffer.
    unsafe {
        process(
            (input, input_len),
            Some((original, original_len)),
            (output, output_capacity),
        )
    }
}

type Input = (*const u8, usize);

unsafe fn process(input: Input, original: Option<Input>, output: (*mut u8, usize)) -> NativeResult {
    guarded(|| {
        let inputs = [Some(input), original];
        let (output, output_capacity) = output;
        if output_capacity > MAX_OUTPUT_BYTES
            || inputs
                .iter()
                .flatten()
                .any(|(_, len)| *len > MAX_INPUT_BYTES)
        {
            return result(2, 0);
        }
        if (output.is_null() && output_capacity != 0)
            || inputs
                .iter()
                .flatten()
                .any(|(input, len)| input.is_null() && *len != 0)
        {
            return result(1, 0);
        }
        let Some(output_end) = (output as usize).checked_add(output_capacity) else {
            return result(2, 0);
        };
        for (input, len) in inputs.into_iter().flatten() {
            let Some(input_end) = (input as usize).checked_add(len) else {
                return result(2, 0);
            };
            if len != 0
                && output_capacity != 0
                && (input as usize) < output_end
                && (output as usize) < input_end
            {
                return result(5, 0);
            }
        }
        let read = |(input, len): Input| {
            if len == 0 {
                &[]
            } else {
                // SAFETY: caller's readable-memory contract; length and null checked above.
                unsafe { std::slice::from_raw_parts(input, len) }
            }
        };
        let response = match original {
            Some(original) => process_original_bytes(read(input), read(original)),
            None => process_json(read(input)),
        };
        if response.len() > output_capacity {
            return result(3, response.len());
        }
        if !response.is_empty() {
            // SAFETY: output is non-null, writable and disjoint from each input.
            unsafe { std::ptr::copy_nonoverlapping(response.as_ptr(), output, response.len()) };
        }
        result(0, response.len())
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn panic_is_mapped_to_transport_status() {
        let r = guarded(|| panic!("synthetic boundary failure"));
        assert_eq!((r.status, r.len), (4, 0));
    }
}
