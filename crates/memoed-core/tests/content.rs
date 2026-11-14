use memoed_core::process_json;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
fn call(value: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&value).unwrap())).unwrap()
}
fn hash(s: &str) -> String {
    Sha256::digest(s.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn content() -> Value {
    let text = "강문에서 읽은 참고 글입니다.";
    json!({"schemaVersion":1,"purpose":"reference","contentRevision":1,"originalSha256":hash(text),"body":text,"method":"original_text","methodVersion":"utf8-v1","anchor":{"kind":"text","startByte":0,"endByte":text.len()}})
}
fn manifest(c: Value) -> Value {
    call(json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note","content":c}))
}
#[test]
fn rust_hashes_actual_content_and_evidence_instead_of_accepting_an_opaque_label() {
    let c = content();
    let r = manifest(c.clone());
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(
        r["result"]["payloadSha256"],
        hash(c["body"].as_str().unwrap())
    );
    assert_eq!(r["result"]["contentDigest"].as_str().unwrap().len(), 64);
    assert_eq!(r["result"]["evidenceId"].as_str().unwrap().len(), 64);
    let mut wrong = c.clone();
    wrong["body"] = json!("다른 내용");
    assert_eq!(manifest(wrong)["ok"], false);
    let mut version = c;
    version["methodVersion"] = json!("utf8-v2");
    assert_ne!(
        manifest(version)["result"]["evidenceId"],
        r["result"]["evidenceId"]
    );
}
#[test]
fn content_anchor_and_method_cannot_claim_another_modality() {
    let mut c = content();
    c["anchor"]["endByte"] = json!(2);
    assert_eq!(manifest(c)["ok"], false);
    let mut c = content();
    c["method"] = json!("asr");
    assert_eq!(manifest(c)["ok"], false);
    let mut c = content();
    c["contentRevision"] = json!(0);
    assert_eq!(manifest(c)["ok"], false);
}
#[test]
fn storing_content_uses_core_revision_control_and_delete_removes_sensitive_body() {
    let r = call(
        json!({"schemaVersion":1,"operation":"create","original":{"id":"source-1","kind":"note","capturedAt":"2026-11-14"}}),
    );
    let update = |record: &Value, c: Value| {
        call(
            json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"source-1","expectedRevision":record["revision"],"event":{"type":"store_content","content":c}}),
        )
    };
    let stored = update(&r["result"], content());
    assert_eq!(stored["ok"], true, "{stored}");
    assert_eq!(stored["result"]["revision"], 2);
    assert_eq!(update(&stored["result"], content())["ok"], false);
    let deleted = call(
        json!({"schemaVersion":1,"operation":"apply","record":stored["result"],"originalId":"source-1","expectedRevision":2,"event":{"type":"delete"}}),
    );
    assert_eq!(deleted["ok"], true);
    assert!(deleted["result"].get("content").is_none());
    assert_eq!(update(&deleted["result"], content())["ok"], false);
}
#[test]
fn content_changes_invalidate_interpretations_without_revoking_user_confirmation() {
    let r = call(
        json!({"schemaVersion":1,"operation":"create","original":{"id":"source-1","kind":"note","capturedAt":"2026-11-14"}}),
    );
    let mut record = r["result"].clone();
    record["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14"});
    record["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14","status":"confirmed"});
    let updated = call(
        json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"source-1","expectedRevision":1,"event":{"type":"store_content","content":content()}}),
    );
    assert_eq!(updated["ok"], true);
    assert!(updated["result"]["interpretation"].is_null());
    assert_eq!(updated["result"]["visit"]["status"], "confirmed");
}
#[test]
fn an_explicit_user_confirmation_remains_authoritative_for_a_plan_source() {
    let r = call(
        json!({"schemaVersion":1,"operation":"create","original":{"id":"source-1","kind":"note","capturedAt":"2026-11-14"}}),
    );
    let mut c = content();
    c["purpose"] = json!("plan");
    let stored = call(
        json!({"schemaVersion":1,"operation":"apply","record":r["result"],"originalId":"source-1","expectedRevision":1,"event":{"type":"store_content","content":c}}),
    );
    let mut record = stored["result"].clone();
    record["correction"] = json!({"status":"active","withdrawnAt":null,"placeId":"gangmun","correctedAt":"2026-11-14"});
    let confirm = call(
        json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"source-1","expectedRevision":2,"event":{"type":"confirm_visit","placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14"}}),
    );
    assert_eq!(confirm["ok"], true);
}
#[test]
fn raw_crlf_is_hashed_without_silently_rewriting_the_original() {
    let body = "합성 첫 줄\r\n둘째 줄입니다.";
    let mut c = content();
    c["body"] = json!(body);
    c["originalSha256"] = json!(hash(body));
    c["anchor"]["endByte"] = json!(body.len());
    assert_eq!(manifest(c)["ok"], true);
}
#[test]
fn a_first_ocr_attachment_cannot_revoke_an_explicit_user_confirmation() {
    let record = json!({"original":{"id":"photo-1","kind":"photo","capturedAt":"2026-11-14"},"revision":1,"deleted":false,"interpretation":{"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14"},"correction":null,"visit":{"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14","status":"confirmed"}});
    let c = json!({"schemaVersion":1,"purpose":"own_record","contentRevision":1,"body":"합성 표지판","originalSha256":"a".repeat(64),"method":"ocr","methodVersion":"synthetic-ocr-v1","anchor":{"kind":"frame","atMs":0,"frameSha256":"a".repeat(64)}});
    let stored = call(
        json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"photo-1","expectedRevision":1,"event":{"type":"store_content","content":c}}),
    );
    assert_eq!(stored["ok"], true);
    assert_eq!(stored["result"]["visit"]["status"], "confirmed");
    let projected = call(
        json!({"schemaVersion":1,"operation":"project","record":stored["result"],"expectedRevision":2}),
    );
    assert_eq!(projected["result"]["confirmedVisitPlaceId"], "gangmun");
}
#[test]
fn core_selects_a_bounded_utf8_excerpt_from_a_long_original_with_exact_byte_anchors() {
    let body = "합성 원문. ".repeat(6000);
    let result = call(
        json!({"schemaVersion":1,"operation":"text_content","sourceKind":"web","contentRevision":1,"purpose":"reference","text":body}),
    );
    assert_eq!(result["ok"], true, "{result}");
    let c = &result["result"]["content"];
    assert_eq!(c["originalSha256"], hash(&body));
    assert_eq!(c["method"], "original_text_excerpt");
    let excerpt = c["body"].as_str().unwrap();
    assert!(excerpt.len() <= 32768);
    assert_eq!(c["anchor"]["endByte"], excerpt.len());
    assert!(body.starts_with(excerpt));
    assert_eq!(result["result"]["truncated"], true);
    let bad = call(
        json!({"schemaVersion":1,"operation":"text_content","sourceKind":"web","contentRevision":1,"purpose":"reference","text":"합성","range":{"startByte":1,"endByte":3}}),
    );
    assert_eq!(bad["ok"], false);
}
