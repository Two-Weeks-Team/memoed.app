#ifndef MEMOED_CORE_V1_H
#define MEMOED_CORE_V1_H
#include <stddef.h>
#include <stdint.h>
#if defined(_WIN32)
#define MEMOED_API __declspec(dllimport)
#else
#define MEMOED_API
#endif
#ifdef __cplusplus
extern "C" {
#endif
#define MEMOED_MAX_INPUT_BYTES 4194304
#define MEMOED_MAX_OUTPUT_BYTES 4194304
typedef struct memoed_result_v1 { uint32_t status; size_t len; } memoed_result_v1;
/* status: 0 JSON written; 1 null with nonzero length; 2 invalid length;
 * 3 insufficient capacity (len=required); 4 Rust unwind caught; 5 overlap.
 * JSON domain errors have transport status 0, ok=false and stable error.code.
 * Query required capacity using output=NULL, capacity=0. Repeat the identical input.
 * Caller owns input/output and frees them with its own allocator; Rust retains none.
 * Input is immutable; output is untouched on any nonzero status. Not NUL terminated.
 * Non-null pointers MUST be valid for the stated length/capacity; no aliasing/concurrent
 * mutation. Arbitrary invalid pointers, process abort/OOM are outside panic recovery.
 * Independent buffers may be processed concurrently. No global or thread-local state.
 */
MEMOED_API memoed_result_v1 memoed_process_v1(const uint8_t *input, size_t input_len,
                                            uint8_t *output, size_t output_capacity);
/* The JSON and original each have a MEMOED_MAX_INPUT_BYTES bound. Both are
 * immutable; the output must be disjoint from each. Status and ownership are
 * the same as memoed_process_v1. */
MEMOED_API memoed_result_v1 memoed_process_original_v1(const uint8_t *input, size_t input_len,
                                                     const uint8_t *original, size_t original_len,
                                                     uint8_t *output, size_t output_capacity);
#ifdef __cplusplus
}
#endif
#endif
