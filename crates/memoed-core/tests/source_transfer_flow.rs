use memoed_core::process_json;
use serde_json::{Value, json};
fn call(v: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&v).unwrap())).unwrap()
}
fn input(purpose: &str, review: bool) -> Value {
    let source =
        serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json"))
            .unwrap()["source"]
            .clone();
    let reference = json!({"sourceId":source["id"],"version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":3}});
    let intent = json!({"ownerId":"owner-synthetic","purpose":purpose,"selections":[{"sourceId":source["id"],"version":reference["version"],"excerpt":null,"includeOriginal":false}],"collections":[{"id":"collection1","body":"선택한 메모","sources":[reference]}]});
    let preview = call(
        json!({"schemaVersion":1,"operation":"source_transfer_preview","intent":intent,"sources":[source]}),
    );
    assert_eq!(preview["ok"], true, "{preview}");
    json!({"runId":"transfer1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"consentEpoch":1,"intent":intent,"sources":[source],"reviewedSha256":if review {preview["result"]["payloadSha256"].clone()}else{Value::Null}})
}
fn begin(spec: Value) -> Value {
    let r = call(json!({"schemaVersion":1,"operation":"source_transfer_begin","spec":spec}));
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn authority(r: &Value, sync: bool, share: bool, cloud: bool) -> Value {
    json!({"ownerId":"owner-synthetic","scopeDigest":r["state"]["preview"]["payloadSha256"],"consentEpoch":1,"sourceVersions":r["state"]["preview"]["payload"]["sources"],"sync":sync,"share":share,"cloudAi":cloud,"revoked":false,"observedAtMs":20,"serverSequence":0})
}
fn op(r: &Value, name: &str, event: Option<Value>, a: Value, now: u64) -> Value {
    let mut q = json!({"schemaVersion":1,"operation":name,"state":r["state"],"expectedRevision":r["state"]["revision"],"nowMs":now,"clockDomain":"clock1","authority":a});
    if let Some(e) = event {
        q["event"] = e;
    }
    call(q)
}
fn prepare(r: &Value, a: Value) -> Value {
    let r = op(r, "source_transfer_prepare_effect", None, a, 20);
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn copied_original() -> Value {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let copy = json!({"source":r["effect"]["source"],"originalSha256":r["effect"]["originalSha256"],"sha256":r["effect"]["originalSha256"],"bytes":r["effect"]["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":r["effect"]["id"],"copy":copy})),
        a,
        20,
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}

#[test]
fn first_cancel_during_cleanup_vetoes_late_receipts_and_preserves_owed_cancellation() {
    for purpose in ["share", "sync"] {
        for inspect in [false, true] {
            for late_receipt in [false, true] {
                let mut spec = input(purpose, false);
                spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
                let mut r = begin(spec);
                let a = authority(&r, purpose == "sync", purpose == "share", false);
                r = prepare(&r, a.clone());
                let copy = json!({"source":r["effect"]["source"],"originalSha256":r["effect"]["originalSha256"],"sha256":r["effect"]["originalSha256"],"bytes":r["effect"]["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
                r = op(&r, "source_transfer_advance", Some(json!({"type":"original_copy_prepared","effectId":r["effect"]["id"],"copy":copy})), a, 20)["result"].clone();
                let a = authority(&r, purpose == "sync", purpose == "share", false);
                r = op(&r, "source_transfer_advance", Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})), a.clone(), 20)["result"].clone();
                r = prepare(&r, a.clone());
                let dispatch = r["effect"].clone();
                r = op(
                    &r,
                    "source_transfer_advance",
                    Some(
                        json!({"type":"effect_failed","effectId":dispatch["id"],"error":"unknown"}),
                    ),
                    a.clone(),
                    20,
                )["result"]
                    .clone();
                r = op(
                    &r,
                    "source_transfer_advance",
                    Some(json!({"type":"cleanup_requested"})),
                    a.clone(),
                    20,
                )["result"]
                    .clone();
                r = prepare(&r, a.clone());
                if inspect {
                    r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
                    r = prepare(&r, a.clone());
                }
                let cleanup = r["effect"].clone();
                let before = r["state"]["outbox"].clone();
                r = op(
                    &r,
                    "source_transfer_advance",
                    Some(json!({"type":"cancel"})),
                    a.clone(),
                    20,
                )["result"]
                    .clone();
                assert_eq!(r["state"]["publicationVeto"], true, "{r}");
                assert_eq!(r["state"]["pending"], cleanup);
                assert_eq!(
                    &r["state"]["outbox"].as_array().unwrap()[..before.as_array().unwrap().len()],
                    before.as_array().unwrap()
                );
                assert_eq!(
                    r["state"]["outbox"].as_array().unwrap().len(),
                    before.as_array().unwrap().len() + 1
                );
                let queued = r["state"]["outbox"].clone();
                // Repeated cancel neither loses the first request nor replaces cleanup.
                r = op(
                    &r,
                    "source_transfer_advance",
                    Some(json!({"type":"cancel"})),
                    a.clone(),
                    20,
                )["result"]
                    .clone();
                assert_eq!(r["state"]["pending"], cleanup);
                assert_eq!(r["state"]["outbox"], queued);
                if late_receipt {
                    let mut event = json!({"type":if purpose == "share" {"handoff_accepted"} else {"sync_committed"},"effectId":dispatch["id"],"payloadSha256":dispatch["payloadSha256"],"receiptId":"late-receipt"});
                    if purpose == "sync" {
                        event["serverSequence"] = json!(1);
                    }
                    let out = op(&r, "source_transfer_advance", Some(event), a.clone(), 20);
                    assert_eq!(out["ok"], true, "{out}");
                    r = out["result"].clone();
                    assert_eq!(r["view"]["current"], false);
                    assert_eq!(r["view"]["delivered"], false);
                    assert_eq!(r["state"]["pending"], cleanup);
                }
                let event = if inspect {
                    json!({"type":"copy_cleanup_observed","effectId":cleanup["id"],"remainingHandles":[]})
                } else {
                    json!({"type":"copies_cleaned","effectId":cleanup["id"],"removedHandles":cleanup["handles"]})
                };
                let out = op(&r, "source_transfer_advance", Some(event), a.clone(), 20);
                assert_eq!(out["ok"], true, "{out}");
                r = out["result"].clone();
                assert_eq!(r["view"]["cleanupRequired"], false);
                let next = prepare(&r, a.clone());
                if late_receipt {
                    assert!(next["effect"].is_null(), "{next}");
                } else {
                    assert_eq!(next["effect"]["kind"], "cancel_operation", "{next}");
                    let out = op(
                        &next,
                        "source_transfer_advance",
                        Some(
                            json!({"type":"cancellation_finished","effectId":next["effect"]["id"]}),
                        ),
                        a.clone(),
                        20,
                    );
                    assert_eq!(out["ok"], true, "{out}");
                    r = out["result"].clone();
                    assert_eq!(r["view"]["phase"], "unknown");
                    r = op(
                        &r,
                        "source_transfer_advance",
                        Some(json!({"type":"cancel"})),
                        a.clone(),
                        20,
                    )["result"]
                        .clone();
                    assert!(prepare(&r, a)["effect"].is_null());
                }
            }
        }
    }
}

#[test]
fn a_repeated_cancel_preserves_unknown_transfer_and_the_existing_cleanup_command() {
    for purpose in ["sync", "share"] {
        let mut r = begin(input(purpose, true));
        let a = authority(&r, purpose == "sync", purpose == "share", false);
        r = prepare(&r, a.clone());
        r = op(
            &r,
            "source_transfer_advance",
            Some(json!({"type":"cancel"})),
            a.clone(),
            20,
        )["result"]
            .clone();
        r = prepare(&r, a.clone());
        let done = op(
            &r,
            "source_transfer_advance",
            Some(json!({"type":"cancellation_finished","effectId":r["effect"]["id"]})),
            a.clone(),
            20,
        );
        assert_eq!(done["ok"], true, "{done}");
        r = done["result"].clone();
        assert_eq!(r["view"]["phase"], "unknown");
        let before = r["state"]["outbox"].clone();
        let again = op(
            &r,
            "source_transfer_advance",
            Some(json!({"type":"cancel"})),
            a.clone(),
            20,
        );
        assert_eq!(again["ok"], true, "{again}");
        r = again["result"].clone();
        assert_eq!(r["view"]["phase"], "unknown", "{r}");
        assert_eq!(r["state"]["outbox"], before);
        assert!(prepare(&r, a)["effect"].is_null());
    }
    let mut r = copied_original();
    let a = authority(&r, false, true, false);
    r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    r = prepare(&r, a.clone());
    let cleanup = r["effect"].clone();
    let before = r["state"]["outbox"].clone();
    r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    assert_eq!(r["state"]["pending"], cleanup);
    assert_eq!(r["state"]["outbox"], before);
    let done = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copies_cleaned","effectId":cleanup["id"],"removedHandles":cleanup["handles"]}),
        ),
        a,
        20,
    );
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["result"]["view"]["phase"], "cancelled");
    assert_eq!(done["result"]["view"]["cleanupRequired"], false);
}

