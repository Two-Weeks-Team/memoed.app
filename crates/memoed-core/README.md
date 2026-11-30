# Memoed Rust Core

Memoed's shared decision engine for Android, iOS, Chrome, and the web preview. It keeps saved originals, model interpretations, and user corrections distinct, and decides which evidence an answer or preparation choice can use.

The crate contains deterministic logic over host-supplied snapshots. It performs no I/O or persistence and forbids unsafe Rust.

[Product overview](../../README.md) · [Build guide](../../docs/build/README.md#core-checks) · [Recorded evidence](../../docs/evidence/README.md) · [MIT license](../../LICENSE)

## What the core owns

| Responsibility | Implementation |
| --- | --- |
| Validate answer citations against the source revisions actually read, and check confirmed-visit claims. | [Answer validation](src/runtime/answers.rs), [source model and workflows](src/sources/) |
| Build bounded explanation packets and accept only approved excerpts or templates with valid evidence references. | [Explanation validation](src/runtime/explain.rs) |
| Define task instructions, schemas, and versioned request identities used by the SDK adapters. | [Task contracts](src/runtime/request.rs), [task definitions](src/runtime/tasks.rs) |
| Evaluate host capabilities, inference mode, and consent before authorizing work. | [Routing policy](src/runtime/policy.rs), [runtime types](src/runtime/types.rs) |
| Account for reserved attempts and handle recorded outcomes, unknown outcomes, and recovery. | [Attempt ledger](src/runtime/ledger.rs), [runtime workflow](src/runtime/workflow.rs) |
| Pin preparation choices to source revisions so a correction flags the affected choice for review. | [Preparation projection](src/runtime/prepare.rs), [dependency model](src/domain.rs) |

For example, a saved article about Carmel remains a reading reference even if the user separately confirms a visit. Correcting a dawn note can flag the preparation choice that depends on that note while preserving the original wording and unrelated parking choice.

## The host boundary

The core returns decisions and effects. Each host supplies trusted inputs and executes those effects:

- **Core:** source identity and revisions, validation, policy, workflow state, evidence checks, and preparation dependencies.
- **Host:** UI, capture and OS permissions, storage, clock and capability observations, official provider SDK calls, and durable execution records.

Shared policy does not require identical SDK transports or prompt bytes on every platform. Android's typed-plan transport has its own versioned contract. The attempt ledger governs application accounting and recovery; it is not a provider billing cap or a guarantee of exactly-once network delivery.

## One core, three platform integrations

| Platform | Connection to Rust | Host implementation |
| --- | --- | --- |
| Android | [Native library](../memoed-native/) through JNI | [Android app](../../apps/android/), [Kotlin runtime adapter](../../adapters/android/MemoedRuntime.kt) |
| iOS | [Native library](../memoed-native/) through a C ABI | [Swift binding](../../adapters/swift/MemoedNative.swift), [iOS app and build guide](../../apps/ios/README.md) |
| Chrome and web | [WebAssembly binding](../memoed-wasm/) | [Companion host](../../apps/companion/), [Chrome question workflow](../../apps/companion/src/chrome-goal-run.ts) |

Firebase AI Logic and platform-local models run in the hosts, not inside this crate. See the [platform evidence index](../../docs/evidence/README.md) for the SDK, model, build, and runtime observations associated with each recorded run.

## Public API

The entry points are in [`src/lib.rs`](src/lib.rs):

| Entry point | Purpose |
| --- | --- |
| `decide(Request)` | Evaluate a typed request and return a typed decision or core error. |
| `process_json(&[u8])` | Decode a JSON request and return a JSON response, including validation errors. |
| `process_original_bytes(&[u8], &[u8])` | Supply JSON metadata and original bytes in separate bounded buffers for original resolution or WAV validation. |

The JSON contract uses `schemaVersion: 1` and a snake-case `operation`. Requests reject unknown fields. Input and output buffers are each bounded at 4 MiB.

A model-free request for search terms:

```rust
fn main() {
    let request = br#"{"schemaVersion":1,"operation":"source_search_terms","text":"Carmel dawn"}"#;
    let response = memoed_core::process_json(request);
    println!("{}", String::from_utf8_lossy(&response));
}
```

For executable contract examples, start with [JSON contract tests](tests/contract.rs), [source-query tests](tests/source_query.rs), and [runtime tests](tests/runtime.rs).

## Run the checks

From the repository root, using the pinned [Rust toolchain](../../rust-toolchain.toml):

```sh
# This crate's unit, integration, and documentation tests
cargo test --locked -p memoed-core

# Full Rust workspace checks
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
```

Core tests exercise deterministic contracts. Live model inference, platform packaging, and device behavior have separate build steps and evidence in the [build guide](../../docs/build/README.md) and [evidence index](../../docs/evidence/README.md).
