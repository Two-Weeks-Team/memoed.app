//! Question focus is selected only from actually read, current synthetic evidence.
use memoed_core::{
    Record,
    content::sha256,
    runtime::{
        ExplainPacket, ReadCommand, ReadResult, ReadTool, RunSpec, RuntimeArtifact,
        build_explain_packet,
    },
};
use serde_json::{Value, json};

fn packet(query: &str, inputs: &[(&str, &str, &str)]) -> ExplainPacket {
    packet_with_saved(query, inputs, None, None)
}

fn packet_with_saved(
    query: &str,
    inputs: &[(&str, &str, &str)],
    saved: Option<ExplainPacket>,
    original_hashes: Option<&[String]>,
) -> ExplainPacket {
    let records: Vec<Record> = inputs.iter().enumerate().map(|(i, (kind, purpose, body))| {
        // Source-level metadata fixtures: media original bytes have their own identity,
        // independent of OCR/ASR text. This does not claim media decoding or device execution.
        let original_hash = original_hashes.map(|hashes| hashes[i].clone()).unwrap_or_else(|| {
            if matches!(*kind, "photo" | "audio") { sha256(format!("synthetic-{kind}-original-{i}").as_bytes()) }
            else { sha256(body.as_bytes()) }
        });
        let (method, anchor) = match *kind {
            "audio" => ("asr", json!({"kind":"audio","startMs":0,"endMs":1000})),
            "photo" => ("ocr", json!({"kind":"frame","atMs":0,"frameSha256":original_hash})),
            _ => ("original_text", json!({"kind":"text","startByte":0,"endByte":body.len()})),
        };
        serde_json::from_value(json!({"original":{"id":format!("src-{i}"),"kind":kind,"capturedAt":"2026-11-01"},
            "revision":1,"deleted":false,"interpretation":null,"correction":null,"visit":null,
            "content":{"schemaVersion":1,"purpose":purpose,"body":body,"contentRevision":1,
                "originalSha256":original_hash,"method":method,"methodVersion":"synthetic-v1","anchor":anchor}})).unwrap()
    }).collect();
    let refs: Vec<Value> = records
        .iter()
        .map(|r| json!({"originalId":r.original.id,"revision":r.revision}))
        .collect();
    let spec: RunSpec = serde_json::from_value(json!({"runId":"focus-test","ownerId":"owner","kind":"text_goal","locale":"en",
        "lease":{"generation":1,"expiresAtMs":9000},"nowMs":1000,"deadlineMs":8000,"stopAtMs":9000,
        "scope":{"digest":"scope","epoch":1,"sourceRevision":1,"serverSequence":1,"cloudAi":false,"sync":false,"share":false,
            "sources":refs,"sourceVersions":[]},"inputRef":"query","inputText":query})).unwrap();
    let sources = spec.scope.sources.clone();
    let artifact = RuntimeArtifact {
        sources: sources.clone(),
        read_results: vec![ReadResult {
            command: ReadCommand {
                tool: ReadTool::ReadSavedSource,
                sources,
            },
            records,
            receipt_id: "read-current".into(),
        }],
        explain_packet: saved,
        ..Default::default()
    };
    build_explain_packet(&spec, &artifact).unwrap().unwrap()
}

fn focused(packet: &ExplainPacket) -> Vec<&str> {
    packet
        .cards
        .iter()
        .filter(|c| c.focus)
        .map(|c| c.source.original_id.as_str())
        .collect()
}

#[test]
fn question_match_replaces_unrelated_front_cards_without_losing_them() {
    let p = packet(
        "Which receipt mentions Juniper?",
        &[
            ("note", "reference", "Museum opens in the morning."),
            ("note", "reference", "Train leaves from the west platform."),
            (
                "photo",
                "reference",
                "Vet receipt for Juniper: historical discharge instructions.",
            ),
        ],
    );
    assert_eq!(focused(&p), ["src-2"]);
    assert_eq!(p.cards.len(), 3);
    assert!(!p.cards[2].confirmed_visit);
}

#[test]
fn a_linked_original_is_focused_with_the_matching_document_and_conflicts_stay_visible() {
    let p = packet(
        "Apartment entry code?",
        &[
            (
                "note",
                "reference",
                "Correction: Entry code 9176. Arrival 18:30.",
            ),
            (
                "photo",
                "reference",
                "Host message: Entry code #6384* at the left post, gravel driveway past cedars.",
            ),
            ("note", "reference", "Museum entry code 2951."),
            (
                "audio",
                "reference",
                "6384 star. Gravel driveway past cedars.",
            ),
        ],
    );
    assert_eq!(focused(&p), ["src-1", "src-3"]);
    assert_eq!(
        p.cards[0].hold_reason.as_deref(),
        Some("matching_records_differ")
    );
    assert!(p.cards[0].evidence.as_ref().unwrap().text.contains("9176"));
    assert!(p.cards[1].allowed_body.contains("Matching records differ"));
    assert!(p.cards[1].allowed_body.contains("#6384*"));
    assert!(p.cards.iter().all(|c| !c.confirmed_visit));
}

#[test]
fn an_explicit_identifier_does_not_select_a_different_code() {
    let p = packet(
        "Entry code 9176?",
        &[
            ("photo", "reference", "Entry code 6384."),
            ("note", "reference", "Corrected entry code 9176."),
            ("audio", "reference", "6384 star, driveway."),
        ],
    );
    assert_eq!(focused(&p), ["src-1"]);
    assert!(!p.cards[1].allowed_body.contains("Matching records differ"));
}

