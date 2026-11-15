//! Public wire contract: payload-free lifecycle messages reject hidden arguments.
use memoed_core::{
    runtime::RuntimeEvent,
    sources::{SourceEvent, TransferEvent},
};
use serde::de::DeserializeOwned;
use serde_json::json;
fn strict<E: DeserializeOwned>(tags: &[&str]) {
    for tag in tags {
        assert!(
            serde_json::from_value::<E>(json!({"type":tag})).is_ok(),
            "valid {tag}"
        );
        assert!(
            serde_json::from_value::<E>(json!({"type":tag,"unexpected":true})).is_err(),
            "{tag} silently accepted an unknown argument"
        );
    }
}
#[test]
fn runtime_lifecycle_events_reject_unknown_arguments() {
    strict::<RuntimeEvent>(&["tick", "cancel", "retry_cleanup", "continue_partial"]);
}
#[test]
fn source_lifecycle_events_reject_unknown_arguments() {
    strict::<SourceEvent>(&["tick", "cancel", "retry"]);
}
#[test]
fn transfer_lifecycle_events_reject_unknown_arguments() {
    strict::<TransferEvent>(&["tick", "cancel", "cleanup_requested"]);
}
