use memoed_core::process_json;
use serde_json::{Value, json};
fn source() -> Value {
    serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json")).unwrap()
        ["source"]
        .clone()
}
fn query(sources: Vec<Value>, text: &str, time: Value) -> Value {
    let ids: Vec<Value> = sources.iter().map(|s| s["id"].clone()).collect();
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":text,"sourceIds":ids,"timeFilter":time,"limit":8,"includeSamples":true},"sources":sources,"indexHits":[]});
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
#[test]
fn reference_text_with_no_place_remains_searchable_and_is_never_a_confirmed_visit() {
    let r = query(vec![source()], "참고", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["status"], "matches");
    assert_eq!(r["result"]["cards"][0]["purpose"], "reference");
    assert_eq!(r["result"]["cards"][0]["visitStatus"], "unconfirmed");
    assert!(r["result"]["cards"][0]["placeId"].is_null());
}
#[test]
fn unknown_dates_do_not_match_a_time_filter_using_observed_or_recorded_time() {
    let request = json!({"schemaVersion":1,"operation":"time_range","precision":"day","local":"2026-11-14","zone":"Etc/UTC"});
    let range: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    let r = query(vec![source()], "참고", range["result"].clone());
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
    assert_eq!(r["result"]["unknownTimeCount"], 1);
    let mut unknown = range["result"].clone();
    unknown["zone"] = Value::Null;
    unknown["status"] = json!("unknown_timezone");
    unknown["startUtcMs"] = Value::Null;
    unknown["endUtcMs"] = Value::Null;
    unknown["resolvedLocal"] = Value::Null;
    let r = query(vec![source()], "참고", unknown);
    assert_eq!(r["result"]["status"], "needs_time_resolution");
}
#[test]
fn hidden_deleted_sources_and_duplicate_lineage_do_not_inflate_evidence() {
    let s = source();
    let mut duplicate = s.clone();
    duplicate["id"] = json!("duplicate");
    let r = query(vec![s.clone(), duplicate], "참고", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"].as_array().unwrap().len(), 1);
    assert_eq!(r["result"]["duplicateLineageCount"], 1);
    let mut hidden = s;
    hidden["status"] = json!("hidden");
    let r = query(vec![hidden], "참고", Value::Null);
    assert_eq!(r["result"]["cards"], json!([]));
}
#[test]
fn an_empty_query_requires_input_and_never_silently_browses_every_source() {
    let r = query(vec![source()], " \t", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["status"], "needs_query");
    assert_eq!(r["result"]["cards"], json!([]));
}
#[test]
fn stale_or_out_of_scope_index_hits_cannot_bypass_current_source_validation() {
    let s = source();
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":"not present","sourceIds":[s["id"]],"timeFilter":null,"limit":8,"includeSamples":true},"sources":[s],"indexHits":[{"sourceId":"source-synthetic","version":{"rowRevision":6,"contentRevision":1,"sourceEpoch":3}},{"sourceId":"outside","version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":1}}]});
    let r: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
    assert_eq!(r["result"]["rejectedIndexHits"], 2);
}
#[test]
fn samples_are_excluded_by_default_and_results_do_not_turn_plan_text_into_a_visit() {
    let mut s = source();
    s["content"]["purpose"] = json!("plan");
    let r = query(vec![s.clone()], "참고", Value::Null);
    assert_eq!(r["result"]["cards"][0]["purpose"], "plan");
    assert_eq!(r["result"]["cards"][0]["visitStatus"], "unconfirmed");
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":"참고","sourceIds":[s["id"]],"timeFilter":null,"limit":8},"sources":[s]});
    let r: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
}
