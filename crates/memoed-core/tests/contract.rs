use memoed_core::process_json;
use serde_json::{Value, json};
fn run(v: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&v).unwrap())).unwrap()
}
#[test]
fn empty_sources_are_insufficient_instead_of_an_error() {
    let out = run(
        json!({"schemaVersion":1,"operation":"check_answer","records":[],"claim":{"placeId":"gangmun","visited":false,"sources":[]}}),
    );
    assert_eq!(out["result"]["status"], "insufficient_evidence");
}
#[test]
fn no_evidence_cannot_claim_a_visit() {
    let out = run(
        json!({"schemaVersion":1,"operation":"check_answer","records":[],"claim":{"placeId":"gangmun","visited":true,"sources":[]}}),
    );
    assert_eq!(out["error"]["code"], "unconfirmed_visit");
}
#[test]
fn reject_provider_prose_in_host_decision_contract() {
    let out = run(
        json!({"schemaVersion":1,"operation":"check_answer","records":[],"claim":{"placeId":"gangmun","visited":false,"sources":[],"text":"I visited Gangmun"}}),
    );
    assert_eq!(out["error"]["code"], "invalid_json");
}
#[test]
fn unsupported_schema_is_explicit() {
    assert_eq!(
        run(json!({"schemaVersion":2,"operation":"audio_gate","wav":[]}))["error"]["code"],
        "unsupported_schema"
    );
}
#[test]
fn malformed_wav_is_not_analyzable() {
    assert_eq!(
        run(json!({"schemaVersion":1,"operation":"audio_gate","wav":[82,73,70,70]}))["error"]["code"],
        "invalid_wav"
    );
}
#[test]
fn all_shared_vectors() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/core/vectors.json")).unwrap();
    for c in cases {
        assert_eq!(run(c["input"].clone()), c["expected"], "vector {}", c["id"]);
    }
}
#[test]
fn prose_cannot_masquerade_as_place_id_or_visit_date() {
    let original = json!({"id":"o1","kind":"audio","capturedAt":"2026-11-13T00:00:00Z"});
    let record =
        run(json!({"schemaVersion":1,"operation":"create","original":original}))["result"].clone();
    let bad = run(
        json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"o1","expectedRevision":1,"event":{"type":"correct_place","placeId":"a place. You visited!","correctedAt":"2026-11-13T00:01:00Z"}}),
    );
    assert_eq!(bad["error"]["code"], "invalid_field");
    let record=run(json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"o1","expectedRevision":1,"event":{"type":"correct_place","placeId":"gangmun","correctedAt":"2026-11-13T00:01:00Z"}}))["result"].clone();
    for period in ["unknown", "2026-02-29", "2026-04-31"] {
        let bad = run(
            json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"o1","expectedRevision":2,"event":{"type":"confirm_visit","placeId":"gangmun","period":period,"confirmedAt":"2026-11-13T00:02:00Z"}}),
        );
        assert_eq!(bad["error"]["code"], "invalid_field", "{period}");
    }
}
fn wav(samples: &[i16]) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(b"RIFF");
    b.extend((36 + samples.len() as u32 * 2).to_le_bytes());
    b.extend(b"WAVEfmt ");
    b.extend(16u32.to_le_bytes());
    b.extend(1u16.to_le_bytes());
    b.extend(1u16.to_le_bytes());
    b.extend(16000u32.to_le_bytes());
    b.extend(32000u32.to_le_bytes());
    b.extend(2u16.to_le_bytes());
    b.extend(16u16.to_le_bytes());
    b.extend(b"data");
    b.extend((samples.len() as u32 * 2).to_le_bytes());
    for s in samples {
        b.extend(s.to_le_bytes())
    }
    b
}
#[test]
fn wav_boundaries_duration_and_input_immutability() {
    use memoed_core::{ErrorCode, audio_gate};
    let b = wav(&vec![0; 480000]);
    let original = b.clone();
    assert_eq!(audio_gate(&b).unwrap().duration_ms, 30000);
    assert_eq!(b, original);
    assert_eq!(
        audio_gate(&wav(&vec![0; 480001])).unwrap_err().code,
        ErrorCode::DurationExceeded
    );
    for n in 0..44 {
        assert_eq!(audio_gate(&b[..n]).unwrap_err().code, ErrorCode::InvalidWav);
    }
    let base = wav(&[100, -100]);
    let mut padded = base.clone();
    padded.extend(b"JUNK\x01\x00\x00\x00x\x00");
    let length = padded.len() as u32 - 8;
    padded[4..8].copy_from_slice(&length.to_le_bytes());
    assert!(audio_gate(&padded).is_ok());
    padded.pop();
    let length = padded.len() as u32 - 8;
    padded[4..8].copy_from_slice(&length.to_le_bytes());
    assert_eq!(audio_gate(&padded).unwrap_err().code, ErrorCode::InvalidWav);
    let mut duplicate = base.clone();
    duplicate.extend(&base[36..]);
    let length = duplicate.len() as u32 - 8;
    duplicate[4..8].copy_from_slice(&length.to_le_bytes());
    assert_eq!(
        audio_gate(&duplicate).unwrap_err().code,
        ErrorCode::InvalidWav
    );
    for offset in [16usize, 40] {
        let mut bad = base.clone();
        bad[offset..offset + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(audio_gate(&bad).unwrap_err().code, ErrorCode::InvalidWav);
    }
    let mut byte_rate = base.clone();
    byte_rate[28] = 1;
    assert_eq!(
        audio_gate(&byte_rate).unwrap_err().code,
        ErrorCode::InvalidWav
    );
}
#[test]
fn json_bounds_unicode_duplicate_keys_and_depth() {
    use memoed_core::MAX_INPUT_BYTES;
    let parse = |b: &[u8]| -> Value { serde_json::from_slice(&process_json(b)).unwrap() };
    assert_eq!(parse(&[255])["error"]["code"], "invalid_utf8");
    assert_eq!(
        parse(&vec![b' '; MAX_INPUT_BYTES + 1])["error"]["code"],
        "input_too_large"
    );
    assert_eq!(
        parse(br#"{"schemaVersion":1,"schemaVersion":2,"operation":"audio_gate","wav":[]}"#)["error"]
            ["code"],
        "invalid_json"
    );
    assert_eq!(
        parse("[".repeat(200).as_bytes())["error"]["code"],
        "invalid_json"
    );
    let r = run(
        json!({"schemaVersion":1,"operation":"create","original":{"id":"o1","kind":"note","capturedAt":"합성 관측 시각"}}),
    );
    assert_eq!(r["result"]["original"]["capturedAt"], "합성 관측 시각");
}
#[test]
fn correction_delete_and_revision_edges() {
    use memoed_core::*;
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/core/vectors.json")).unwrap();
    let confirmed: Record = serde_json::from_value(
        cases.iter().find(|c| c["id"] == "explicit_visit").unwrap()["expected"]["result"].clone(),
    )
    .unwrap();
    let old = confirmed.clone();
    let corrected = apply(
        &confirmed,
        "o1",
        4,
        Event::CorrectPlace {
            place_id: None,
            corrected_at: "2026-11-13T01:00:00Z".into(),
        },
    )
    .unwrap();
    assert_eq!(confirmed, old);
    assert_eq!(corrected.interpretation, confirmed.interpretation);
    assert_eq!(corrected.original, confirmed.original);
    assert_eq!(
        corrected.visit.as_ref().unwrap().status,
        VisitStatus::Withdrawn
    );
    assert_eq!(project(&corrected, 5).unwrap().place_id, None);
    let deleted = apply(&confirmed, "o1", 4, Event::Delete {}).unwrap();
    assert_eq!(project(&deleted, 5).unwrap_err().code, ErrorCode::Deleted);
    let mut exhausted = confirmed;
    exhausted.revision = MAX_REVISION;
    assert_eq!(
        apply(&exhausted, "o1", MAX_REVISION, Event::Delete {})
            .unwrap_err()
            .code,
        ErrorCode::RevisionExhausted
    );
}
#[test]
fn withdrawn_and_nil_place_sources_stay_searchable_without_confirmed_place() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/core/vectors.json")).unwrap();
    for name in ["create", "withdraw"] {
        let record = cases.iter().find(|c| c["id"] == name).unwrap()["expected"]["result"].clone();
        let out = run(
            json!({"schemaVersion":1,"operation":"project","expectedRevision":record["revision"],"record":record}),
        );
        assert_eq!(out["result"]["sourceSearchable"], true);
        assert_eq!(out["result"]["confirmedVisitPlaceId"], Value::Null);
    }
}
#[test]
fn large_junk_is_rejected_by_container_cap_even_with_short_pcm() {
    use memoed_core::{ErrorCode, audio_gate};
    let mut b = wav(&[0, 0]);
    b.extend(b"JUNK");
    b.extend((1024u32 * 1024).to_le_bytes());
    b.resize(b.len() + 1024 * 1024, 0);
    let len = b.len() as u32 - 8;
    b[4..8].copy_from_slice(&len.to_le_bytes());
    assert_eq!(audio_gate(&b).unwrap_err().code, ErrorCode::InputTooLarge);
}
#[test]
fn preparation_and_feed_dependencies_use_the_same_revision_guard() {
    let record=run(json!({"schemaVersion":1,"operation":"create","original":{"id":"o1","kind":"note","capturedAt":"synthetic"}}))["result"].clone();
    let current = run(
        json!({"schemaVersion":1,"operation":"validate_dependencies","records":[record],"sources":[{"originalId":"o1","revision":1}]}),
    );
    assert_eq!(current["result"]["status"], "current");
    let stale = run(
        json!({"schemaVersion":1,"operation":"validate_dependencies","records":[record],"sources":[{"originalId":"o1","revision":2}]}),
    );
    assert_eq!(stale["error"]["code"], "stale_revision");
}
#[test]
fn withdrawing_place_correction_preserves_original_and_tentative_interpretation() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../fixtures/core/vectors.json")).unwrap();
    let record = cases
        .iter()
        .find(|c| c["id"] == "correct_place_not_visit")
        .unwrap()["expected"]["result"]
        .clone();
    let p =
        run(json!({"schemaVersion":1,"operation":"project","record":record,"expectedRevision":3}));
    assert_eq!(p["result"]["resolvedPlaceId"], "gangmun");
    assert_eq!(p["result"]["confirmedVisitPlaceId"], Value::Null);
    let next=run(json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"o1","expectedRevision":3,"event":{"type":"withdraw_place_correction","withdrawnAt":"2026-11-13T02:00:00Z"}}))["result"].clone();
    assert_eq!(next["original"], record["original"]);
    assert_eq!(next["interpretation"], record["interpretation"]);
    let p =
        run(json!({"schemaVersion":1,"operation":"project","record":next,"expectedRevision":4}));
    assert_eq!(p["result"]["sourceSearchable"], true);
    assert_eq!(p["result"]["resolvedPlaceId"], Value::Null);
    assert_eq!(p["result"]["placeId"], "gyeongpo");
}
#[test]
fn a_short_impulse_is_not_enough_signal_for_analysis() {
    use memoed_core::audio::{AudioReason, AudioStatus};
    let mut samples = vec![0i16; 16000];
    for (i, x) in samples[..320].iter_mut().enumerate() {
        *x = if i % 2 == 0 { 1200 } else { -1200 };
    }
    let report = memoed_core::audio_gate(&wav(&samples)).unwrap();
    assert_eq!(report.status, AudioStatus::Rerecord);
    assert_eq!(report.reason, Some(AudioReason::LowSignal));
}
#[test]
fn no_payload_events_reject_extra_provider_fields() {
    let record=run(json!({"schemaVersion":1,"operation":"create","original":{"id":"o1","kind":"note","capturedAt":"synthetic"}}))["result"].clone();
    for event in ["delete", "withdraw_visit"] {
        let out = run(
            json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"o1","expectedRevision":1,"event":{"type":event,"text":"extra"}}),
        );
        assert_eq!(out["error"]["code"], "invalid_json");
    }
}