#[test]
fn repeated_cleanup_preserves_inflight_cleanup_and_inspection_before_querying_the_next_copy() {
    for inspect in [false, true] {
        let mut spec = input("share", false);
        spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
        let mut second = spec["sources"][0].clone();
        second["id"] = json!("second-original");
        let text = call(
            json!({"schemaVersion":1,"operation":"text_content","sourceKind":"note","contentRevision":1,"purpose":"reference","text":"두 번째 합성 원문입니다."}),
        );
        assert_eq!(text["ok"], true);
        second["content"] = text["result"]["content"].clone();
        second["original"]["sha256"] = second["content"]["originalSha256"].clone();
        second["original"]["bytes"] = text["result"]["originalBytes"].clone();
        spec["sources"].as_array_mut().unwrap().push(second.clone());
        let mut selection = spec["intent"]["selections"][0].clone();
        selection["sourceId"] = second["id"].clone();
        spec["intent"]["selections"]
            .as_array_mut()
            .unwrap()
            .push(selection);
        let mut r = begin(spec);
        let a = authority(&r, false, true, false);
        r = prepare(&r, a.clone());
        let first = r["effect"].clone();
        let copy = json!({"source":first["source"],"originalSha256":first["originalSha256"],"sha256":first["originalSha256"],"bytes":first["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"first-owned-copy"});
        let step = |r: &Value, event: Value| {
            let q = op(
                r,
                "source_transfer_advance",
                Some(event),
                authority(r, false, true, false),
                20,
            );
            assert_eq!(q["ok"], true, "{q}");
            q["result"].clone()
        };
        r = step(
            &r,
            json!({"type":"original_copy_prepared","effectId":first["id"],"copy":copy}),
        );
        r = prepare(&r, authority(&r, false, true, false));
        let unknown = r["effect"].clone();
        r = step(
            &r,
            json!({"type":"effect_failed","effectId":unknown["id"],"error":"unknown"}),
        );
        r = step(&r, json!({"type":"cancel"}));
        r = prepare(&r, authority(&r, false, true, false));
        assert_eq!(r["effect"]["kind"], "cleanup_prepared_copies");
        if inspect {
            let q = op(
                &r,
                "source_transfer_restore",
                None,
                authority(&r, false, true, false),
                20,
            );
            assert_eq!(q["ok"], true, "{q}");
            r = prepare(&q["result"], authority(&q["result"], false, true, false));
            assert_eq!(r["effect"]["kind"], "inspect_prepared_copies");
        }
        let cleanup = r["effect"].clone();
        r = step(&r, json!({"type":"cleanup_requested"}));
        assert_eq!(
            r["state"]["pending"]["id"], cleanup["id"],
            "in-flight cleanup identity changed: {r}"
        );
        r = step(
            &r,
            if inspect {
                json!({"type":"copy_cleanup_observed","effectId":cleanup["id"],"remainingHandles":[]})
            } else {
                json!({"type":"copies_cleaned","effectId":cleanup["id"],"removedHandles":cleanup["handles"]})
            },
        );
        assert_eq!(r["view"]["cleanupRequired"], true);
        r = step(&r, json!({"type":"cleanup_requested"}));
        r = prepare(&r, authority(&r, false, true, false));
        assert_eq!(r["effect"]["kind"], "query_original_copy");
        assert_eq!(r["effect"]["targetEffectId"], unknown["id"]);
        r = step(
            &r,
            json!({"type":"original_copy_absent","effectId":r["effect"]["id"]}),
        );
        assert_eq!(r["view"]["cleanupRequired"], false);
        assert_eq!(r["state"]["dispatched"], false);
        assert_eq!(
            r["state"]["outbox"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["effect"]["kind"] == "prepare_original_copy")
                .count(),
            2
        );
    }
}

#[test]
fn cancelled_unknown_copy_stays_cleanup_required_and_recovers_after_receipt_query_failure() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let copy_effect = r["effect"].clone();
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true);
    let r = prepare(&r["result"], a.clone());
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancellation_finished","effectId":r["effect"]["id"]})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true);
    let r = prepare(&r["result"], a.clone());
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unavailable"})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true);
    let r = &r["result"];
    assert_eq!(
        r["view"]["cleanupRequired"], true,
        "unknown owned copy must remain visible: {r}"
    );
    let r = op(r, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(r["ok"], true);
    let r = prepare(&r["result"], a.clone());
    assert_eq!(r["effect"]["kind"], "query_original_copy", "{r}");
    assert_eq!(r["effect"]["targetEffectId"], copy_effect["id"]);
    let copy = json!({"source":copy_effect["source"],"originalSha256":copy_effect["originalSha256"],"sha256":copy_effect["originalSha256"],"bytes":copy_effect["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"orphan-after-cancel"});
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":copy_effect["id"],"copy":copy})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true);
    let r = prepare(&r["result"], a.clone());
    assert_eq!(r["effect"]["kind"], "cleanup_prepared_copies");
    assert!(!r["view"]["current"].as_bool().unwrap());
    let r = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copies_cleaned","effectId":r["effect"]["id"],"removedHandles":["orphan-after-cancel"]}),
        ),
        a,
        20,
    );
    assert_eq!(r["ok"], true);
    assert_eq!(r["result"]["view"]["cleanupRequired"], false);
    assert!(
        !r["result"]["state"]["outbox"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["effect"]["kind"] == "dispatch_transfer")
    );
}

#[test]
fn an_observed_absent_copy_does_not_reopen_uncertainty_or_repeat_the_copy_on_restore() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let r = op(&r, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(r["ok"], true);
    let r = prepare(&r["result"], a.clone());
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_absent","effectId":r["effect"]["id"]})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true);
    assert_eq!(r["result"]["view"]["cleanupRequired"], false);
    let r = op(&r["result"], "source_transfer_restore", None, a, 20);
    assert_eq!(r["ok"], true);
    assert!(r["result"]["state"]["pending"].is_null());
    assert_eq!(r["result"]["view"]["cleanupRequired"], false);
    assert_eq!(
        r["result"]["state"]["outbox"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["effect"]["kind"] == "prepare_original_copy")
            .count(),
        1
    );
}
#[test]
fn every_sync_cloud_ai_share_combination_is_enforced_for_the_selected_purpose() {
    for purpose in ["sync", "share"] {
        for sync in [false, true] {
            for share in [false, true] {
                for cloud in [false, true] {
                    let r = begin(input(purpose, true));
                    let a = authority(&r, sync, share, cloud);
                    let r = prepare(&r, a);
                    let allowed = if purpose == "sync" { sync } else { share };
                    assert_eq!(
                        !r["effect"].is_null(),
                        allowed,
                        "{purpose}/{sync}/{share}/{cloud}: {r}"
                    );
                }
            }
        }
    }
}
#[test]
fn no_external_effect_exists_before_the_actual_payload_digest_is_reviewed() {
    let r = begin(input("share", false));
    assert_eq!(r["view"]["phase"], "awaiting_review");
    assert!(r["state"]["pending"].is_null());
    let a = authority(&r, false, true, false);
    let bad = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":"0".repeat(64)})),
        a.clone(),
        20,
    );
    assert_eq!(bad["ok"], false);
    let accepted = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        a,
        20,
    );
    assert_eq!(accepted["ok"], true, "{accepted}");
    let r = &accepted["result"];
    let r = prepare(r, authority(r, false, true, false));
    assert_eq!(r["effect"]["kind"], "dispatch_transfer", "{r}");
    assert_eq!(
        r["effect"]["payloadJson"],
        r["state"]["preview"]["payloadJson"]
    );
}
#[test]
fn os_handoff_is_not_delivery_and_an_effect_cannot_dispatch_twice() {
    let r = begin(input("share", true));
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let repeated = prepare(&r, a.clone());
    assert!(repeated["effect"].is_null());
    let accepted = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"handoff_accepted","effectId":r["state"]["pending"]["id"],"payloadSha256":r["state"]["preview"]["payloadSha256"],"receiptId":"os-receipt"}),
        ),
        a,
        20,
    );
    assert_eq!(accepted["ok"], true, "{accepted}");
    assert_eq!(accepted["result"]["view"]["phase"], "handed_off");
    assert_eq!(accepted["result"]["view"]["delivered"], false);
}
#[test]
fn revocation_cancellation_deadline_and_ack_loss_do_not_authorize_another_transfer() {
    let r = begin(input("share", true));
    let mut revoked = authority(&r, false, true, false);
    revoked["revoked"] = json!(true);
    let r1 = prepare(&r, revoked);
    assert!(r1["effect"].is_null());
    assert_eq!(r1["view"]["phase"], "invalidated");
    let a = authority(&r, false, true, false);
    let cancelled = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    assert_eq!(cancelled["ok"], true, "{cancelled}");
    assert!(cancelled["result"]["state"]["pending"].is_null());
    let expired = op(&r, "source_transfer_prepare_effect", None, a.clone(), 1000);
    assert_eq!(expired["result"]["view"]["phase"], "expired");
    assert!(expired["result"]["effect"].is_null());
    let sent = prepare(&r, a.clone());
    let restored = op(&sent, "source_transfer_restore", None, a, 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(restored["result"]["view"]["phase"], "unknown");
    assert!(restored["result"]["state"]["pending"].is_null());
    assert_eq!(restored["result"]["view"]["canRetry"], false);
}
#[test]
fn cancelling_a_dispatched_transfer_attempts_cancellation_and_keeps_its_outcome_unknown() {
    let r = begin(input("share", true));
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let cancelled = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a,
        20,
    );
    assert_eq!(cancelled["ok"], true, "{cancelled}");
    let r = &cancelled["result"];
    assert_eq!(r["state"]["pending"]["kind"], "cancel_operation");
    assert_eq!(r["view"]["phase"], "cancelling");
    assert_eq!(r["view"]["canRetry"], false);
}
#[test]
fn a_late_sync_ack_is_a_historical_fact_after_revocation_and_cannot_be_a_current_result() {
    let r = begin(input("sync", true));
    let a = authority(&r, true, false, false);
    let sent = prepare(&r, a);
    let mut revoked = authority(&sent, true, false, false);
    revoked["sourceVersions"][0]["version"]["rowRevision"] = json!(9);
    let ack = op(
        &sent,
        "source_transfer_advance",
        Some(
            json!({"type":"sync_committed","effectId":sent["state"]["pending"]["id"],"payloadSha256":sent["state"]["preview"]["payloadSha256"],"receiptId":"server-receipt","serverSequence":1}),
        ),
        revoked,
        20,
    );
    assert_eq!(ack["ok"], true, "{ack}");
    assert_eq!(ack["result"]["view"]["current"], false);
    assert_eq!(ack["result"]["view"]["delivered"], false);
}
#[test]
fn ack_loss_can_be_reconciled_by_the_exact_late_receipt_without_another_dispatch() {
    let r = begin(input("share", true));
    let a = authority(&r, false, true, false);
    let sent = prepare(&r, a.clone());
    let r = op(&sent, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
    assert_eq!(r["view"]["phase"], "unknown");
    let r = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"handoff_accepted","effectId":sent["state"]["pending"]["id"],"payloadSha256":sent["state"]["preview"]["payloadSha256"],"receiptId":"late-os-receipt"}),
        ),
        a,
        20,
    );
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["view"]["phase"], "handed_off");
    assert!(r["result"]["state"]["pending"].is_null());
}
#[test]
fn an_original_copy_changes_the_final_digest_and_requires_review_of_the_prepared_bytes() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let initial = r["state"]["preview"]["payloadSha256"].clone();
    let a = authority(&r, false, true, false);
    let prepared = prepare(&r, a.clone());
    assert_eq!(prepared["effect"]["kind"], "prepare_original_copy");
    assert_eq!(prepared["effect"]["removeMetadata"], true);
    let receipt = json!({"source":prepared["effect"]["source"],"originalSha256":prepared["effect"]["originalSha256"],"sha256":prepared["effect"]["originalSha256"],"bytes":prepared["effect"]["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"prepared-copy"});
    let finished = op(
        &prepared,
        "source_transfer_advance",
        Some(
            json!({"type":"original_copy_prepared","effectId":prepared["effect"]["id"],"copy":receipt}),
        ),
        a,
        20,
    );
    assert_eq!(finished["ok"], true, "{finished}");
    let r = &finished["result"];
    assert_eq!(r["view"]["phase"], "awaiting_review");
    assert!(r["state"]["pending"].is_null());
    assert_ne!(r["state"]["preview"]["payloadSha256"], initial);
    assert_eq!(r["view"]["reviewed"], false);
    let a = authority(r, false, true, false);
    let old = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":initial})),
        a.clone(),
        20,
    );
    assert_eq!(old["ok"], false);
    let reviewed = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        a,
        20,
    );
    assert_eq!(reviewed["ok"], true, "{reviewed}");
    let r = &reviewed["result"];
    let r = prepare(r, authority(r, false, true, false));
    assert_eq!(r["effect"]["kind"], "dispatch_transfer", "{r}");
    assert_eq!(r["effect"]["attachments"][0]["handle"], "prepared-copy");
    assert!(
        !r["effect"]["payloadJson"]
            .as_str()
            .unwrap()
            .contains("prepared-copy")
    );
}
#[test]
fn an_original_copy_receipt_cannot_change_its_input_hash_or_claim_unspecified_metadata_handling() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let event = json!({"type":"original_copy_prepared","effectId":r["effect"]["id"],"copy":{"source":r["effect"]["source"],"originalSha256":"0".repeat(64),"sha256":"a".repeat(64),"bytes":100,"mime":"text/plain","metadataPolicy":"unverified","handle":"prepared-copy"}});
    assert_eq!(
        op(&r, "source_transfer_advance", Some(event), a, 20)["ok"],
        false
    );
}
#[test]
fn a_crash_after_original_copy_claim_queries_the_local_receipt_instead_of_repeating_the_copy() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let sent = prepare(&r, a.clone());
    let restored = op(&sent, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(restored["ok"], true, "{restored}");
    let r = &restored["result"];
    assert_eq!(r["state"]["pending"]["kind"], "query_original_copy");
    assert_eq!(
        r["state"]["pending"]["targetEffectId"],
        sent["effect"]["id"]
    );
    let r = prepare(r, a.clone());
    assert_eq!(r["effect"]["kind"], "query_original_copy");
    let restored = op(&r, "source_transfer_restore", None, a, 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(
        restored["result"]["state"]["pending"]["kind"],
        "query_original_copy"
    );
    assert_ne!(
        restored["result"]["state"]["pending"]["id"],
        r["effect"]["id"]
    );
}
#[test]
fn plain_text_original_copy_cannot_replace_the_original_with_unrelated_bytes() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let event = json!({"type":"original_copy_prepared","effectId":r["effect"]["id"],"copy":{"source":r["effect"]["source"],"originalSha256":r["effect"]["originalSha256"],"sha256":"a".repeat(64),"bytes":100,"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"unrelated-copy"}});
    assert_eq!(
        op(&r, "source_transfer_advance", Some(event), a, 20)["ok"],
        false
    );
}
#[test]
fn cancelling_before_dispatch_cleans_owned_prepared_copies_and_requires_exact_removed_handles() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let copy = json!({"source":r["effect"]["source"],"originalSha256":r["effect"]["originalSha256"],"sha256":r["effect"]["originalSha256"],"bytes":r["effect"]["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":r["effect"]["id"],"copy":copy})),
        a,
        20,
    )["result"]
        .clone();
    let a = authority(&r, false, true, false);
    let cancelled = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    assert_eq!(cancelled["ok"], true, "{cancelled}");
    let r = &cancelled["result"];
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert_eq!(r["state"]["pending"]["kind"], "cleanup_prepared_copies");
    let r = prepare(r, a.clone());
    assert_eq!(r["effect"]["requireNoActiveReaders"], true);
    let wrong = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"copies_cleaned","effectId":r["effect"]["id"],"removedHandles":[]})),
        a.clone(),
        20,
    );
    assert_eq!(wrong["ok"], false);
    let done = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copies_cleaned","effectId":r["effect"]["id"],"removedHandles":["owned-copy"]}),
        ),
        a,
        20,
    );
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["result"]["view"]["cleanupRequired"], false);
    assert_eq!(done["result"]["view"]["phase"], "cancelled");
}
#[test]
fn a_late_generic_failure_cannot_erase_an_already_recorded_os_handoff() {
    let r = begin(input("share", true));
    let a = authority(&r, false, true, false);
    let sent = prepare(&r, a.clone());
    let accepted=op(&sent,"source_transfer_advance",Some(json!({"type":"handoff_accepted","effectId":sent["effect"]["id"],"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":"os-receipt"})),a.clone(),20)["result"].clone();
    let late = op(
        &accepted,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":sent["effect"]["id"],"error":"unknown"})),
        a,
        20,
    );
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["view"]["phase"], "handed_off");
}
#[test]
fn an_active_reader_defers_cleanup_and_an_io_failure_does_not_erase_the_transfer_phase() {
    let r = copied_original();
    let a = authority(&r, false, true, false);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let r = prepare(&r, a.clone());
    let deferred = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copy_cleanup_deferred","effectId":r["effect"]["id"],"activeHandles":["owned-copy"]}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(deferred["ok"], true, "{deferred}");
    let r = &deferred["result"];
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert_eq!(r["view"]["phase"], "cancelled");
    assert!(r["state"]["pending"].is_null());
    let retry = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a.clone(),
        20,
    );
    assert_eq!(retry["ok"], true, "{retry}");
    let r = prepare(&retry["result"], a.clone());
    let failed = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"})),
        a,
        20,
    );
    assert_eq!(failed["ok"], true, "{failed}");
    assert_eq!(failed["result"]["view"]["phase"], "cancelled");
    assert_eq!(failed["result"]["view"]["cleanupRequired"], true);
    assert_eq!(failed["result"]["view"]["cleanupFailed"], true);
}
#[test]
fn restart_after_a_claimed_cleanup_inspects_owned_files_without_repeating_deletion() {
    let r = copied_original();
    let a = authority(&r, false, true, false);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let r = prepare(&r, a.clone());
    let restored = op(&r, "source_transfer_restore", None, a, 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(
        restored["result"]["state"]["pending"]["kind"],
        "inspect_prepared_copies"
    );
}
#[test]
fn cancelling_an_inflight_local_copy_targets_that_copy_and_never_permits_later_dispatch() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let copying = prepare(&r, a.clone());
    let r = op(
        &copying,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true, "{r}");
    let r = &r["result"];
    assert_eq!(r["state"]["pending"]["kind"], "cancel_operation");
    assert_eq!(
        r["state"]["pending"]["targetEffectId"],
        copying["effect"]["id"]
    );
    let r = prepare(r, a.clone());
    let done = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancellation_finished","effectId":r["effect"]["id"]})),
        a,
        20,
    );
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(
        done["result"]["state"]["pending"]["kind"],
        "query_original_copy"
    );
}
#[test]
fn receipt_recovery_cannot_add_a_twenty_fifth_command_when_the_final_copy_is_reviewed() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let sent = prepare(&r, a.clone());
    let mut r = sent.clone();
    for _ in 0..23 {
        r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
        r = prepare(&r, a.clone());
    }
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
    let copy = json!({"source":sent["effect"]["source"],"originalSha256":sent["effect"]["originalSha256"],"sha256":sent["effect"]["originalSha256"],"bytes":sent["effect"]["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
    let finished = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":sent["effect"]["id"],"copy":copy})),
        a,
        20,
    );
    assert_eq!(finished["ok"], true, "{finished}");
    let r = &finished["result"];
    let reviewed = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        authority(r, false, true, false),
        20,
    );
    assert_eq!(reviewed["ok"], true, "{reviewed}");
    assert!(
        reviewed["result"]["state"]["outbox"]
            .as_array()
            .unwrap()
            .len()
            <= 24
    );
    assert!(reviewed["result"]["state"]["pending"].is_null());
}

