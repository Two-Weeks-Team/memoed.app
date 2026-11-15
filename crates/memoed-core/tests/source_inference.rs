use memoed_core::process_json;
use serde_json::{Value, json};
fn call(sources: Vec<Value>) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&json!({"schemaVersion":1,"operation":"source_inference_snapshot","ownerId":"owner-synthetic","sources":sources})).unwrap())).unwrap()
}
fn source() -> Value {
    serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json")).unwrap()
        ["source"]
        .clone()
}
#[test]
fn rust_builds_an_inference_projection_without_inventing_event_time_or_visits() {
    let s = source();
    let r = call(vec![s.clone()]);
    assert_eq!(r["ok"], true, "{r}");
    let r = &r["result"];
    assert_eq!(r["records"][0]["original"]["capturedAt"], "unknown");
    assert!(r["sourceTimes"][0]["declaredAt"].is_null());
    assert!(r["records"][0]["visit"].is_null());
    assert_eq!(r["records"][0]["content"]["body"], s["content"]["body"]);
    assert_eq!(r["sourceVersions"][0]["rowRevision"], 1);
    assert_eq!(r["sourceVersions"][0]["contentRevision"], 1);
    assert_eq!(r["sourceVersions"][0]["tombstoneGeneration"], 0);
    assert_eq!(r["sourceVersions"][0]["accessEpoch"], 3);
}
#[test]
fn user_text_corrections_are_marked_derived_evidence_and_keep_the_original_hash_and_anchor() {
    let mut s = source();
    s["rowRevision"] = json!(7);
    s["correction"] = json!({"body":"수정된 계획","revision":2,"baseContentRevision":1,"recordedAtMs":1794691000000_i64});
    let r = call(vec![s.clone()]);
    assert_eq!(r["ok"], true, "{r}");
    let c = &r["result"]["records"][0]["content"];
    assert_eq!(c["body"], "수정된 계획");
    assert_eq!(c["method"], "user_correction");
    assert_eq!(c["originalSha256"], s["original"]["sha256"]);
    assert_eq!(c["anchor"]["kind"], "user_correction");
    assert_eq!(c["anchor"]["originalAnchor"], s["content"]["anchor"]);
    assert_eq!(c["anchor"]["correctionRevision"], 2);
    assert_eq!(r["result"]["sourceVersions"][0]["rowRevision"], 7);
    assert_eq!(r["result"]["sourceVersions"][0]["contentRevision"], 1);
    assert_eq!(s["content"]["body"], "합성 참고 글입니다.");
}
#[test]
fn hidden_foreign_or_unanalyzed_sources_cannot_become_inference_evidence() {
    let mut hidden = source();
    hidden["status"] = json!("hidden");
    assert_eq!(call(vec![hidden])["ok"], false);
    let mut foreign = source();
    foreign["ownerId"] = json!("other-owner");
    assert_eq!(call(vec![foreign])["ok"], false);
    let mut media = source();
    media["content"] = Value::Null;
    assert_eq!(call(vec![media])["ok"], false);
}
#[test]
fn duplicate_originals_do_not_become_two_independent_inference_sources() {
    let first = source();
    let mut second = first.clone();
    second["id"] = json!("second-import");
    let r = call(vec![first, second]);
    assert_eq!(r["ok"], false, "{r}");
    assert_eq!(r["error"]["code"], "duplicate_source");
}
#[test]
fn the_shared_runtime_accepts_the_rust_built_corrected_source_projection() {
    let mut s = source();
    s["rowRevision"] = json!(7);
    s["correction"] = json!({"body":"새 정정문","revision":2,"baseContentRevision":1,"recordedAtMs":1794691000000_i64});
    let snapshot = call(vec![s]);
    assert_eq!(snapshot["ok"], true, "{snapshot}");
    let snapshot = &snapshot["result"];
    let mut request: Value =
        serde_json::from_str(include_str!("../../../fixtures/core/runtime-content.json")).unwrap();
    request["spec"]["ownerId"] = json!("owner-synthetic");
    request["spec"]["records"] = snapshot["records"].clone();
    request["spec"]["scope"]["sources"] = snapshot["sources"].clone();
    request["spec"]["scope"]["sourceVersions"] = snapshot["sourceVersions"].clone();
    let result: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(
        result["result"]["state"]["spec"]["records"][0]["content"]["method"],
        "user_correction"
    );
    assert_eq!(
        result["result"]["state"]["spec"]["records"][0]["revision"],
        7
    );
}
#[test]
fn an_existing_explicit_user_confirmation_keeps_its_own_revision_separate_from_the_source_row() {
    let mut s = source();
    s["rowRevision"] = json!(7);
    s["isSample"] = json!(false);
    let judgment = json!({"original":{"id":s["id"],"kind":"note","capturedAt":"unknown"},"revision":43,"deleted":false,"interpretation":null,"correction":{"status":"active","withdrawnAt":null,"placeId":"gangmun","correctedAt":"2026-11-15"},"visit":{"placeId":"gangmun","period":"2026-11-14","confirmedAt":"2026-11-15","status":"confirmed"},"content":null});
    let request = json!({"schemaVersion":1,"operation":"source_inference_snapshot","ownerId":"owner-synthetic","sources":[s],"judgments":[judgment]});
    let result: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(result["ok"], true, "{result}");
    let r = &result["result"];
    assert_eq!(r["records"][0]["revision"], 43);
    assert_eq!(r["records"][0]["visit"]["status"], "confirmed");
    assert_eq!(r["sourceVersions"][0]["rowRevision"], 7);
    assert_eq!(r["sourceVersions"][0]["judgmentRevision"], 43);
    assert_eq!(r["sourceVersions"][0]["accessEpoch"], 3);
    let mut run: Value =
        serde_json::from_str(include_str!("../../../fixtures/core/runtime-content.json")).unwrap();
    run["spec"]["ownerId"] = json!("owner-synthetic");
    run["spec"]["records"] = r["records"].clone();
    run["spec"]["scope"]["sources"] = r["sources"].clone();
    run["spec"]["scope"]["sourceVersions"] = r["sourceVersions"].clone();
    let r: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&run).unwrap())).unwrap();
    assert_eq!(r["ok"], true, "{r}");
}

#[test]
fn judgments_from_another_selection_or_deleted_rows_cannot_be_silently_joined() {
    let s = source();
    let judgment = json!({"original":{"id":s["id"],"kind":"note","capturedAt":"unknown"},"revision":43,"deleted":false,"interpretation":null,"correction":null,"visit":null});
    let mut foreign = judgment.clone();
    foreign["original"]["id"] = json!("another-source");
    let mut deleted = judgment.clone();
    deleted["deleted"] = json!(true);
    let mut wrong_kind = judgment.clone();
    wrong_kind["original"]["kind"] = json!("audio");
    for judgments in [
        vec![foreign],
        vec![deleted],
        vec![wrong_kind],
        vec![judgment.clone(), judgment],
    ] {
        let request = json!({"schemaVersion":1,"operation":"source_inference_snapshot","ownerId":"owner-synthetic","sources":[s],"judgments":judgments});
        let result: Value =
            serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
        assert_eq!(result["ok"], false, "{result}");
    }
}
