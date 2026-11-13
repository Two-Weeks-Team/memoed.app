//! C ABI: no allocation or ownership crosses this boundary. See adapters/native/memoed.h.
use memoed_core::{MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, process_json};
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
    guarded(|| {
        if input_len > MAX_INPUT_BYTES || output_capacity > MAX_OUTPUT_BYTES {
            return result(2, 0);
        }
        if (input.is_null() && input_len != 0) || (output.is_null() && output_capacity != 0) {
            return result(1, 0);
        }
        let Some(input_end) = (input as usize).checked_add(input_len) else {
            return result(2, 0);
        };
        let Some(output_end) = (output as usize).checked_add(output_capacity) else {
            return result(2, 0);
        };
        if input_len != 0
            && output_capacity != 0
            && (input as usize) < output_end
            && (output as usize) < input_end
        {
            return result(5, 0);
        }
        let bytes = if input_len == 0 {
            &[]
        } else {
            // SAFETY: caller's readable-memory contract; length and null checked above.
            unsafe { std::slice::from_raw_parts(input, input_len) }
        };
        let response = process_json(bytes);
        if response.len() > output_capacity {
            return result(3, response.len());
        }
        // SAFETY: capacity, null and non-overlap checked above; caller guarantees writable memory.
        unsafe { std::ptr::copy_nonoverlapping(response.as_ptr(), output, response.len()) };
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