#[test]
fn a_late_cancel_failure_cannot_erase_a_known_sync_or_handoff_receipt() {
    for purpose in ["sync", "share"] {
        let r = begin(input(purpose, true));
        let a = authority(&r, purpose == "sync", purpose == "share", false);
        let sent = prepare(&r, a.clone());
        let target = sent["effect"]["id"].clone();
        let r = op(
            &sent,
            "source_transfer_advance",
            Some(json!({"type":"cancel"})),
            a.clone(),
            20,
        );
        assert_eq!(r["ok"], true, "{r}");
        let cancelling = prepare(&r["result"], a.clone());
        let cancel_id = cancelling["effect"]["id"].clone();
        let mut event = json!({"type":if purpose=="sync" {"sync_committed"} else {"handoff_accepted"},"effectId":target,"payloadSha256":sent["state"]["preview"]["payloadSha256"],"receiptId":"final-receipt"});
        if purpose == "sync" {
            event["serverSequence"] = json!(1);
        }
        let r = op(
            &cancelling,
            "source_transfer_advance",
            Some(event),
            a.clone(),
            20,
        );
        assert_eq!(r["ok"], true, "{r}");
        let r = op(
            &r["result"],
            "source_transfer_advance",
            Some(json!({"type":"effect_failed","effectId":cancel_id,"error":"unknown"})),
            a,
            20,
        );
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(
            r["result"]["view"]["phase"],
            if purpose == "sync" {
                "synced"
            } else {
                "handed_off"
            },
            "{r}"
        );
        assert_eq!(r["result"]["state"]["receiptId"], "final-receipt");
        assert!(r["result"]["state"]["pending"].is_null());
    }
}
#[test]
fn purpose_consent_off_with_the_same_epoch_withholds_late_and_restored_receipts() {
    for purpose in ["sync", "share"] {
        for after_ack in [false, true] {
            let r = begin(input(purpose, true));
            let a = authority(&r, purpose == "sync", purpose == "share", false);
            let mut r = prepare(&r, a);
            let mut event = json!({"type":if purpose=="sync"{"sync_committed"}else{"handoff_accepted"},"effectId":r["effect"]["id"],"payloadSha256":r["effect"]["payloadSha256"],"receiptId":"historical-receipt"});
            if purpose == "sync" {
                event["serverSequence"] = json!(1);
            }
            if after_ack {
                r = op(
                    &r,
                    "source_transfer_advance",
                    Some(event.clone()),
                    authority(&r, purpose == "sync", purpose == "share", false),
                    20,
                )["result"]
                    .clone();
            }
            let mut off = authority(&r, false, false, true);
            off["serverSequence"] = r["state"]["lastServerSequence"].clone();
            let out = op(
                &r,
                if after_ack {
                    "source_transfer_restore"
                } else {
                    "source_transfer_advance"
                },
                if after_ack { None } else { Some(event) },
                off,
                20,
            );
            assert_eq!(out["ok"], true, "{out}");
            assert_eq!(
                out["result"]["view"]["current"], false,
                "{purpose}/after={after_ack}: {out}"
            );
            assert_eq!(out["result"]["state"]["receiptId"], "historical-receipt");
            assert_eq!(out["result"]["view"]["delivered"], false);
        }
    }
}
fn cancelling_copy() -> (Value, Value, Value, Value) {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let r = prepare(&r, a.clone());
    let copy = r["effect"].clone();
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let r = prepare(&r, a.clone());
    let cancel = r["effect"].clone();
    (r, a, copy, cancel)
}
#[test]
fn cancellation_finished_does_not_query_a_copy_already_observed_and_cleaned() {
    let (mut r, a, copy, cancel) = cancelling_copy();
    let metadata = json!({"source":copy["source"],"originalSha256":copy["originalSha256"],"sha256":copy["originalSha256"],"bytes":copy["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"late-owned-copy"});
    let out = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":copy["id"],"copy":metadata})),
        a.clone(),
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    r = prepare(&out["result"], a.clone());
    r=op(&r,"source_transfer_advance",Some(json!({"type":"copies_cleaned","effectId":r["effect"]["id"],"removedHandles":["late-owned-copy"]})),a.clone(),20)["result"].clone();
    let out = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancellation_finished","effectId":cancel["id"]})),
        a,
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(out["result"]["view"]["phase"], "cancelled");
    assert!(out["result"]["state"]["pending"].is_null(), "{out}");
    assert_eq!(out["result"]["view"]["cleanupRequired"], false);
}
#[test]
fn cancelled_copy_failure_preserves_cancellation_and_absent_receipt_settles_it() {
    let (r, a, copy, cancel) = cancelling_copy();
    let out = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":copy["id"],"error":"unknown"})),
        a.clone(),
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    let r = out["result"].clone();
    assert_eq!(r["state"]["pending"]["id"], cancel["id"]);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancellation_finished","effectId":cancel["id"]})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let r = prepare(&r, a.clone());
    let out = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_absent","effectId":r["effect"]["id"]})),
        a,
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(out["result"]["view"]["phase"], "cancelled");
    assert!(out["result"]["state"]["pending"].is_null());
}
#[test]
fn a_lost_cancel_outcome_exposes_explicit_reconciliation_instead_of_permanent_cancelling() {
    let (r, a, _, _) = cancelling_copy();
    let out = op(&r, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(out["result"]["view"]["phase"], "unknown", "{out}");
    let out = op(
        &out["result"],
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a,
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(
        out["result"]["state"]["pending"]["kind"],
        "query_original_copy"
    );
}
fn two_originals() -> Value {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let mut second = spec["sources"][0].clone();
    second["id"] = json!("second-original");
    spec["sources"].as_array_mut().unwrap().push(second);
    let mut selection = spec["intent"]["selections"][0].clone();
    selection["sourceId"] = json!("second-original");
    spec["intent"]["selections"]
        .as_array_mut()
        .unwrap()
        .push(selection);
    begin(spec)
}
fn copied(effect: &Value, handle: &str) -> Value {
    json!({"type":"original_copy_prepared","effectId":effect["id"],"copy":{"source":effect["source"],"originalSha256":effect["originalSha256"],"sha256":effect["originalSha256"],"bytes":effect["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":handle}})
}
#[test]
fn late_copy_does_not_invalidate_an_older_inspection_or_complete_its_cleanup() {
    let mut r = two_originals();
    let mut a = authority(&r, false, true, false);
    r = prepare(&r, a.clone());
    let first = r["effect"].clone();
    r = op(
        &r,
        "source_transfer_advance",
        Some(copied(&first, "first-copy")),
        a.clone(),
        20,
    )["result"]
        .clone();
    a = authority(&r, false, true, false);
    r = prepare(&r, a.clone());
    let second = r["effect"].clone();
    r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":second["id"],"error":"unknown"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    r = prepare(&r, a.clone());
    r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
    r = prepare(&r, a.clone());
    let inspect = r["effect"].clone();
    assert_eq!(inspect["kind"], "inspect_prepared_copies");
    r = op(
        &r,
        "source_transfer_advance",
        Some(copied(&second, "second-copy")),
        a.clone(),
        20,
    )["result"]
        .clone();
    a = authority(&r, false, true, false);
    let out = op(&r, "source_transfer_prepare_effect", None, a.clone(), 20);
    assert_eq!(out["ok"], true, "{out}");
    r = out["result"].clone();
    let out = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copy_cleanup_observed","effectId":inspect["id"],"remainingHandles":[]}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    r = out["result"].clone();
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert_eq!(r["state"]["cleanupComplete"], false);
    r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a.clone(),
        20,
    )["result"]
        .clone();
    r = prepare(&r, a);
    assert_eq!(r["effect"]["kind"], "cleanup_prepared_copies");
    assert!(
        r["effect"]["handles"]
            .as_array()
            .unwrap()
            .contains(&json!("second-copy"))
    );
}
#[test]
fn cancelling_a_copy_at_the_command_limit_never_emits_a_twenty_fifth_command() {
    let mut r = two_originals();
    let mut a = authority(&r, false, true, false);
    r = prepare(&r, a.clone());
    let first = r["effect"].clone();
    while r["state"]["outbox"].as_array().unwrap().len() < 23 {
        r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
        r = prepare(&r, a.clone());
    }
    r = op(
        &r,
        "source_transfer_advance",
        Some(copied(&first, "first-copy")),
        a.clone(),
        20,
    )["result"]
        .clone();
    a = authority(&r, false, true, false);
    r = prepare(&r, a.clone());
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
    let out = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    r = out["result"].clone();
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24, "{r}");
    assert_eq!(r["view"]["current"], false);
    assert_eq!(r["view"]["cleanupRequired"], true);
    let out = op(&r, "source_transfer_prepare_effect", None, a, 20);
    assert_eq!(out["ok"], true, "{out}");
    assert!(out["result"]["effect"].is_null());
}
#[test]
fn late_copy_query_results_do_not_replace_the_next_copy_after_a_known_receipt() {
    for found in [false, true] {
        let mut r = two_originals();
        let mut a = authority(&r, false, true, false);
        r = prepare(&r, a.clone());
        let first = r["effect"].clone();
        r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
        r = prepare(&r, a.clone());
        let query = r["effect"]["id"].clone();
        r = op(
            &r,
            "source_transfer_advance",
            Some(copied(&first, "first-copy")),
            a,
            20,
        )["result"]
            .clone();
        a = authority(&r, false, true, false);
        let next = r["state"]["pending"].clone();
        let event = if found {
            copied(&first, "first-copy")
        } else {
            json!({"type":"original_copy_absent","effectId":query})
        };
        let out = op(&r, "source_transfer_advance", Some(event), a, 20);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["result"]["state"]["pending"], next);
        assert_eq!(
            out["result"]["state"]["preparedCopies"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}
#[test]
fn an_old_copy_failure_cannot_replace_the_reviewed_dispatch_with_a_receipt_query() {
    let copied = copied_original();
    let a = authority(&copied, false, true, false);
    let copy_id = copied["state"]["outbox"][0]["effect"]["id"].clone();
    let reviewed = op(
        &copied,
        "source_transfer_advance",
        Some(
            json!({"type":"reviewed","payloadSha256":copied["state"]["preview"]["payloadSha256"]}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(reviewed["ok"], true, "{reviewed}");
    let r = &reviewed["result"];
    assert_eq!(r["state"]["pending"]["kind"], "dispatch_transfer");
    let failed = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":copy_id,"error":"unknown"})),
        a,
        20,
    );
    assert_eq!(failed["ok"], true, "{failed}");
    assert_eq!(
        failed["result"]["state"]["pending"], r["state"]["pending"],
        "obsolete failure must not replace the dispatch: {failed}"
    );
}

fn sync_receiver_request() -> Value {
    let transfer = begin(input("sync", true));
    let payload = &transfer["state"]["preview"];
    let scope = json!({
        "ownerId": "owner-synthetic",
        "workspaceId": "workspace1",
        "scopeId": "collection-scope1",
        "senderDeviceId": "device1",
        "recipientDeviceId": "device2"
    });
    json!({
        "schemaVersion": 1,
        "operation": "source_sync_receive",
        "input": {
            "scope": scope,
            "nowMs": 25,
            "connectedAtMs": 20,
            "authority": {
                "scope": scope,
                "sequence": 4,
                "observedAtMs": 22,
                "consentEpoch": 7,
                "payloadSha256": payload["payloadSha256"],
                "sync": true,
                "commit": {"receiptId": "server-receipt", "sequence": 3},
                "sources": [{
                    "source": payload["payload"]["sources"][0],
                    "status": "active",
                    "excerptAllowed": true,
                    "original": "unselected"
                }]
            },
            "publication": {
                "receiptId": "server-receipt",
                "sequence": 3,
                "consentEpoch": 7,
                "payloadJson": payload["payloadJson"]
            },
            "watermark": null,
            "applied": null
        }
    })
}

#[test]
fn sync_receiver_waits_for_protected_store_and_marks_an_unselected_original() {
    let mut request = sync_receiver_request();
    let pending = call(request.clone());
    assert_eq!(pending["ok"], true, "{pending}");
    let result = &pending["result"];
    assert_eq!(result["state"], "apply_required", "{result}");
    assert!(result["plan"]["collections"].is_array(), "{result}");
    assert_eq!(result["plan"]["collections"][0]["id"], "collection1");
    assert_eq!(
        result["plan"]["originals"][0]["availability"],
        "origin_missing"
    );
    assert_eq!(
        result["plan"]["originals"][0]["sourceId"],
        "source-synthetic"
    );

    request["input"]["watermark"] = result["plan"]["authorityWatermark"].clone();
    request["input"]["applied"] = result["plan"]["receipt"].clone();
    let applied = call(request);
    assert_eq!(applied["ok"], true, "{applied}");
    assert_eq!(applied["result"]["state"], "current", "{applied}");
    assert!(applied["result"]["plan"].is_null(), "{applied}");
}

#[test]
fn sync_receiver_closes_when_authority_is_absent_stale_or_for_a_different_recipient() {
    let mut offline = sync_receiver_request();
    offline["input"]["authority"] = Value::Null;
    let offline = call(offline);
    assert_eq!(offline["ok"], true, "{offline}");
    assert_eq!(offline["result"]["state"], "offline", "{offline}");
    assert!(offline["result"]["plan"].is_null(), "{offline}");

    let mut stale = sync_receiver_request();
    stale["input"]["connectedAtMs"] = json!(23);
    let stale = call(stale);
    assert_eq!(stale["ok"], true, "{stale}");
    assert_eq!(stale["result"]["state"], "refreshing_authority", "{stale}");
    assert!(stale["result"]["plan"].is_null(), "{stale}");

    let mut foreign = sync_receiver_request();
    foreign["input"]["authority"]["scope"]["recipientDeviceId"] = json!("device3");
    let foreign = call(foreign);
    assert_eq!(foreign["ok"], false, "{foreign}");
    assert_eq!(foreign["error"]["code"], "invalid_field", "{foreign}");
}

#[test]
fn sync_receiver_consumes_only_the_authority_bound_server_commit() {
    let mut no_server_commit = sync_receiver_request();
    no_server_commit["input"]["authority"]["commit"] = Value::Null;
    let response = call(no_server_commit);
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(
        response["result"]["state"], "awaiting_publication",
        "{response}"
    );
    assert!(response["result"]["plan"].is_null());
    assert_eq!(response["result"]["observedWatermark"]["sequence"], 4);

    let mut mismatched = sync_receiver_request();
    mismatched["input"]["publication"]["receiptId"] = json!("other-receipt");
    let response = call(mismatched);
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(
        response["result"]["state"], "publication_rejected",
        "{response}"
    );
    assert_eq!(
        response["result"]["rejectionCode"], "stale_revision",
        "{response}"
    );
    assert_eq!(response["result"]["observedWatermark"]["sequence"], 4);
    assert!(response["result"]["plan"].is_null());
}

#[test]
fn sync_receiver_reconciles_deletion_before_a_delayed_publication_or_backup() {
    let mut request = sync_receiver_request();
    let first = call(request.clone());
    assert_eq!(first["ok"], true, "{first}");
    let initial = &first["result"]["plan"];
    request["input"]["watermark"] = initial["authorityWatermark"].clone();
    request["input"]["applied"] = initial["receipt"].clone();
    let mut old = request.clone();
    request["input"]["authority"]["sequence"] = json!(5);
    request["input"]["authority"]["sources"][0]["source"]["version"]["rowRevision"] = json!(2);
    request["input"]["authority"]["sources"][0]["source"]["version"]["sourceEpoch"] = json!(4);
    request["input"]["authority"]["sources"][0]["status"] = json!("deleted");
    let purge = call(request.clone());
    assert_eq!(purge["ok"], true, "{purge}");
    assert_eq!(purge["result"]["state"], "apply_required", "{purge}");
    let plan = &purge["result"]["plan"];
    for field in ["collections", "excerpts", "originals"] {
        assert_eq!(plan[field], json!([]), "{purge}");
    }
    request["input"]["watermark"] = plan["authorityWatermark"].clone();
    request["input"]["applied"] = plan["receipt"].clone();
    let response = call(request.clone());
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["state"], "unavailable", "{response}");

    old["input"]["watermark"] = plan["authorityWatermark"].clone();
    old["input"]["applied"] = plan["receipt"].clone();
    let response = call(old);
    assert_eq!(response["error"]["code"], "stale_revision", "{response}");

    request["input"]["authority"]["sources"][0]["status"] = json!("active");
    let response = call(request);
    assert_eq!(response["error"]["code"], "stale_revision", "{response}");
}

#[test]
fn sync_sender_replays_only_its_exact_commit_even_after_unrelated_authority_progress() {
    let started = begin(input("sync", true));
    let mut snapshot = authority(&started, true, false, false);
    snapshot["serverSequence"] = json!(4);
    let sent = prepare(&started, snapshot.clone());
    let receipt = json!({
        "type": "sync_committed",
        "effectId": sent["effect"]["id"],
        "payloadSha256": sent["effect"]["payloadSha256"],
        "receiptId": "committed-once",
        "serverSequence": 5
    });
    snapshot["serverSequence"] = json!(6);
    let observe = |state: &Value, event: Value| {
        op(
            state,
            "source_transfer_advance",
            Some(event),
            snapshot.clone(),
            20,
        )
    };
    let committed = observe(&sent, receipt.clone());
    assert_eq!(committed["ok"], true, "{committed}");
    let committed = &committed["result"];
    assert_eq!(committed["state"]["lastServerSequence"], 6);
    assert_eq!(committed["state"]["syncCommitSequence"], 5);
    assert_eq!(committed["view"]["current"], true);
    assert_eq!(committed["view"]["delivered"], false);

    let replayed = observe(committed, receipt.clone());
    assert_eq!(replayed["ok"], true, "{replayed}");
    assert_eq!(replayed["result"]["state"]["lastServerSequence"], 6);
    for (key, substitute) in [
        ("receiptId", json!("other-receipt")),
        ("serverSequence", json!(7)),
    ] {
        let mut wrong = receipt.clone();
        wrong[key] = substitute;
        let rejected = observe(committed, wrong);
        assert_eq!(rejected["error"]["code"], "original_mismatch", "{rejected}");
    }
}

#[test]
fn sync_sender_preserves_a_commit_from_a_legacy_journal() {
    let started = begin(input("sync", true));
    let snapshot = authority(&started, true, false, false);
    let sent = prepare(&started, snapshot.clone());
    let receipt = json!({
        "type": "sync_committed",
        "effectId": sent["effect"]["id"],
        "payloadSha256": sent["effect"]["payloadSha256"],
        "receiptId": "legacy-commit",
        "serverSequence": 3
    });
    let recorded = op(
        &sent,
        "source_transfer_advance",
        Some(receipt.clone()),
        snapshot.clone(),
        20,
    );
    assert_eq!(recorded["ok"], true, "{recorded}");
    let mut legacy = recorded["result"].clone();
    let legacy_state = legacy["state"].as_object_mut().unwrap();
    legacy_state.remove("syncCommitSequence");
    legacy_state.remove("syncDispatchSequence");
    let mut fresh = snapshot;
    fresh["serverSequence"] = json!(3);
    let replayed = op(
        &legacy,
        "source_transfer_advance",
        Some(receipt.clone()),
        fresh.clone(),
        20,
    );
    assert_eq!(replayed["ok"], true, "{replayed}");
    let mut wrong = receipt;
    wrong["serverSequence"] = json!(4);
    let rejected = op(&legacy, "source_transfer_advance", Some(wrong), fresh, 20);
    assert_eq!(rejected["error"]["code"], "original_mismatch", "{rejected}");
}

fn sync_request_with_excerpt_and_original() -> Value {
    let mut spec = input("sync", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    spec["intent"]["selections"][0]["excerpt"] =
        json!({"range": {"startByte": 0, "endByte": 6}, "redactions": []});
    let started = begin(spec);
    let snapshot = authority(&started, true, false, false);
    let preparing = prepare(&started, snapshot.clone());
    let effect = &preparing["effect"];
    let copy = json!({
        "source": effect["source"],
        "originalSha256": effect["originalSha256"],
        "sha256": effect["originalSha256"],
        "bytes": effect["originalBytes"],
        "mime": "text/plain",
        "metadataPolicy": "memoed-export@1",
        "handle": "owned-copy"
    });
    let prepared = op(
        &preparing,
        "source_transfer_advance",
        Some(json!({"type": "original_copy_prepared", "effectId": effect["id"], "copy": copy})),
        snapshot,
        20,
    );
    assert_eq!(prepared["ok"], true, "{prepared}");
    let preview = &prepared["result"]["state"]["preview"];
    let mut request = sync_receiver_request();
    request["input"]["authority"]["payloadSha256"] = preview["payloadSha256"].clone();
    request["input"]["authority"]["sources"][0]["original"] = json!("uploaded");
    request["input"]["publication"]["payloadJson"] = preview["payloadJson"].clone();
    request
}

fn apply_sync_plan(request: &mut Value, plan: &Value) {
    request["input"]["watermark"] = plan["authorityWatermark"].clone();
    request["input"]["applied"] = plan["receipt"].clone();
}

#[test]
fn sync_original_upload_activation_and_purge_leave_the_selected_excerpt_separate() {
    let mut request = sync_request_with_excerpt_and_original();
    let uploaded = call(request.clone());
    assert_eq!(uploaded["ok"], true, "{uploaded}");
    let plan = &uploaded["result"]["plan"];
    assert_eq!(plan["excerpts"][0]["body"], "합성");
    assert_eq!(plan["originals"][0]["availability"], "pending");
    assert!(plan["originals"][0]["prepared"].is_null());
    apply_sync_plan(&mut request, plan);

    request["input"]["authority"]["sequence"] = json!(5);
    request["input"]["authority"]["sources"][0]["original"] = json!("active");
    let active = call(request.clone());
    let plan = &active["result"]["plan"];
    assert_eq!(active["result"]["state"], "apply_required", "{active}");
    assert_eq!(plan["originals"][0]["availability"], "local");
    assert_eq!(plan["originals"][0]["prepared"]["bytes"], 27);
    apply_sync_plan(&mut request, plan);

    request["input"]["authority"]["sequence"] = json!(6);
    request["input"]["authority"]["sources"][0]["original"] = json!("purging");
    let purging = call(request.clone());
    let plan = &purging["result"]["plan"];
    assert_eq!(purging["result"]["state"], "apply_required", "{purging}");
    assert_eq!(plan["excerpts"][0]["body"], "합성");
    assert_eq!(plan["originals"][0]["availability"], "origin_missing");
    assert!(plan["originals"][0]["prepared"].is_null());
    apply_sync_plan(&mut request, plan);

    request["input"]["authority"]["sequence"] = json!(7);
    request["input"]["authority"]["sources"][0]["original"] = json!("removed");
    request["input"]["authority"]["sources"][0]["excerptAllowed"] = json!(false);
    let revoked = call(request);
    assert_eq!(revoked["result"]["state"], "apply_required", "{revoked}");
    let plan = &revoked["result"]["plan"];
    for field in ["collections", "excerpts", "originals"] {
        assert_eq!(plan[field], json!([]), "{revoked}");
    }
}

#[test]
fn sync_reconnect_matrix_applies_each_purpose_change_and_position() {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../packages/sync/tests/reconnect-cases.json"
    ))
    .unwrap();
    let collection = sync_request_with_excerpt_and_original();
    let mut exercised = 0;
    for purpose in cases["purposeCombinations"].as_array().unwrap() {
        let sync = purpose["sync"].as_bool().unwrap();
        let cloud = purpose["cloudAi"].as_bool().unwrap();
        let share = purpose["share"].as_bool().unwrap();
        for change in cases["changes"].as_array().unwrap() {
            for position in cases["positions"].as_array().unwrap() {
                let change = change.as_str().unwrap();
                let position = position.as_str().unwrap();
                let case = format!("{purpose} {change} {position}");
                if position == "sender" {
                    let started = begin(input("sync", true));
                    let current = authority(&started, sync, share, cloud);
                    let before = prepare(&started, current);
                    assert_eq!(!before["effect"].is_null(), sync, "{case}");
                    let mut changed = authority(&started, sync, share, cloud);
                    match change {
                        "correction" => {
                            changed["sourceVersions"][0]["version"]["rowRevision"] = json!(2)
                        }
                        "deletion" => {
                            changed["sourceVersions"][0]["version"]["sourceEpoch"] = json!(4)
                        }
                        "revocation" => changed["revoked"] = json!(true),
                        _ => panic!("{case}"),
                    }
                    let after = prepare(&started, changed);
                    assert!(after["effect"].is_null(), "{case}");
                } else {
                    let mut request = collection.clone();
                    request["input"]["authority"]["sync"] = json!(sync);
                    if position != "partial_upload" {
                        request["input"]["authority"]["sources"][0]["original"] = json!("active");
                    }
                    let initial = call(request.clone());
                    assert_eq!(initial["ok"], true, "{case}: {initial}");
                    let plan = &initial["result"]["plan"];
                    if sync {
                        let availability = if position == "partial_upload" {
                            "pending"
                        } else {
                            "local"
                        };
                        assert_eq!(plan["originals"][0]["availability"], availability, "{case}");
                    } else {
                        assert_eq!(plan["collections"], json!([]), "{case}");
                    }
                    apply_sync_plan(&mut request, plan);
                    if position == "offline" {
                        let mut offline = request.clone();
                        offline["input"]["authority"] = Value::Null;
                        let response = call(offline);
                        assert_eq!(response["result"]["state"], "offline", "{case}");
                        assert!(response["result"]["plan"].is_null(), "{case}");
                    }
                    request["input"]["authority"]["sequence"] = json!(5);
                    match change {
                        "correction" => {
                            request["input"]["authority"]["sources"][0]["source"]["version"]["rowRevision"] =
                                json!(2);
                            request["input"]["authority"]["sources"][0]["source"]["version"]["contentRevision"] =
                                json!(2);
                        }
                        "deletion" => {
                            request["input"]["authority"]["sources"][0]["status"] =
                                json!("deleted");
                            request["input"]["authority"]["sources"][0]["source"]["version"]["sourceEpoch"] =
                                json!(4);
                        }
                        "revocation" => request["input"]["authority"]["sync"] = json!(false),
                        _ => panic!("{case}"),
                    }
                    let reconciled = call(request);
                    assert_eq!(
                        reconciled["result"]["state"], "apply_required",
                        "{case}: {reconciled}"
                    );
                    for field in ["collections", "excerpts", "originals"] {
                        assert_eq!(reconciled["result"]["plan"][field], json!([]), "{case}");
                    }
                }
                exercised += 1;
            }
        }
    }
    assert_eq!(exercised, cases["expectedCases"].as_u64().unwrap());
}

#[test]
fn sync_receiver_can_purge_a_retired_scope_without_retrieving_old_content() {
    let mut request = sync_receiver_request();
    let first = call(request.clone());
    assert_eq!(first["ok"], true, "{first}");
    apply_sync_plan(&mut request, &first["result"]["plan"]);
    request["input"]["publication"] = Value::Null;
    request["input"]["authority"]["sequence"] = json!(5);
    request["input"]["authority"]["sources"][0]["status"] = json!("access_revoked");
    let result = call(request);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["result"]["state"], "apply_required", "{result}");
    assert_eq!(result["result"]["plan"]["collections"], json!([]));
}

#[test]
fn sync_receiver_fences_old_reads_even_when_a_new_snapshot_has_a_stale_publication() {
    let mut previous = sync_receiver_request();
    let prepared = call(previous.clone());
    assert_eq!(prepared["ok"], true, "{prepared}");
    apply_sync_plan(&mut previous, &prepared["result"]["plan"]);
    let mut changed = previous.clone();
    changed["input"]["authority"]["sequence"] = json!(5);
    changed["input"]["authority"]["consentEpoch"] = json!(8);
    changed["input"]["authority"]["sources"][0]["source"]["version"]["rowRevision"] = json!(2);
    let rejected = call(changed);
    assert_eq!(rejected["ok"], true, "{rejected}");
    assert_eq!(
        rejected["result"]["state"], "publication_rejected",
        "{rejected}"
    );
    let barrier = &rejected["result"]["observedWatermark"];
    assert_eq!(barrier["sequence"], 5, "{rejected}");
    previous["input"]["watermark"] = barrier.clone();
    let replay = call(previous);
    assert_eq!(replay["error"]["code"], "stale_revision", "{replay}");
}

// M3-03: an OS handoff receipt is a single historical fact.
#[test]
fn a_recorded_os_handoff_rejects_a_different_receipt_and_accepts_only_its_exact_replay() {
    for restored in [false, true] {
        let r = begin(input("share", true));
        let a = authority(&r, false, true, false);
        let sent = prepare(&r, a.clone());
        let receipt = json!({"type":"handoff_accepted","effectId":sent["effect"]["id"],"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":"receipt-a"});
        let accepted = op(
            &sent,
            "source_transfer_advance",
            Some(receipt.clone()),
            a.clone(),
            20,
        );
        assert_eq!(accepted["ok"], true, "{accepted}");
        let mut state = accepted["result"].clone();
        if restored {
            let out = op(&state, "source_transfer_restore", None, a.clone(), 20);
            assert_eq!(out["ok"], true, "{out}");
            state = out["result"].clone();
            assert_eq!(state["view"]["phase"], "handed_off", "{state}");
        }
        let mut other = receipt.clone();
        other["receiptId"] = json!("receipt-b");
        let rejected = op(
            &state,
            "source_transfer_advance",
            Some(other),
            a.clone(),
            20,
        );
        assert_eq!(rejected["ok"], false, "{rejected}");
        assert_eq!(rejected["error"]["code"], "original_mismatch", "{rejected}");
        let replayed = op(&state, "source_transfer_advance", Some(receipt), a, 20);
        assert_eq!(replayed["ok"], true, "{replayed}");
        assert_eq!(replayed["result"]["state"]["receiptId"], "receipt-a");
        assert_eq!(replayed["result"]["view"]["phase"], "handed_off");
        assert_eq!(replayed["result"]["view"]["delivered"], false);
    }
}

fn reviewed_share_dispatch_with_copy() -> (Value, Value) {
    let r = copied_original();
    let a = authority(&r, false, true, false);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        a.clone(),
        20,
    );
    assert_eq!(r["ok"], true, "{r}");
    let sent = prepare(&r["result"], a.clone());
    assert_eq!(sent["effect"]["kind"], "dispatch_transfer", "{sent}");
    (sent, a)
}

#[test]
fn a_share_sheet_declined_before_any_target_is_cancelled_and_cleans_owned_copies() {
    let (sent, a) = reviewed_share_dispatch_with_copy();
    let dispatch = sent["effect"].clone();
    let declined = op(
        &sent,
        "source_transfer_advance",
        Some(json!({"type":"handoff_declined","effectId":dispatch["id"]})),
        a.clone(),
        20,
    );
    assert_eq!(declined["ok"], true, "{declined}");
    let r = declined["result"].clone();
    assert_eq!(r["view"]["phase"], "cancelled", "{r}");
    assert_eq!(r["view"]["reason"], "handoff_declined_before_target");
    assert_eq!(r["view"]["current"], false);
    assert_eq!(r["view"]["delivered"], false);
    assert_eq!(r["view"]["canRetry"], false);
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert_eq!(r["state"]["pending"]["kind"], "cleanup_prepared_copies");
    assert!(r["state"]["receiptId"].is_null());

    // The host declared that no target received the payload.
    let late = op(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"handoff_accepted","effectId":dispatch["id"],"payloadSha256":dispatch["payloadSha256"],"receiptId":"late"}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(late["error"]["code"], "original_mismatch", "{late}");
    // An exact decline replay is idempotent and changes nothing.
    let again = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"handoff_declined","effectId":dispatch["id"]})),
        a.clone(),
        20,
    );
    assert_eq!(again["ok"], true, "{again}");
    assert_eq!(again["result"]["state"]["outbox"], r["state"]["outbox"]);
    assert_eq!(again["result"]["state"]["pending"], r["state"]["pending"]);
    assert_eq!(again["result"]["view"], r["view"]);

    // Restart after the cleanup claim inspects instead of reopening the outcome.
    let claimed = prepare(&r, a.clone());
    assert_eq!(
        claimed["effect"]["kind"], "cleanup_prepared_copies",
        "{claimed}"
    );
    let restored = op(&claimed, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(restored["result"]["view"]["phase"], "cancelled");
    assert_eq!(
        restored["result"]["view"]["reason"],
        "handoff_declined_before_target"
    );
    let cleaning = prepare(&restored["result"], a.clone());
    let cleanup = cleaning["effect"].clone();
    assert_eq!(cleanup["kind"], "inspect_prepared_copies", "{cleaning}");
    let observed = op(
        &cleaning,
        "source_transfer_advance",
        Some(
            json!({"type":"copy_cleanup_observed","effectId":cleanup["id"],"remainingHandles":[]}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(observed["ok"], true, "{observed}");
    assert_eq!(observed["result"]["view"]["cleanupRequired"], false);
    let restored = op(&observed["result"], "source_transfer_restore", None, a, 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(restored["result"]["view"]["phase"], "cancelled");
    assert!(restored["result"]["state"]["pending"].is_null());
}

// Each guard of `handoff_declined` is exercised alone: every rejected state
// below satisfies all other guards, and the journal itself stays valid.
fn decline(r: &Value, a: &Value, id: &Value) -> Value {
    op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"handoff_declined","effectId":id})),
        a.clone(),
        20,
    )
}
fn assert_valid_journal(r: &Value, a: &Value) {
    let tick = op(
        r,
        "source_transfer_advance",
        Some(json!({"type":"tick"})),
        a.clone(),
        20,
    );
    assert_eq!(tick["ok"], true, "{tick}");
}
fn assert_decline_rejected(r: &Value, a: &Value, id: &Value, guard: &str) {
    assert_valid_journal(r, a);
    let out = decline(r, a, id);
    assert_eq!(out["ok"], false, "{guard}: {out}");
    assert_eq!(out["error"]["code"], "original_mismatch", "{guard}: {out}");
}

#[test]
fn each_share_decline_guard_rejects_on_its_own() {
    let r = begin(input("share", true));
    let a = authority(&r, false, true, false);
    let sent = prepare(&r, a.clone());
    let id = sent["effect"]["id"].clone();
    assert_eq!(sent["view"]["phase"], "sending");

    // Purpose: a sync dispatch in `sending` has no share sheet.
    let sync = begin(input("sync", true));
    let sync_authority = authority(&sync, true, false, false);
    let sync_sent = prepare(&sync, sync_authority.clone());
    assert_decline_rejected(
        &sync_sent,
        &sync_authority,
        &sync_sent["effect"]["id"],
        "purpose",
    );

    // Dispatch claim: an unclaimed dispatch command in `unknown`.
    let mut unclaimed = r.clone();
    unclaimed["state"]["phase"] = json!("unknown");
    unclaimed["state"]["pending"] = Value::Null;
    assert_eq!(unclaimed["state"]["dispatched"], false);
    assert_decline_rejected(&unclaimed, &a, &id, "dispatched");

    // Receipt: a recorded receipt in `unknown`.
    let accepted = op(
        &sent,
        "source_transfer_advance",
        Some(
            json!({"type":"handoff_accepted","effectId":id,"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":"os-receipt"}),
        ),
        a.clone(),
        20,
    );
    let mut received = accepted["result"].clone();
    received["state"]["phase"] = json!("unknown");
    assert_decline_rejected(&received, &a, &id, "receipt");

    // Phase: a recorded handoff restored to `handed_off` without its receipt
    // is the only remaining state that satisfies every other guard.
    let mut handed_off = sent.clone();
    handed_off["state"]["phase"] = json!("handed_off");
    handed_off["state"]["pending"] = Value::Null;
    assert_decline_rejected(&handed_off, &a, &id, "phase");

    // Effect: a different effect id in `sending`.
    assert_decline_rejected(&sent, &a, &json!("transfer1:other"), "effect");

    // In-app cancellation: a lost cancel outcome restored to `unknown`.
    let cancelling = op(
        &sent,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        a.clone(),
        20,
    );
    let claimed = prepare(&cancelling["result"], a.clone());
    assert_eq!(claimed["effect"]["kind"], "cancel_operation", "{claimed}");
    let restored = op(&claimed, "source_transfer_restore", None, a.clone(), 20);
    assert_eq!(restored["result"]["view"]["phase"], "unknown", "{restored}");
    assert_decline_rejected(&restored["result"], &a, &id, "cancel");

    // Control: a conservative unknown is settled by the exact OS decline.
    let unknown = op(
        &sent,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":id,"error":"unknown"})),
        a.clone(),
        20,
    );
    assert_eq!(unknown["result"]["view"]["phase"], "unknown");
    let settled = decline(&unknown["result"], &a, &id);
    assert_eq!(settled["ok"], true, "{settled}");
    assert_eq!(settled["result"]["view"]["phase"], "cancelled");
}

#[test]
fn a_decline_keeps_an_inflight_cleanup_claim() {
    let (sent, a) = reviewed_share_dispatch_with_copy();
    let id = sent["effect"]["id"].clone();
    let unknown = op(
        &sent,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":id,"error":"unknown"})),
        a.clone(),
        20,
    );
    let requested = op(
        &unknown["result"],
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a.clone(),
        20,
    );
    let cleaning = prepare(&requested["result"], a.clone());
    assert_eq!(cleaning["effect"]["kind"], "cleanup_prepared_copies");
    let declined = decline(&cleaning, &a, &id);
    assert_eq!(declined["ok"], true, "{declined}");
    let r = &declined["result"];
    assert_eq!(r["view"]["phase"], "cancelled");
    assert_eq!(r["state"]["pending"], cleaning["effect"]);
    assert_eq!(r["state"]["outbox"], cleaning["state"]["outbox"]);
}

#[test]
fn a_decline_at_the_command_limit_reports_cleanup_attempt_limit() {
    let mut spec = input("share", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, false, true, false);
    let copying = prepare(&r, a.clone());
    let mut r = copying.clone();
    for _ in 0..22 {
        r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
        r = prepare(&r, a.clone());
    }
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 23);
    let effect = &copying["effect"];
    let copy = json!({"source":effect["source"],"originalSha256":effect["originalSha256"],"sha256":effect["originalSha256"],"bytes":effect["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":effect["id"],"copy":copy})),
        a,
        20,
    )["result"]
        .clone();
    let a = authority(&r, false, true, false);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let sent = prepare(&r, a.clone());
    assert_eq!(sent["effect"]["kind"], "dispatch_transfer", "{sent}");
    assert_eq!(sent["state"]["outbox"].as_array().unwrap().len(), 24);
    let declined = decline(&sent, &a, &sent["effect"]["id"]);
    assert_eq!(declined["ok"], true, "{declined}");
    let r = &declined["result"];
    assert_eq!(r["view"]["phase"], "cancelled");
    assert_eq!(r["view"]["reason"], "cleanup_attempt_limit");
    assert_eq!(r["view"]["cleanupFailed"], true);
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert!(r["state"]["pending"].is_null());
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
    let restored = op(r, "source_transfer_restore", None, a, 20);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(restored["result"]["view"]["phase"], "cancelled");
}