#[test]
fn duplicate_document_bytes_are_not_a_second_linked_original() {
    let p = packet_with_saved(
        "Entry code?",
        &[
            ("photo", "reference", "Entry code 9176."),
            ("photo", "reference", "Entry code 6384."),
            ("photo", "reference", "Entry code 6384."),
        ],
        None,
        Some(&[
            sha256(b"first photo original"),
            sha256(b"repeated photo original"),
            sha256(b"repeated photo original"),
        ]),
    );
    assert_eq!(focused(&p), ["src-0", "src-1"]);
    assert!(p.cards[0].allowed_body.contains("Matching records differ"));
}

#[test]
fn protected_literal_6_packets_keep_their_original_selection_and_hashes() {
    let inputs = [
        ("note", "reference", "Museum opening hours."),
        ("note", "reference", "Train platform."),
        ("photo", "reference", "Juniper vet receipt."),
    ];
    let mut saved = packet("Juniper vet receipt?", &inputs);
    saved.policy_version = "explain-literal@6".into();
    for (i, card) in saved.cards.iter_mut().enumerate() {
        card.focus = i < 2;
    }
    saved.decision_digest =
        sha256(&serde_json::to_vec(&serde_json::to_value(&saved.cards).unwrap()).unwrap());
    let mut value = serde_json::to_value(&saved).unwrap();
    value.as_object_mut().unwrap().remove("packetSha256");
    saved.packet_sha256 = sha256(&serde_json::to_vec(&value).unwrap());
    assert_eq!(
        packet_with_saved("Juniper vet receipt?", &inputs, Some(saved.clone()), None),
        saved
    );
}

#[test]
fn a_personal_question_keeps_personal_evidence_separate_from_references_and_plans() {
    let p = packet(
        "Which beach did I mention?",
        &[
            ("note", "reference", "The guide mentions Driftwood Beach."),
            ("note", "plan", "A future visit to Harbor Beach."),
            ("note", "own_record", "My record mentions Seabright Beach."),
        ],
    );
    assert_eq!(focused(&p), ["src-0", "src-2"]);
    assert!(
        p.cards[2]
            .allowed_body
            .contains("Own record (visit unconfirmed)")
    );
    assert!(
        p.cards[1]
            .allowed_body
            .contains("Plan (completion unconfirmed)")
    );
    assert!(p.cards.iter().all(|c| !c.confirmed_visit));
}

#[test]
fn korean_particle_equivalence_keeps_both_personal_and_reference_originals() {
    let p = packet(
        "해변은?",
        &[
            ("note", "own_record", "해변이 좋았다"),
            ("note", "reference", "해변은 여행 가이드"),
        ],
    );
    assert_eq!(focused(&p), ["src-0", "src-1"]);
    assert!(
        p.cards[0]
            .allowed_body
            .contains("Own record (visit unconfirmed)")
    );
    assert!(
        p.cards[1]
            .allowed_body
            .contains("Reference with no confirmed visit")
    );
}

#[test]
fn equal_ocr_and_asr_text_retains_distinct_photo_and_wav_originals() {
    let body = "Gate code 6384.";
    let originals = [
        sha256(b"synthetic photo original bytes"),
        sha256(b"synthetic WAV original bytes"),
    ];
    assert_ne!(originals[0], originals[1]);
    assert!(
        originals
            .iter()
            .all(|hash| hash != &sha256(body.as_bytes()))
    );
    let p = packet_with_saved(
        "Gate code?",
        &[("photo", "reference", body), ("audio", "own_record", body)],
        None,
        Some(&originals),
    );
    assert_eq!(
        p.cards[0].evidence.as_ref().unwrap().payload_sha256,
        p.cards[1].evidence.as_ref().unwrap().payload_sha256
    );
    assert_eq!(focused(&p), ["src-0", "src-1"]);
}

#[test]
fn a_shared_year_does_not_replace_an_actually_matching_personal_note() {
    for weak_number in ["2026", "2031", "20271127", "1200000"] {
        let receipt = format!("Juniper vet receipt {weak_number}. Total 87.");
        let train = format!("Train tickets for {weak_number} were expensive.");
        let p = packet(
            "Juniper receipt?",
            &[
                ("photo", "reference", &receipt),
                (
                    "note",
                    "own_record",
                    "Juniper receipt: ask vet about dosage.",
                ),
                ("audio", "own_record", &train),
            ],
        );
        assert_eq!(focused(&p), ["src-0", "src-1"], "{weak_number}");
    }
}

#[test]
fn identifiers_beyond_the_display_excerpt_still_select_the_actual_read_body() {
    let body = "Parking notes for the north pier trip. Bring the blue umbrella and snacks. The gate code is 4829.";
    let p = packet("Which note has 4829?", &[("note", "own_record", body)]);
    assert!(!p.cards[0].evidence.as_ref().unwrap().text.contains("4829"));
    assert_eq!(focused(&p), ["src-0"]);
}

#[test]
fn requested_identifiers_split_across_read_originals_keep_both_sources() {
    let p = packet(
        "Compare code 6384 with B12",
        &[
            ("photo", "reference", "Entry code 6384."),
            ("note", "own_record", "Locker B12."),
            ("note", "reference", "Unrelated timetable."),
        ],
    );
    assert_eq!(focused(&p), ["src-0", "src-1"]);
}

#[test]
fn a_missing_requested_identifier_does_not_create_a_matching_original() {
    let p = packet(
        "Compare code 6384 with B12",
        &[
            ("photo", "reference", "Entry code 6384."),
            ("note", "own_record", "Other code 9176."),
        ],
    );
    assert_eq!(focused(&p), ["src-0"]);
    assert!(p.cards.iter().all(|c| !c.allowed_body.contains("B12")));
}
