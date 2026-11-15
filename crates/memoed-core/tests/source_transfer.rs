use memoed_core::process_json;
use serde_json::{Value, json};
fn source() -> Value {
    serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json")).unwrap()
        ["source"]
        .clone()
}
fn call(intent: Value, sources: Vec<Value>) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&json!({"schemaVersion":1,"operation":"source_transfer_preview","intent":intent,"sources":sources})).unwrap())).unwrap()
}
fn intent() -> Value {
    let s = source();
    let version = json!({"rowRevision":1,"contentRevision":1,"sourceEpoch":3});
    json!({"ownerId":"owner-synthetic","purpose":"share","selections":[{"sourceId":s["id"],"version":version,"excerpt":null,"includeOriginal":false}],"collections":[{"id":"collection1","body":"검토할 준비 메모","sources":[{"sourceId":s["id"],"version":version}]}]})
}
#[test]
fn collection_only_transfer_never_attaches_the_source_original_or_excerpt() {
    let r = call(intent(), vec![source()]);
    assert_eq!(r["ok"], true, "{r}");
    let p = &r["result"];
    assert_eq!(p["payload"]["originals"], json!([]));
    assert_eq!(p["payload"]["excerpts"], json!([]));
    let wire = p["payloadJson"].as_str().unwrap();
    assert!(!wire.contains("합성 참고 글입니다."));
    assert!(!wire.contains("original-synthetic"));
    assert_eq!(serde_json::from_str::<Value>(wire).unwrap(), p["payload"]);
    assert_eq!(p["requiresReview"], true);
    assert_eq!(p["ready"], true);
}
#[test]
fn excerpt_redaction_is_over_exact_utf8_bytes_and_invalid_byte_boundaries_are_rejected() {
    let mut i = intent();
    i["collections"] = json!([]);
    i["selections"][0]["excerpt"] =
        json!({"range":{"startByte":0,"endByte":13},"redactions":[{"startByte":0,"endByte":6}]});
    let r = call(i.clone(), vec![source()]);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(
        r["result"]["payload"]["excerpts"][0]["body"],
        "[redacted] 참고"
    );
    i["selections"][0]["excerpt"]["range"]["endByte"] = json!(2);
    assert_eq!(call(i, vec![source()])["ok"], false);
}
#[test]
fn original_selection_requires_preparation_and_a_hidden_or_stale_source_cannot_transfer() {
    let mut i = intent();
    i["selections"][0]["includeOriginal"] = json!(true);
    let r = call(i.clone(), vec![source()]);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["ready"], false);
    assert_eq!(r["result"]["reason"], "original_copy_required");
    let mut hidden = source();
    hidden["status"] = json!("hidden");
    assert_eq!(call(i.clone(), vec![hidden])["ok"], false);
    i["selections"][0]["version"]["rowRevision"] = json!(9);
    assert_eq!(call(i, vec![source()])["ok"], false);
}
#[test]
fn sync_and_share_are_different_scopes_even_for_identical_selected_bytes() {
    let share = call(intent(), vec![source()]);
    assert_eq!(share["ok"], true, "{share}");
    let mut i = intent();
    i["purpose"] = json!("sync");
    let sync = call(i, vec![source()]);
    assert_eq!(sync["ok"], true, "{sync}");
    assert_ne!(
        share["result"]["payloadSha256"],
        sync["result"]["payloadSha256"]
    );
}
#[test]
fn overlapping_redactions_and_unselected_collection_dependencies_are_rejected() {
    let mut i = intent();
    i["selections"][0]["excerpt"] = json!({"range":{"startByte":0,"endByte":13},"redactions":[{"startByte":0,"endByte":6},{"startByte":3,"endByte":10}]});
    assert_eq!(call(i, vec![source()])["ok"], false);
    let mut i = intent();
    i["collections"][0]["sources"][0]["sourceId"] = json!("unselected");
    assert_eq!(call(i, vec![source()])["ok"], false);
}
#[test]
fn an_original_on_another_device_never_creates_a_local_copy_request_or_ready_transfer() {
    let mut s = source();
    s["original"]["availability"] = json!("other_device");
    s["original"]["handle"] = Value::Null;
    let mut i = intent();
    i["selections"][0]["includeOriginal"] = json!(true);
    let r = call(i, vec![s]);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["ready"], false);
    assert_eq!(r["result"]["reason"], "original_unavailable");
    assert_eq!(r["result"]["originalCopies"], json!([]));
}
#[test]
fn a_large_text_selection_is_rejected_before_it_can_exhaust_the_state_transport_envelope() {
    let mut i = intent();
    let template = i["collections"][0].clone();
    i["collections"] = (0..8)
        .map(|n| {
            let mut c = template.clone();
            c["id"] = json!(format!("c{n}"));
            c["body"] = json!("a".repeat(32768));
            c
        })
        .collect::<Vec<_>>()
        .into();
    let r = call(i, vec![source()]);
    assert_eq!(
        r["ok"], false,
        "large text must be bounded before journal growth"
    );
    assert_eq!(r["error"]["code"], "output_too_large");
}