// A declined share is closed: a later in-app cancel changes nothing.
#[test]
fn a_cancel_after_a_share_decline_is_a_no_op_and_cleanup_still_completes() {
    for claim_first in [false, true] {
        let (sent, a) = reviewed_share_dispatch_with_copy();
        let declined = decline(&sent, &a, &sent["effect"]["id"]);
        assert_eq!(declined["ok"], true, "{declined}");
        let mut r = declined["result"].clone();
        if claim_first {
            r = prepare(&r, a.clone());
            assert_eq!(r["effect"]["kind"], "cleanup_prepared_copies", "{r}");
        }
        let cancelled = op(
            &r,
            "source_transfer_advance",
            Some(json!({"type":"cancel"})),
            a.clone(),
            20,
        );
        assert_eq!(cancelled["ok"], true, "{cancelled}");
        let c = &cancelled["result"];
        assert_eq!(c["state"]["outbox"], r["state"]["outbox"], "{c}");
        assert_eq!(c["state"]["pending"], r["state"]["pending"], "{c}");
        assert_eq!(c["view"]["phase"], "cancelled");
        assert_eq!(c["view"]["reason"], "handoff_declined_before_target");
        let mut r = c.clone();
        let removed = if claim_first {
            // Restart after the claim inspects the owned copy.
            r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
            assert_eq!(r["view"]["phase"], "cancelled", "{r}");
            let inspecting = prepare(&r, a.clone());
            assert_eq!(inspecting["effect"]["kind"], "inspect_prepared_copies");
            op(
                &inspecting,
                "source_transfer_advance",
                Some(
                    json!({"type":"copy_cleanup_observed","effectId":inspecting["effect"]["id"],"remainingHandles":[]}),
                ),
                a.clone(),
                20,
            )
        } else {
            r = op(&r, "source_transfer_restore", None, a.clone(), 20)["result"].clone();
            assert_eq!(r["view"]["phase"], "cancelled", "{r}");
            let cleaning = prepare(&r, a.clone());
            assert_eq!(cleaning["effect"]["kind"], "cleanup_prepared_copies");
            op(
                &cleaning,
                "source_transfer_advance",
                Some(
                    json!({"type":"copies_cleaned","effectId":cleaning["effect"]["id"],"removedHandles":["owned-copy"]}),
                ),
                a.clone(),
                20,
            )
        };
        assert_eq!(removed["ok"], true, "{removed}");
        let done = &removed["result"];
        assert_eq!(done["view"]["cleanupRequired"], false, "{done}");
        // After cleanup no cancellation is queued or emitted for the closed share.
        let again = op(
            done,
            "source_transfer_advance",
            Some(json!({"type":"cancel"})),
            a.clone(),
            20,
        );
        assert_eq!(again["ok"], true, "{again}");
        assert_eq!(again["result"]["state"]["outbox"], done["state"]["outbox"]);
        assert!(again["result"]["state"]["pending"].is_null());
        assert_eq!(again["result"]["view"]["phase"], "cancelled");
        let idle = prepare(&again["result"], a.clone());
        assert!(idle["effect"].is_null(), "{idle}");
        let restored = op(&idle, "source_transfer_restore", None, a.clone(), 20);
        assert_eq!(restored["ok"], true, "{restored}");
        assert_eq!(restored["result"]["view"]["phase"], "cancelled");
    }
}

