use memoed_core::{
    SourceKind,
    content::{ContentPurpose, text_content},
    process_json,
};
use serde_json::{Value, json};

fn call(request: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
fn source() -> Value {
    let text = text_content(
        &SourceKind::Note,
        2,
        ContentPurpose::Reference,
        "서울 ＡＢＣ café",
        None,
    )
    .unwrap();
    json!({"schemaVersion":1,"id":"source_one","ownerId":"owner_one","kind":"note",
        "origin":"attested_own_import","isSample":false,"status":"active","uploadStatus":"pending",
        "rowRevision":7,"contentRevision":2,"sourceEpoch":3,
        "original":{"sha256":text.content.original_sha256,"bytes":text.original_bytes,"availability":"local","handle":"original_one"},
        "content":text.content,"correction":null,"sourceDeclaredAt":null,
        "firstObservedAtMs":1794690000000_i64,"recordedAtMs":1794691000000_i64})
}
fn validate(source: Value) -> Value {
    call(json!({"schemaVersion":1,"operation":"source_validate","source":source}))
}

#[test]
fn normalization_is_a_search_projection_and_never_rewrites_original_text_or_hash() {
    let original = source();
    let result = validate(original.clone());
    assert_eq!(result["ok"], true, "{result}");
    let r = &result["result"];
    assert_eq!(r["searchKey"], "서울 abc café");
    assert_eq!(r["rowRevision"], 7);
    assert_eq!(r["contentRevision"], 2);
    assert_eq!(
        r["lineageGroup"],
        format!(
            "sha256:{}",
            original["original"]["sha256"].as_str().unwrap()
        )
    );
    assert_eq!(r["indexable"], true);
    assert_eq!(r["purpose"], "reference");
    assert_eq!(original["content"]["body"], "서울 ＡＢＣ café");
}
#[test]
fn original_hash_revision_and_local_handle_are_validated_before_indexing() {
    for (field, value) in [
        ("sha256", json!("0".repeat(64))),
        ("bytes", json!(1)),
        ("handle", Value::Null),
    ] {
        let mut s = source();
        s["original"][field] = value;
        assert_eq!(validate(s)["ok"], false, "{field}");
    }
    let mut s = source();
    s["contentRevision"] = json!(3);
    assert_eq!(validate(s)["ok"], false);
    let mut s = source();
    s["id"] = json!("https://private.invalid/file");
    assert_eq!(validate(s)["ok"], false);
}
#[test]
fn correction_keeps_original_separate_and_does_not_invent_a_new_content_revision() {
    let mut s = source();
    s["correction"] = json!({"body":"수정 ＦＯＯ","revision":1,"baseContentRevision":2,"recordedAtMs":1794691000000_i64});
    let result = validate(s.clone());
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["result"]["searchKey"], "수정 foo");
    assert_eq!(result["result"]["contentRevision"], 2);
    s["correction"]["baseContentRevision"] = json!(1);
    assert_eq!(validate(s)["ok"], false);
}
#[test]
fn hidden_sources_do_not_enter_the_index_and_minimal_tombstones_have_no_sensitive_payload() {
    let mut s = source();
    s["status"] = json!("hidden");
    let result = validate(s.clone());
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["result"]["indexable"], false);
    assert_eq!(result["result"]["searchKey"], "");
    s["status"] = json!("deleted");
    assert_eq!(validate(s.clone())["ok"], false);
    for key in ["original", "content", "correction", "sourceDeclaredAt"] {
        s[key] = Value::Null;
    }
    let result = validate(s);
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["result"]["lineageGroup"].is_null());
}
#[test]
fn declared_unknown_time_is_preserved_and_a_forged_or_old_policy_range_is_rejected() {
    let mut s = source();
    let time = call(
        json!({"schemaVersion":1,"operation":"time_range","precision":"day","local":"2026-11-14","zone":null}),
    );
    s["sourceDeclaredAt"] = time["result"].clone();
    let result = validate(s.clone());
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["result"]["declaredStartUtcMs"].is_null());
    s["sourceDeclaredAt"]["startUtcMs"] = json!(1794690000000_i64);
    assert_eq!(validate(s.clone())["ok"], false);
    s["sourceDeclaredAt"]["startUtcMs"] = Value::Null;
    s["sourceDeclaredAt"]["policyVersion"] = json!("old-policy");
    assert_eq!(validate(s)["ok"], false);
}