#[test]
fn a_tampered_declined_journal_is_rejected() {
    let (sent, a) = reviewed_share_dispatch_with_copy();
    let declined = decline(&sent, &a, &sent["effect"]["id"]);
    let r = declined["result"].clone();
    assert_valid_journal(&r, &a);
    let mut with_cancel = r.clone();
    with_cancel["state"]["outbox"]
        .as_array_mut()
        .unwrap()
        .push(json!({"effect":{"kind":"cancel_operation","id":"transfer1:cancel","targetEffectId":"transfer1:dispatch"},"claimed":false}));
    let mut with_receipt = r.clone();
    with_receipt["state"]["receiptId"] = json!("os-receipt");
    for (name, tampered) in [("cancel", with_cancel), ("receipt", with_receipt)] {
        let out = op(&tampered, "source_transfer_restore", None, a.clone(), 20);
        assert_eq!(out["ok"], false, "{name}: {out}");
        assert_eq!(out["error"]["code"], "invalid_state", "{name}: {out}");
    }
}

// An exact receipt replay keeps the recorded cleanup failure reason.
#[test]
fn an_exact_handoff_replay_keeps_a_recorded_cleanup_failure() {
    let (sent, a) = reviewed_share_dispatch_with_copy();
    let receipt = json!({"type":"handoff_accepted","effectId":sent["effect"]["id"],"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":"receipt-a"});
    let accepted = op(
        &sent,
        "source_transfer_advance",
        Some(receipt.clone()),
        a.clone(),
        20,
    );
    let requested = op(
        &accepted["result"],
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a.clone(),
        20,
    );
    let cleaning = prepare(&requested["result"], a.clone());
    let failed = op(
        &cleaning,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":cleaning["effect"]["id"],"error":"unknown"})),
        a.clone(),
        20,
    );
    assert_eq!(
        failed["result"]["view"]["reason"],
        "owned_copy_cleanup_failed"
    );
    let replayed = op(
        &failed["result"],
        "source_transfer_advance",
        Some(receipt),
        a,
        20,
    );
    assert_eq!(replayed["ok"], true, "{replayed}");
    let r = &replayed["result"];
    assert_eq!(r["view"]["phase"], "handed_off");
    assert_eq!(r["view"]["reason"], "owned_copy_cleanup_failed", "{r}");
    assert_eq!(r["view"]["cleanupFailed"], true);
    assert_eq!(r["state"]["receiptId"], "receipt-a");
}

// M3-03: reuse and selected cross-device cases from the synthetic fixture.
// Core decisions only; host apps, devices and the sync server are not run.
fn reuse_cases() -> Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/product/dev/reuse-cases.json"
    ))
    .unwrap()
}
fn strs(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_owned())
        .collect()
}
fn base_source() -> Value {
    serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json")).unwrap()
        ["source"]
        .clone()
}
fn unrelated_source(cases: &Value) -> Value {
    let u = &cases["sources"]["unrelated"];
    let mut s = base_source();
    s["id"] = u["id"].clone();
    s["original"]["sha256"] = u["sha256"].clone();
    s["original"]["bytes"] = u["bytes"].clone();
    s["original"]["handle"] = u["handle"].clone();
    s["content"]["originalSha256"] = u["sha256"].clone();
    s["content"]["body"] = u["body"].clone();
    s["content"]["anchor"]["endByte"] = u["bytes"].clone();
    s
}
fn corrected_source(cases: &Value) -> Value {
    let c = &cases["sources"]["correction"];
    let mut s = base_source();
    s["rowRevision"] = json!(2);
    s["correction"] = json!({"body":c["body"],"revision":c["revision"],"baseContentRevision":1,"recordedAtMs":c["recordedAtMs"]});
    s
}
fn deleted_source() -> Value {
    let mut s = base_source();
    s["status"] = json!("deleted");
    s["rowRevision"] = json!(2);
    s["sourceEpoch"] = json!(4);
    for field in ["original", "content", "correction"] {
        s[field] = Value::Null;
    }
    s
}
fn version_ref(s: &Value) -> Value {
    json!({"sourceId":s["id"],"version":{"rowRevision":s["rowRevision"],"contentRevision":s["contentRevision"],"sourceEpoch":s["sourceEpoch"]}})
}
fn reuse_intent(purpose: &str, changed: &Value, unrelated: &Value) -> Value {
    let a = version_ref(changed);
    let b = version_ref(unrelated);
    json!({"ownerId":"owner-synthetic","purpose":purpose,"selections":[
        {"sourceId":changed["id"],"version":a["version"],"excerpt":{"range":{"startByte":0,"endByte":6},"redactions":[]},"includeOriginal":false},
        {"sourceId":unrelated["id"],"version":b["version"],"excerpt":null,"includeOriginal":false}
    ],"collections":[
        {"id":"collection-a","body":"이어서 준비할 메모","sources":[a]},
        {"id":"collection-b","body":"관련 없는 메모","sources":[b]}
    ]})
}
fn reuse_spec(run: &str, purpose: &str, changed: &Value, unrelated: &Value) -> Value {
    let intent = reuse_intent(purpose, changed, unrelated);
    let preview = call(
        json!({"schemaVersion":1,"operation":"source_transfer_preview","intent":intent,"sources":[changed,unrelated]}),
    );
    assert_eq!(preview["ok"], true, "{preview}");
    json!({"runId":run,"clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"consentEpoch":1,"intent":intent,"sources":[changed,unrelated],"reviewedSha256":preview["result"]["payloadSha256"]})
}
fn with_version(a: &Value, changed: &Value) -> Value {
    let mut a = a.clone();
    for entry in a["sourceVersions"].as_array_mut().unwrap() {
        if entry["sourceId"] == changed["id"] {
            *entry = version_ref(changed);
        }
    }
    a
}
fn commit_sync(
    spec: Value,
    dispatch_sequence: u64,
    commit_sequence: u64,
    receipt: &str,
) -> (Value, Value) {
    let started = begin(spec);
    let mut a = authority(&started, true, false, false);
    a["serverSequence"] = json!(dispatch_sequence);
    let sent = prepare(&started, a.clone());
    assert_eq!(sent["effect"]["kind"], "dispatch_transfer", "{sent}");
    let out = op(
        &sent,
        "source_transfer_advance",
        Some(
            json!({"type":"sync_committed","effectId":sent["effect"]["id"],"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":receipt,"serverSequence":commit_sequence}),
        ),
        a.clone(),
        20,
    );
    assert_eq!(out["ok"], true, "{out}");
    assert_eq!(out["result"]["view"]["phase"], "synced");
    assert_eq!(out["result"]["view"]["current"], true);
    assert_eq!(out["result"]["view"]["delivered"], false);
    (out["result"].clone(), a)
}
fn device(host: &str) -> String {
    format!("device-{}", host.replace('_', "-"))
}
fn controls(committed: &Value) -> Value {
    committed["state"]["preview"]["payload"]["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(
            |s| json!({"source":s,"status":"active","excerptAllowed":true,"original":"unselected"}),
        )
        .collect()
}
fn reuse_receiver(
    sender: &str,
    receiver: &str,
    committed: &Value,
    receipt: &str,
    commit_sequence: u64,
) -> Value {
    let preview = &committed["state"]["preview"];
    let scope = json!({"ownerId":"owner-synthetic","workspaceId":"workspace1","scopeId":"reuse-scope","senderDeviceId":device(sender),"recipientDeviceId":device(receiver)});
    json!({"schemaVersion":1,"operation":"source_sync_receive","input":{
        "scope":scope,"nowMs":25,"connectedAtMs":20,
        "authority":{"scope":scope,"sequence":commit_sequence + 1,"observedAtMs":22,"consentEpoch":7,"payloadSha256":preview["payloadSha256"],"sync":true,"commit":{"receiptId":receipt,"sequence":commit_sequence},"sources":controls(committed)},
        "publication":{"receiptId":receipt,"sequence":commit_sequence,"consentEpoch":7,"payloadJson":preview["payloadJson"]},
        "watermark":null,"applied":null}})
}
fn control_mut<'a>(request: &'a mut Value, id: &Value) -> &'a mut Value {
    request["input"]["authority"]["sources"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|c| c["source"]["sourceId"] == *id)
        .unwrap()
}
fn republish(
    request: &mut Value,
    committed: &Value,
    receipt: &str,
    commit_sequence: u64,
    sequence: u64,
) {
    let preview = &committed["state"]["preview"];
    let authority = &mut request["input"]["authority"];
    authority["sequence"] = json!(sequence);
    authority["payloadSha256"] = preview["payloadSha256"].clone();
    authority["commit"] = json!({"receiptId":receipt,"sequence":commit_sequence});
    authority["sources"] = controls(committed);
    request["input"]["publication"] = json!({"receiptId":receipt,"sequence":commit_sequence,"consentEpoch":7,"payloadJson":preview["payloadJson"]});
}
fn plan_ids(plan: &Value, field: &str) -> Vec<String> {
    plan[field]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            match field {
                "collections" => &item["id"],
                "excerpts" => &item["source"]["sourceId"],
                _ => &item["sourceId"],
            }
            .as_str()
            .unwrap()
            .to_owned()
        })
        .collect()
}
fn receive(request: &Value, case: &str) -> Value {
    let out = call(request.clone());
    assert_eq!(out["ok"], true, "{case}: {out}");
    out["result"].clone()
}
fn search_cards(sources: &[&Value], query: &Value) -> Value {
    let ids: Vec<Value> = sources.iter().map(|s| s["id"].clone()).collect();
    let out = call(
        json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":query,"sourceIds":ids,"timeFilter":null,"limit":8,"includeSamples":true},"sources":sources,"indexHits":[]}),
    );
    assert_eq!(out["ok"], true, "{out}");
    out["result"].clone()
}
fn card_ids(result: &Value) -> Vec<String> {
    result["cards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["sourceId"].as_str().unwrap().to_owned())
        .collect()
}
// The receiver rebuilds its Source from the applied `source_sync_receive`
// projection: id, version and original hash come from the projected excerpt,
// and an `origin_missing` original is held on another device. The projection
// carries no original size; the fixture size only satisfies descriptor
// validation and does not take part in the decision.
fn forward_original_from_receiver(plan: &Value, expected: &Value, case: &str) {
    let excerpt = &plan["excerpts"][0];
    let reference = &excerpt["source"];
    let projected = plan["originals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["sourceId"] == reference["sourceId"])
        .unwrap();
    assert_eq!(
        projected["availability"], "origin_missing",
        "{case}: {plan}"
    );
    let mut held = base_source();
    held["id"] = reference["sourceId"].clone();
    for key in ["rowRevision", "contentRevision", "sourceEpoch"] {
        held[key] = reference["version"][key].clone();
    }
    held["original"] = json!({"sha256":excerpt["originalSha256"],"bytes":base_source()["original"]["bytes"],"availability":"other_device","handle":null});
    held["content"] = Value::Null;
    held["correction"] = Value::Null;
    let intent = json!({"ownerId":"owner-synthetic","purpose":"share","selections":[{"sourceId":held["id"],"version":reference["version"],"excerpt":null,"includeOriginal":true}],"collections":[]});
    let r = begin(
        json!({"runId":"forward1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"consentEpoch":1,"intent":intent,"sources":[held],"reviewedSha256":null}),
    );
    assert_eq!(r["view"]["phase"], "awaiting_original_copy", "{case}: {r}");
    assert_eq!(r["view"]["reason"], *expected, "{case}: {r}");
    assert_eq!(
        r["state"]["preview"]["originalCopies"],
        json!([]),
        "{case}: {r}"
    );
    let a = authority(&r, false, true, false);
    let attempt = prepare(&r, a.clone());
    assert!(attempt["effect"].is_null(), "{case}: {attempt}");
    let reviewed = op(
        &attempt,
        "source_transfer_advance",
        Some(
            json!({"type":"reviewed","payloadSha256":attempt["state"]["preview"]["payloadSha256"]}),
        ),
        a,
        20,
    );
    assert_eq!(reviewed["ok"], false, "{case}: {reviewed}");
    assert_eq!(
        reviewed["error"]["code"], "original_mismatch",
        "{case}: {reviewed}"
    );
}
// Observations compared with the fixture oracles.
fn observe_changed_collection(plan: &Value) -> &'static str {
    if plan_ids(plan, "collections")
        .iter()
        .any(|id| id == "collection-a")
    {
        "shown"
    } else {
        "withheld"
    }
}
fn observe_unrelated(plan: &Value, before: &Value, unrelated: &Value) -> &'static str {
    let collection = plan["collections"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c == before);
    let original = plan_ids(plan, "originals")
        .iter()
        .any(|id| id == unrelated["id"].as_str().unwrap());
    if collection && original {
        "preserved"
    } else {
        "lost"
    }
}
fn observe_republished(plan: &Value, cases: &Value) -> &'static str {
    let excerpt = &plan["excerpts"][0];
    let corrected = excerpt["userCorrected"] == true
        && excerpt["body"].as_str().is_some_and(|body| {
            cases["sources"]["correction"]["body"]
                .as_str()
                .unwrap()
                .starts_with(body)
        })
        && plan["collections"][0]["sources"][0]["version"]["rowRevision"] == 2;
    if corrected { "user_corrected" } else { "stale" }
}
fn assert_withheld_but_unrelated_kept(plan: &Value, unrelated: &Value, case: &str) {
    assert_eq!(
        plan_ids(plan, "collections"),
        ["collection-b"],
        "{case}: {plan}"
    );
    assert_eq!(
        plan_ids(plan, "excerpts"),
        Vec::<String>::new(),
        "{case}: {plan}"
    );
    assert_eq!(
        plan_ids(plan, "originals"),
        [unrelated["id"].as_str().unwrap()],
        "{case}: {plan}"
    );
}
fn assert_latest_correction(plan: &Value, cases: &Value, case: &str) {
    assert_eq!(
        plan_ids(plan, "collections"),
        ["collection-a", "collection-b"],
        "{case}: {plan}"
    );
    let excerpt = &plan["excerpts"][0];
    assert_eq!(excerpt["userCorrected"], true, "{case}: {plan}");
    assert!(
        cases["sources"]["correction"]["body"]
            .as_str()
            .unwrap()
            .starts_with(excerpt["body"].as_str().unwrap()),
        "{case}: {plan}"
    );
    assert_eq!(
        plan["collections"][0]["sources"][0]["version"]["rowRevision"], 2,
        "{case}: {plan}"
    );
}

#[test]
fn selected_cross_device_moves_show_only_the_latest_corrected_surface_and_keep_unrelated_records() {
    let cases = reuse_cases();
    let hosts = strs(&cases["hosts"]);
    let o = &cases["oracles"]["cross"];
    let mut exercised = 0;
    for sender in &hosts {
        for receiver in hosts.iter().filter(|r| *r != sender) {
            for change in strs(&cases["changes"]) {
                let case = format!("{sender}->{receiver} {change}");
                let original = base_source();
                let unrelated = unrelated_source(&cases);
                let (committed, sent_authority) = commit_sync(
                    reuse_spec("reuse1", "sync", &original, &unrelated),
                    2,
                    3,
                    "commit-1",
                );
                let mut request = reuse_receiver(sender, receiver, &committed, "commit-1", 3);
                let initial = receive(&request, &case);
                assert_eq!(initial["state"], "apply_required", "{case}: {initial}");
                let plan = &initial["plan"];
                assert_eq!(
                    plan_ids(plan, "collections"),
                    ["collection-a", "collection-b"],
                    "{case}"
                );
                assert_eq!(plan["excerpts"][0]["body"], "합성", "{case}");
                assert_eq!(plan["originals"].as_array().unwrap().len(), 2, "{case}");
                for held in plan["originals"].as_array().unwrap() {
                    assert_eq!(held["availability"], o["originalOnReceiver"], "{case}");
                    assert!(held["prepared"].is_null(), "{case}");
                }
                let unrelated_before = plan["collections"][1].clone();
                assert_eq!(unrelated_before["id"], "collection-b", "{case}");
                apply_sync_plan(&mut request, plan);
                assert_eq!(receive(&request, &case)["state"], o["initial"], "{case}");
                forward_original_from_receiver(plan, &o["forwardOriginalFromReceiver"], &case);
                let not_current = |changed: &Value| {
                    let r = op(
                        &committed,
                        "source_transfer_advance",
                        Some(json!({"type":"tick"})),
                        with_version(&sent_authority, changed),
                        20,
                    );
                    assert_eq!(r["ok"], true, "{case}: {r}");
                    let observed = if r["result"]["view"]["current"] == true {
                        "current"
                    } else {
                        "not_current"
                    };
                    assert_eq!(o["senderAfterChange"], observed, "{case}: {r}");
                };
                match change.as_str() {
                    "correction" => {
                        let oc = &o["correction"];
                        let corrected = corrected_source(&cases);
                        not_current(&corrected);
                        request["input"]["authority"]["sequence"] = json!(5);
                        control_mut(&mut request, &corrected["id"])["source"] =
                            version_ref(&corrected);
                        let stale = receive(&request, &case);
                        assert_eq!(stale["state"], oc["staleReceiver"], "{case}: {stale}");
                        assert_eq!(
                            oc["changedCollection"],
                            observe_changed_collection(&stale["plan"]),
                            "{case}"
                        );
                        assert_eq!(
                            oc["unrelated"],
                            observe_unrelated(&stale["plan"], &unrelated_before, &unrelated),
                            "{case}"
                        );
                        assert_withheld_but_unrelated_kept(&stale["plan"], &unrelated, &case);
                        apply_sync_plan(&mut request, &stale["plan"]);
                        let (recommitted, _) = commit_sync(
                            reuse_spec("reuse2", "sync", &corrected, &unrelated),
                            5,
                            6,
                            "commit-2",
                        );
                        republish(&mut request, &recommitted, "commit-2", 6, 7);
                        let fresh = receive(&request, &case);
                        assert_eq!(fresh["state"], "apply_required", "{case}: {fresh}");
                        assert_eq!(
                            oc["republished"],
                            observe_republished(&fresh["plan"], &cases),
                            "{case}"
                        );
                        assert_latest_correction(&fresh["plan"], &cases, &case);
                        forward_original_from_receiver(
                            &fresh["plan"],
                            &o["forwardOriginalFromReceiver"],
                            &case,
                        );
                        apply_sync_plan(&mut request, &fresh["plan"]);
                        assert_eq!(receive(&request, &case)["state"], "current", "{case}");
                    }
                    "deletion" => {
                        let od = &o["deletion"];
                        let deleted = deleted_source();
                        not_current(&deleted);
                        let reselect = call(
                            json!({"schemaVersion":1,"operation":"source_transfer_preview","intent":reuse_intent("sync", &deleted, &unrelated),"sources":[deleted,unrelated]}),
                        );
                        assert_eq!(
                            reselect["error"]["code"], od["senderReselect"],
                            "{case}: {reselect}"
                        );
                        let mut older = request.clone();
                        request["input"]["authority"]["sequence"] = json!(5);
                        let control = control_mut(&mut request, &deleted["id"]);
                        control["source"] = version_ref(&deleted);
                        control["status"] = json!("deleted");
                        let stale = receive(&request, &case);
                        assert_eq!(stale["state"], od["staleReceiver"], "{case}: {stale}");
                        assert_eq!(
                            od["changedCollection"],
                            observe_changed_collection(&stale["plan"]),
                            "{case}"
                        );
                        assert_eq!(
                            od["unrelated"],
                            observe_unrelated(&stale["plan"], &unrelated_before, &unrelated),
                            "{case}"
                        );
                        assert_withheld_but_unrelated_kept(&stale["plan"], &unrelated, &case);
                        apply_sync_plan(&mut request, &stale["plan"]);
                        assert_eq!(receive(&request, &case)["state"], "current", "{case}");
                        // A delayed copy of the older snapshot cannot resurrect it.
                        apply_sync_plan(&mut older, &stale["plan"]);
                        let replay = call(older);
                        assert_eq!(
                            replay["error"]["code"], od["olderReplay"],
                            "{case}: {replay}"
                        );
                    }
                    "reconnect" => {
                        let or = &o["reconnect"];
                        let mut offline = request.clone();
                        offline["input"]["authority"] = Value::Null;
                        let away = receive(&offline, &case);
                        assert_eq!(away["state"], or["whileOffline"], "{case}: {away}");
                        assert!(away["plan"].is_null(), "{case}");
                        // The sender corrects and republishes while the receiver is away.
                        let corrected = corrected_source(&cases);
                        let (recommitted, _) = commit_sync(
                            reuse_spec("reuse2", "sync", &corrected, &unrelated),
                            5,
                            6,
                            "commit-2",
                        );
                        request["input"]["connectedAtMs"] = json!(40);
                        request["input"]["nowMs"] = json!(45);
                        let cached = receive(&request, &case);
                        assert_eq!(cached["state"], or["cachedAuthority"], "{case}: {cached}");
                        assert!(cached["plan"].is_null(), "{case}");
                        let old_publication = request["input"]["publication"].clone();
                        republish(&mut request, &recommitted, "commit-2", 6, 7);
                        request["input"]["authority"]["observedAtMs"] = json!(42);
                        let mut stale = request.clone();
                        stale["input"]["publication"] = old_publication;
                        let rejected = receive(&stale, &case);
                        assert_eq!(
                            rejected["state"], or["oldPublication"],
                            "{case}: {rejected}"
                        );
                        assert!(rejected["plan"].is_null(), "{case}");
                        let mut waiting = request.clone();
                        waiting["input"]["publication"] = Value::Null;
                        let waiting = receive(&waiting, &case);
                        assert_eq!(
                            waiting["state"], or["withoutPublication"],
                            "{case}: {waiting}"
                        );
                        assert!(waiting["plan"].is_null(), "{case}");
                        let fresh = receive(&request, &case);
                        assert_eq!(fresh["state"], "apply_required", "{case}: {fresh}");
                        assert_eq!(
                            or["republished"],
                            observe_republished(&fresh["plan"], &cases),
                            "{case}"
                        );
                        assert_eq!(
                            or["unrelated"],
                            observe_unrelated(&fresh["plan"], &unrelated_before, &unrelated),
                            "{case}"
                        );
                        assert_latest_correction(&fresh["plan"], &cases, &case);
                        forward_original_from_receiver(
                            &fresh["plan"],
                            &o["forwardOriginalFromReceiver"],
                            &case,
                        );
                        apply_sync_plan(&mut request, &fresh["plan"]);
                        assert_eq!(receive(&request, &case)["state"], "current", "{case}");
                    }
                    other => panic!("{case}: unknown change {other}"),
                }
                exercised += 1;
            }
        }
    }
    assert_eq!(exercised, cases["expectedCrossCases"].as_u64().unwrap());
}

#[test]
fn standalone_hosts_keep_working_without_sync_and_reflect_local_corrections_and_deletions() {
    let cases = reuse_cases();
    let o = &cases["oracles"]["standalone"];
    let q = &cases["queries"];
    let mut exercised = 0;
    for host in strs(&cases["hosts"]) {
        for change in strs(&cases["changes"]) {
            let case = format!("{host} {change}");
            let original = base_source();
            let unrelated = unrelated_source(&cases);
            // Refused sync closes only that transfer.
            let sync = begin(reuse_spec("standalone-sync", "sync", &original, &unrelated));
            let refused = authority(&sync, false, false, false);
            let waiting = prepare(&sync, refused);
            assert!(waiting["effect"].is_null(), "{case}: {waiting}");
            assert_eq!(waiting["view"]["phase"], o["syncDenied"], "{case}");
            let found = search_cards(&[&original, &unrelated], &q["original"]);
            assert_eq!(
                card_ids(&found),
                [original["id"].as_str().unwrap()],
                "{case}"
            );
            // A share reviewed before the change but not dispatched yet.
            let share = begin(reuse_spec(
                "standalone-share",
                "share",
                &original,
                &unrelated,
            ));
            let share_authority = authority(&share, false, true, false);
            let unrelated_hit = |sources: &[&Value]| {
                let hit = search_cards(sources, &q["unrelated"]);
                if card_ids(&hit) == [unrelated["id"].as_str().unwrap()] {
                    "preserved"
                } else {
                    "lost"
                }
            };
            match change.as_str() {
                "correction" => {
                    let oc = &o["correction"];
                    let corrected = corrected_source(&cases);
                    let old = search_cards(&[&corrected, &unrelated], &q["original"]);
                    assert_eq!(old["status"], oc["original"], "{case}: {old}");
                    let latest = search_cards(&[&corrected, &unrelated], &q["corrected"]);
                    assert_eq!(
                        card_ids(&latest),
                        [corrected["id"].as_str().unwrap()],
                        "{case}"
                    );
                    assert_eq!(latest["cards"][0]["matchOrigin"], oc["corrected"], "{case}");
                    assert_eq!(latest["cards"][0]["correctionRevision"], 1, "{case}");
                    assert_eq!(
                        oc["unrelated"],
                        unrelated_hit(&[&corrected, &unrelated]),
                        "{case}"
                    );
                    let stale = prepare(&share, with_version(&share_authority, &corrected));
                    assert!(stale["effect"].is_null(), "{case}: {stale}");
                    assert_eq!(stale["view"]["phase"], o["staleTransfer"], "{case}");
                }
                "deletion" => {
                    let od = &o["deletion"];
                    let deleted = deleted_source();
                    let old = search_cards(&[&deleted, &unrelated], &q["original"]);
                    assert_eq!(old["status"], od["original"], "{case}: {old}");
                    assert_eq!(
                        od["unrelated"],
                        unrelated_hit(&[&deleted, &unrelated]),
                        "{case}"
                    );
                    let stale = prepare(&share, with_version(&share_authority, &deleted));
                    assert!(stale["effect"].is_null(), "{case}: {stale}");
                    assert_eq!(stale["view"]["phase"], o["staleTransfer"], "{case}");
                }
                "reconnect" => {
                    let or = &o["reconnect"];
                    // Resuming after a restart keeps the reviewed local share.
                    let resumed = op(
                        &share,
                        "source_transfer_restore",
                        None,
                        share_authority.clone(),
                        20,
                    );
                    assert_eq!(resumed["ok"], true, "{case}: {resumed}");
                    let sent = prepare(&resumed["result"], share_authority.clone());
                    assert_eq!(sent["effect"]["kind"], or["resumedShare"], "{case}: {sent}");
                    assert_eq!(
                        or["unrelated"],
                        unrelated_hit(&[&original, &unrelated]),
                        "{case}"
                    );
                    // Opting into sync later releases the same reviewed transfer.
                    let allowed = authority(&waiting, true, false, false);
                    let synced = prepare(&waiting, allowed);
                    assert_eq!(
                        synced["effect"]["kind"], or["syncAfterConsent"],
                        "{case}: {synced}"
                    );
                }
                other => panic!("{case}: unknown change {other}"),
            }
            exercised += 1;
        }
    }
    assert_eq!(
        exercised,
        cases["expectedStandaloneCases"].as_u64().unwrap()
    );
}

#[test]
fn reuse_denominator_and_negative_controls_never_count_revisits_or_sync_refusal() {
    let cases = reuse_cases();
    assert_eq!(cases["synthetic"], true);
    let hosts = strs(&cases["hosts"]);
    assert_eq!(hosts, ["ios", "android", "chrome", "chrome_extension"]);
    let deferred: Vec<&Value> = cases["gtmDeferred"].as_array().unwrap().iter().collect();
    assert_eq!(
        deferred
            .iter()
            .map(|d| d["host"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["macos", "windows"]
    );
    for d in &deferred {
        assert_eq!(d["status"], "GTM_DEFERRED");
        assert!(!d["reason"].as_str().unwrap().is_empty());
        assert!(!hosts.iter().any(|h| h == d["host"].as_str().unwrap()));
    }
    let (h, c) = (hosts.len() as u64, strs(&cases["changes"]).len() as u64);
    let all = h + deferred.len() as u64;
    assert_eq!(cases["expectedStandaloneCases"], h * c);
    assert_eq!(cases["expectedCrossCases"], h * (h - 1) * c);
    assert_eq!(cases["expectedCases"], h * c + h * (h - 1) * c);
    assert_eq!(
        cases["expectedGtmDeferredCases"],
        all * c + all * (all - 1) * c - (h * c + h * (h - 1) * c)
    );

    // Assigned revisits and plain opens are never voluntary reuse, and no
    // synthetic case counts toward the personal measurement.
    let manifest: Value =
        serde_json::from_str(include_str!("../../../fixtures/product/dev/manifest.json")).unwrap();
    assert_eq!(manifest["measurement"]["voluntaryReuse"], 0);
    let classification = &cases["reuseClassification"];
    let personal_consented =
        classification["dataClass"] == "personal" && classification["analyticsConsent"] == true;
    let mut counted = 0;
    for row in classification["cases"].as_array().unwrap() {
        // G-MEASURE-01: a follow-up task with another purpose, performed on
        // the person's own initiative; assigned tasks and opens are separate.
        let qualifies = row["initiation"] == "self_initiated"
            && row["purpose"] == "different"
            && row["performedFollowUpTask"] == true;
        assert_eq!(row["qualifiesIfPersonalAndConsented"], qualifies, "{row}");
        // Every initiation maps to an M3-05 label; only `self` can qualify.
        let label = &classification["measurementLabels"][row["initiation"].as_str().unwrap()];
        assert!(label.is_string(), "{row}");
        assert!(!qualifies || label == "self", "{row}");
        let counts = qualifies && personal_consented;
        assert_eq!(row["countsAsVoluntaryReuse"], counts, "{row}");
        counted += u64::from(counts);
    }
    assert!(
        classification["cases"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["qualifiesIfPersonalAndConsented"] == true),
        "the rule needs one qualifying shape"
    );
    assert_eq!(manifest["measurement"]["voluntaryReuse"], counted);

    // A refused sync is scope-local: the transfer waits, the receiver scope
    // closes, and local search plus the separate share purpose keep working.
    let refusal = &cases["syncRefusal"];
    let original = base_source();
    let unrelated = unrelated_source(&cases);
    let sync = begin(reuse_spec("refused-sync", "sync", &original, &unrelated));
    let waiting = prepare(&sync, authority(&sync, false, true, false));
    assert!(waiting["effect"].is_null(), "{waiting}");
    assert_eq!(waiting["view"]["phase"], refusal["senderState"]);
    let share = begin(reuse_spec(
        "refused-sync-share",
        "share",
        &original,
        &unrelated,
    ));
    let shared = prepare(&share, authority(&share, false, true, false));
    assert_eq!(shared["effect"]["kind"], "dispatch_transfer", "{shared}");
    let (committed, _) = commit_sync(
        reuse_spec("reuse1", "sync", &original, &unrelated),
        2,
        3,
        "commit-1",
    );
    let mut request = reuse_receiver("ios", "android", &committed, "commit-1", 3);
    request["input"]["authority"]["sync"] = json!(false);
    let closed = receive(&request, "refusal");
    apply_sync_plan(&mut request, &closed["plan"]);
    assert_eq!(
        receive(&request, "refusal")["state"],
        refusal["receiverScopeState"]
    );
    let local = search_cards(&[&original, &unrelated], &cases["queries"]["original"]);
    assert_eq!(local["status"], refusal["localSearch"], "{local}");
    let product_unavailable =
        local["status"] != "matches" && shared["effect"]["kind"] != "dispatch_transfer";
    assert_eq!(refusal["countsAsProductUnavailable"], product_unavailable);
}

// An exact sync commit replay keeps a recorded cleanup failure reason.
#[test]
fn an_exact_sync_commit_replay_keeps_a_recorded_cleanup_failure() {
    let mut spec = input("sync", false);
    spec["intent"]["selections"][0]["includeOriginal"] = json!(true);
    let r = begin(spec);
    let a = authority(&r, true, false, false);
    let copying = prepare(&r, a.clone());
    let effect = &copying["effect"];
    let copy = json!({"source":effect["source"],"originalSha256":effect["originalSha256"],"sha256":effect["originalSha256"],"bytes":effect["originalBytes"],"mime":"text/plain","metadataPolicy":"memoed-export@1","handle":"owned-copy"});
    let r = op(
        &copying,
        "source_transfer_advance",
        Some(json!({"type":"original_copy_prepared","effectId":effect["id"],"copy":copy})),
        a,
        20,
    )["result"]
        .clone();
    let a = authority(&r, true, false, false);
    let r = op(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]})),
        a.clone(),
        20,
    )["result"]
        .clone();
    let sent = prepare(&r, a.clone());
    let receipt = json!({"type":"sync_committed","effectId":sent["effect"]["id"],"payloadSha256":sent["effect"]["payloadSha256"],"receiptId":"commit-a","serverSequence":1});
    let committed = op(
        &sent,
        "source_transfer_advance",
        Some(receipt.clone()),
        a.clone(),
        20,
    );
    assert_eq!(committed["ok"], true, "{committed}");
    let requested = op(
        &committed["result"],
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        a.clone(),
        20,
    );
    let cleaning = prepare(&requested["result"], a.clone());
    let failed = op(
        &cleaning,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":cleaning["effect"]["id"],"error":"unknown"})),
        a.clone(),
        20,
    );
    assert_eq!(
        failed["result"]["view"]["reason"],
        "owned_copy_cleanup_failed"
    );
    let mut later = a.clone();
    later["serverSequence"] = json!(4);
    let replayed = op(
        &failed["result"],
        "source_transfer_advance",
        Some(receipt),
        later,
        20,
    );
    assert_eq!(replayed["ok"], true, "{replayed}");
    let r = &replayed["result"];
    assert_eq!(r["view"]["phase"], "synced");
    assert_eq!(r["view"]["reason"], "owned_copy_cleanup_failed", "{r}");
    assert_eq!(r["view"]["cleanupFailed"], true);
    assert_eq!(r["state"]["receiptId"], "commit-a");
    assert_eq!(r["state"]["syncCommitSequence"], 1);
    // A terminal transfer keeps its observed order; the replay adds nothing.
    assert_eq!(r["state"]["lastServerSequence"], 1);
}
