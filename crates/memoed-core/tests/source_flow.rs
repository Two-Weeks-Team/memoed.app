use memoed_core::{
    SourceKind,
    content::{ContentPurpose, text_content},
    process_json,
};
use serde_json::{Value, json};
fn call(v: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&v).unwrap())).unwrap()
}
fn source() -> Value {
    let c = text_content(
        &SourceKind::Note,
        1,
        ContentPurpose::OwnRecord,
        "synthetic secret",
        None,
    )
    .unwrap();
    json!({"schemaVersion":1,"id":"s1","ownerId":"owner1","kind":"note","origin":"own_capture","isSample":true,"status":"active","uploadStatus":"pending","rowRevision":1,"contentRevision":1,"sourceEpoch":1,"original":{"sha256":c.content.original_sha256,"bytes":c.original_bytes,"availability":"local","handle":"blob1"},"content":c.content,"correction":null,"sourceDeclaredAt":null,"firstObservedAtMs":1000,"recordedAtMs":1000})
}
fn begin(mutation: Value) -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"source_begin","spec":{"runId":"run1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"mutation":mutation}}),
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn auth(r: &Value) -> Value {
    let s = &r["state"];
    let v = if s["committed"] == true {
        &s["version"]
    } else {
        &s["baseVersion"]
    };
    json!({"ownerId":"owner1","sourceId":"s1","rowRevision":v["rowRevision"].as_u64().unwrap_or(0),"contentRevision":v["contentRevision"].as_u64().unwrap_or(0),"sourceEpoch":v["sourceEpoch"].as_u64().unwrap_or(1),"deleted":s["committed"]==true&&matches!(s["source"]["status"].as_str(),Some("deleted"|"access_revoked")),"observedAtMs":20})
}
fn op(r: &Value, name: &str, event: Option<Value>, authority: Value, now: u64) -> Value {
    let mut q = json!({"schemaVersion":1,"operation":name,"state":r["state"],"expectedRevision":r["state"]["revision"],"nowMs":now,"clockDomain":"clock1","authority":authority});
    if let Some(e) = event {
        q["event"] = e;
    }
    call(q)
}
fn prepare(r: &Value) -> Value {
    let v = op(r, "source_prepare_effect", None, auth(r), 20);
    assert_eq!(v["ok"], true, "{v}");
    v["result"].clone()
}
fn send(r: &Value, event: Value) -> Value {
    let v = op(r, "source_advance", Some(event), auth(r), 20);
    assert_eq!(v["ok"], true, "{v}");
    v["result"].clone()
}
fn receipt(r: &Value) -> Value {
    let e = &r["state"]["pending"];
    let version = &r["state"]["version"];
    match e["kind"].as_str().unwrap() {
        "stage_original" => {
            json!({"kind":"original_staged","sha256":e["original"]["sha256"],"bytes":e["original"]["bytes"],"handle":e["original"]["handle"],"receiptId":"receipt1"})
        }
        "commit_source" => {
            json!({"kind":"source_committed","sourceSha256":e["sourceSha256"],"outboxSha256":e["outboxSha256"],"version":version,"receiptId":"receipt2"})
        }
        "apply_index" => {
            json!({"kind":"index_applied","projectionSha256":e["projectionSha256"],"version":version,"receiptId":"receipt3","purgedScopes":e["purgeScopes"]})
        }
        other => panic!("unexpected {other}"),
    }
}
fn ack(r: &Value) -> Value {
    send(
        r,
        json!({"type":"receipt","effectId":r["state"]["pending"]["id"],"receipt":receipt(r)}),
    )
}
fn ingested() -> Value {
    begin(json!({"type":"ingest","source":source()}))
}

fn pending_media(kind: &str) -> Value {
    let mut media = source();
    media["kind"] = json!(kind);
    media["content"] = Value::Null;
    media["original"]["sha256"] = json!("a".repeat(64));
    media["original"]["bytes"] = json!(64);
    media
}

fn first_extraction(kind: &str) -> Value {
    let (method, anchor) = if kind == "audio" {
        ("asr", json!({"kind":"audio","startMs":2000,"endMs":5000}))
    } else {
        (
            "ocr",
            json!({"kind":"frame","atMs":0,"frameSha256":"a".repeat(64)}),
        )
    };
    json!({"schemaVersion":1,"contentRevision":1,"purpose":"own_record",
        "originalSha256":"a".repeat(64),"body":"Synthetic parking code 4829",
        "method":method,"methodVersion":"synthetic-extraction-v1","anchor":anchor})
}

#[test]
fn first_media_extraction_commits_and_indexes_without_rewriting_original() {
    for kind in ["audio", "photo"] {
        let media = pending_media(kind);
        let original = media["original"].clone();
        let content = first_extraction(kind);
        let mut r = begin(json!({"type":"attach_derived_content","source":media,
            "content":content,"recordedAtMs":1100}));
        assert_eq!(r["state"]["source"]["rowRevision"], 2);
        // Capture reserves revision one; this attaches its first extraction, not a replacement.
        assert_eq!(r["state"]["source"]["contentRevision"], 1);
        assert_eq!(r["state"]["source"]["sourceEpoch"], 1);
        assert_eq!(r["state"]["source"]["original"], original);
        assert_eq!(r["state"]["source"]["content"], content);
        r = prepare(&r);
        assert_eq!(r["effect"]["kind"], "commit_source");
        assert_eq!(r["effect"]["baseVersion"]["rowRevision"], 1);
        assert_eq!(r["effect"]["outbox"]["invalidateThroughRowRevision"], 1);
        assert_eq!(r["effect"]["outbox"]["projection"]["indexable"], true);
        r = ack(&r);
        r = prepare(&r);
        assert_eq!(r["effect"]["kind"], "apply_index");
        r = ack(&r);
        assert_eq!(r["view"]["saved"], true);
        assert_eq!(r["view"]["indexed"], true);
        assert!(
            r["state"]["outbox"]
                .as_array()
                .unwrap()
                .iter()
                .all(|command| command["effect"]["kind"] != "stage_original")
        );
    }
}

#[test]
fn derived_attachment_rejects_replacement_and_unbound_or_manual_text() {
    for change in [
        "existing_content",
        "wrong_original",
        "wrong_revision",
        "manual_text",
    ] {
        let mut media = pending_media("audio");
        let mut content = first_extraction("audio");
        match change {
            "existing_content" => media["content"] = content.clone(),
            "wrong_original" => content["originalSha256"] = json!("b".repeat(64)),
            "wrong_revision" => content["contentRevision"] = json!(2),
            "manual_text" => content["method"] = json!("original_text"),
            _ => unreachable!(),
        }
        let r = call(json!({"schemaVersion":1,"operation":"source_begin","spec":{
            "runId":"attach-invalid","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,
            "mutation":{"type":"attach_derived_content","source":media,
                "content":content,"recordedAtMs":1100}}}));
        assert_eq!(r["ok"], false, "must reject {change}: {r}");
    }
}

#[test]
fn foreground_restore_cannot_spend_purge_retries_after_a_failed_or_absent_receipt() {
    for kind in ["delete", "revoke"] {
        for stop in ["none", "cancel", "deadline"] {
            let mut r = prepare(&ack(&prepare(&begin(
                json!({"type":kind,"source":source(),"recordedAtMs":1100}),
            ))));
            r = send(
                &r,
                json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"}),
            );
            let now = if stop == "deadline" { 1000 } else { 20 };
            let mut a = auth(&r);
            a["observedAtMs"] = json!(now);
            if stop != "none" {
                r = op(
                    &r,
                    "source_advance",
                    Some(json!({"type":if stop=="cancel" {"cancel"} else {"tick"}})),
                    a.clone(),
                    now,
                )["result"]
                    .clone();
            }
            // A newly interrupted write can be inspected once after restart.
            r = op(&r, "source_restore", None, a.clone(), now)["result"].clone();
            r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
            assert_eq!(r["effect"]["kind"], "query_receipt");
            r = op(
                &r,
                "source_advance",
                Some(
                    json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"}),
                ),
                a.clone(),
                now,
            )["result"]
                .clone();
            for absent in [false, true] {
                let before = r["state"]["outbox"].clone();
                for _ in 0..30 {
                    let restored = op(&r, "source_restore", None, a.clone(), now);
                    assert_eq!(restored["ok"], true, "{restored}");
                    r = restored["result"].clone();
                    let next = op(&r, "source_prepare_effect", None, a.clone(), now);
                    assert_eq!(next["ok"], true, "{next}");
                    r = next["result"].clone();
                    assert!(
                        r["effect"].is_null(),
                        "{kind}/{stop}/absent={absent}: refresh is not retry authorization: {r}"
                    );
                    assert_eq!(r["state"]["outbox"], before);
                    assert_eq!(r["view"]["canRetry"], true);
                }
                r = op(
                    &r,
                    "source_advance",
                    Some(json!({"type":"retry"})),
                    a.clone(),
                    now,
                )["result"]
                    .clone();
                r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
                if !absent {
                    assert_eq!(r["effect"]["kind"], "query_receipt");
                    r = op(
                        &r,
                        "source_advance",
                        Some(json!({"type":"receipt_absent","effectId":r["effect"]["id"]})),
                        a.clone(),
                        now,
                    )["result"]
                        .clone();
                }
            }
            assert_eq!(r["effect"]["kind"], "apply_index");
            let done = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt","effectId":r["effect"]["id"],"receipt":receipt(&r)})),
                a,
                now,
            );
            assert_eq!(done["ok"], true, "{done}");
            assert_eq!(done["result"]["view"]["purged"], true);
            assert_eq!(
                done["result"]["view"]["phase"],
                match stop {
                    "cancel" => "cancelled",
                    "deadline" => "expired",
                    _ => "complete",
                }
            );
        }
    }
}

#[test]
fn a_failed_tombstone_purge_waits_for_explicit_recovery_instead_of_spinning_the_pump() {
    for kind in ["delete", "revoke"] {
        for stop in ["none", "cancel", "deadline"] {
            let mut r = prepare(&ack(&prepare(&begin(
                json!({"type":kind,"source":source(),"recordedAtMs":1100}),
            ))));
            r = send(
                &r,
                json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"}),
            );
            let now = if stop == "deadline" { 1000 } else { 20 };
            let mut a = auth(&r);
            a["observedAtMs"] = json!(now);
            if stop != "none" {
                r = op(
                    &r,
                    "source_advance",
                    Some(json!({"type":if stop=="cancel" {"cancel"} else {"tick"}})),
                    a.clone(),
                    now,
                )["result"]
                    .clone();
            }
            let before = r["state"]["outbox"].as_array().unwrap().len();
            for _ in 0..4 {
                let out = op(&r, "source_prepare_effect", None, a.clone(), now);
                assert_eq!(out["ok"], true, "{out}");
                r = out["result"].clone();
                assert!(
                    r["effect"].is_null(),
                    "{kind}/{stop}: an unknown purge cannot automatically retry: {r}"
                );
            }
            assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), before);
            assert_eq!(r["view"]["canRetry"], true);
            r = op(
                &r,
                "source_advance",
                Some(json!({"type":"retry"})),
                a.clone(),
                now,
            )["result"]
                .clone();
            r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
            assert_eq!(r["effect"]["kind"], "query_receipt");
            r = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt_absent","effectId":r["effect"]["id"]})),
                a.clone(),
                now,
            )["result"]
                .clone();
            assert_eq!(r["view"]["canRetry"], true);
            for _ in 0..4 {
                r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
                assert!(
                    r["effect"].is_null(),
                    "negative receipt is not retry authorization: {r}"
                );
            }
            r = op(
                &r,
                "source_advance",
                Some(json!({"type":"retry"})),
                a.clone(),
                now,
            )["result"]
                .clone();
            r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
            assert_eq!(r["effect"]["kind"], "apply_index");
            let out = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt","effectId":r["effect"]["id"],"receipt":receipt(&r)})),
                a,
                now,
            );
            assert_eq!(out["ok"], true, "{out}");
            assert_eq!(out["result"]["view"]["purged"], true);
            assert_eq!(
                out["result"]["view"]["phase"],
                match stop {
                    "cancel" => "cancelled",
                    "deadline" => "expired",
                    _ => "complete",
                }
            );
        }
    }
}

#[test]
fn negative_or_failed_tombstone_reads_never_trigger_prepare_driven_requeries() {
    for committed in [false, true] {
        let mut r = prepare(&begin(
            json!({"type":"delete","source":source(),"recordedAtMs":1100}),
        ));
        if committed {
            r = prepare(&ack(&r));
        }
        let target = r["effect"]["id"].clone();
        r = send(
            &r,
            json!({"type":"effect_failed","effectId":target,"error":"unknown"}),
        );
        r = send(&r, json!({"type":"cancel"}));
        for failed_read in [true, false] {
            let before = r["state"]["outbox"].as_array().unwrap().len();
            for _ in 0..4 {
                r = prepare(&r);
                assert!(r["effect"].is_null());
            }
            assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), before);
            assert_eq!(r["view"]["canRetry"], true);
            r = prepare(&send(&r, json!({"type":"retry"})));
            assert_eq!(r["effect"]["kind"], "query_receipt");
            assert_eq!(r["effect"]["targetId"], target);
            r = send(
                &r,
                if failed_read {
                    json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"})
                } else {
                    json!({"type":"receipt_absent","effectId":r["effect"]["id"]})
                },
            );
        }
        let before = r["state"]["outbox"].as_array().unwrap().len();
        for _ in 0..4 {
            r = prepare(&r);
            assert!(r["effect"].is_null());
        }
        assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), before);
        let out = op(&r, "source_restore", None, auth(&r), 20);
        assert_eq!(out["ok"], true, "{out}");
        r = prepare(&out["result"]);
        assert!(r["effect"].is_null(), "restore is not explicit retry: {r}");
        r = prepare(&send(&r, json!({"type":"retry"})));
        assert_eq!(
            r["effect"]["kind"],
            if committed {
                "apply_index"
            } else {
                "query_receipt"
            }
        );
        assert_eq!(r["view"]["phase"], "cancelled");
    }
}

#[test]
fn an_exact_late_index_receipt_finishes_a_source_even_after_the_command_limit() {
    let mut r = prepare(&ack(&prepare(&ack(&prepare(&ingested())))));
    let known = receipt(&r);
    let a = auth(&r);
    let mut last = r["effect"].clone();
    loop {
        r = send(
            &r,
            json!({"type":"effect_failed","effectId":last["id"],"error":"unknown"}),
        );
        r = op(&r, "source_restore", None, a.clone(), 20)["result"].clone();
        if r["state"]["pending"].is_null() {
            break;
        }
        r = prepare(&r);
        r = send(
            &r,
            json!({"type":"receipt_absent","effectId":r["effect"]["id"]}),
        );
        r = send(&r, json!({"type":"retry"}));
        if r["state"]["pending"].is_null() {
            break;
        }
        r = prepare(&r);
        last = r["effect"].clone();
    }
    assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
    r = send(
        &r,
        json!({"type":"receipt","effectId":last["id"],"receipt":known}),
    );
    assert_eq!(r["view"]["phase"], "complete", "{r}");
    assert_eq!(r["view"]["indexed"], true);
    assert_eq!(r["view"]["recoveryRequired"], false);
}

#[test]
fn original_source_transaction_and_index_are_three_distinct_receipted_stages() {
    let r = ingested();
    assert_eq!(r["state"]["pending"]["kind"], "stage_original");
    assert_eq!(r["view"]["saved"], false);
    let r = ack(&prepare(&r));
    assert_eq!(r["state"]["pending"]["kind"], "commit_source");
    assert_eq!(r["view"]["saved"], false);
    let r = ack(&prepare(&r));
    assert_eq!(r["view"]["saved"], true);
    assert_eq!(r["view"]["indexed"], false);
    assert_eq!(r["state"]["pending"]["kind"], "apply_index");
    let r = ack(&prepare(&r));
    assert_eq!(r["view"]["indexed"], true);
    assert_eq!(r["view"]["phase"], "complete");
    assert!(r["state"]["pending"].is_null());
}
#[test]
fn receipts_must_match_actual_hashes_and_a_prepared_effect_is_not_executable_twice() {
    let r = prepare(&ingested());
    let repeated = prepare(&r);
    assert!(repeated["effect"].is_null());
    let mut receipt = receipt(&r);
    receipt["sha256"] = json!("0".repeat(64));
    let rejected = op(
        &r,
        "source_advance",
        Some(json!({"type":"receipt","effectId":r["state"]["pending"]["id"],"receipt":receipt})),
        auth(&r),
        20,
    );
    assert_eq!(rejected["ok"], false);
}
#[test]
fn restart_reconciles_an_unknown_write_and_never_replays_it_automatically() {
    let r = prepare(&ingested());
    let old = r["state"]["pending"].clone();
    let r = op(&r, "source_restore", None, auth(&r), 20);
    assert_eq!(r["ok"], true, "{r}");
    let r = &r["result"];
    assert_eq!(r["state"]["pending"]["kind"], "query_receipt");
    assert_eq!(r["state"]["pending"]["targetId"], old["id"]);
    let r = prepare(r);
    let r = send(
        &r,
        json!({"type":"receipt_absent","effectId":r["state"]["pending"]["id"]}),
    );
    assert!(r["state"]["pending"].is_null());
    assert_eq!(r["view"]["canRetry"], true);
    let r = send(&r, json!({"type":"retry"}));
    assert_eq!(r["state"]["pending"]["kind"], "stage_original");
    assert_eq!(
        r["state"]["pending"]["idempotencyKey"],
        old["idempotencyKey"]
    );
}
#[test]
fn a_reconciled_commit_preserves_saved_state_and_runs_only_the_missing_index() {
    let r = prepare(&ack(&prepare(&ingested())));
    let known = receipt(&r);
    let r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
    let r = prepare(&r);
    let r = send(
        &r,
        json!({"type":"receipt_found","effectId":r["state"]["pending"]["id"],"receipt":known}),
    );
    assert_eq!(r["view"]["saved"], true);
    assert_eq!(r["state"]["pending"]["kind"], "apply_index");
}
#[test]
fn cancellation_and_expiry_preserve_committed_original_without_publishing_a_false_complete() {
    let r = ack(&prepare(&ack(&prepare(&ingested()))));
    let r = send(&r, json!({"type":"cancel"}));
    assert_eq!(r["view"]["saved"], true);
    assert_eq!(r["view"]["indexed"], false);
    assert_eq!(r["view"]["phase"], "cancelled");
    assert!(r["state"]["pending"].is_null());
    let r = ingested();
    let r = op(&r, "source_prepare_effect", None, auth(&r), 1000);
    assert_eq!(r["result"]["view"]["phase"], "expired");
    assert!(r["result"]["effect"].is_null());
}
#[test]
fn corrections_commit_source_and_invalidation_outbox_together_without_restaging_original() {
    let r = begin(
        json!({"type":"correct_text","source":source(),"body":"user correction","recordedAtMs":1100}),
    );
    assert_eq!(r["state"]["pending"]["kind"], "commit_source");
    assert_eq!(r["state"]["source"]["rowRevision"], 2);
    assert_eq!(r["state"]["source"]["contentRevision"], 1);
    assert_eq!(r["state"]["source"]["content"]["body"], "synthetic secret");
    assert_eq!(
        r["state"]["source"]["correction"]["body"],
        "user correction"
    );
    assert_eq!(
        r["state"]["pending"]["outbox"]["invalidateThroughRowRevision"],
        1
    );
}
#[test]
fn deletion_retains_only_a_tombstone_and_requires_real_purge_receipt() {
    let r = begin(json!({"type":"delete","source":source(),"recordedAtMs":1100}));
    assert!(
        !serde_json::to_string(&r)
            .unwrap()
            .contains("synthetic secret")
    );
    assert_eq!(r["state"]["source"]["sourceEpoch"], 2);
    let r = ack(&prepare(&r));
    assert_eq!(r["state"]["pending"]["removeOriginal"], true);
    assert_eq!(r["view"]["purged"], false);
    let r = ack(&prepare(&r));
    assert_eq!(r["view"]["purged"], true);
    assert_eq!(r["view"]["phase"], "complete");
}
#[test]
fn stale_authority_and_a_changed_clock_domain_stop_unclaimed_writes() {
    let r = ingested();
    let mut a = auth(&r);
    a["rowRevision"] = json!(9);
    let v = op(&r, "source_prepare_effect", None, a, 20);
    assert_eq!(v["result"]["view"]["phase"], "invalidated");
    assert!(v["result"]["effect"].is_null());
    let q = json!({"schemaVersion":1,"operation":"source_restore","state":r["state"],"expectedRevision":r["state"]["revision"],"nowMs":1,"clockDomain":"newclock","authority":auth(&r)});
    let r = call(q);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["view"]["phase"], "expired");
    assert!(r["result"]["effect"].is_null());
}
#[test]
fn serialized_effect_payloads_cannot_diverge_from_the_source_and_atomic_outbox() {
    let r = ack(&prepare(&ingested()));
    for field in ["sourceJson", "outboxJson", "sourceSha256", "outboxSha256"] {
        let mut corrupted = r.clone();
        corrupted["state"]["pending"][field] = json!("wrong");
        let effect = corrupted["state"]["pending"].clone();
        corrupted["state"]["outbox"][1]["effect"] = effect;
        assert_eq!(
            op(
                &corrupted,
                "source_prepare_effect",
                None,
                auth(&corrupted),
                20
            )["ok"],
            false,
            "{field}"
        );
    }
}
#[test]
fn a_late_success_after_cancel_records_the_write_but_emits_no_new_index() {
    let r = prepare(&ack(&prepare(&ingested())));
    let effect = r["state"]["pending"].clone();
    let known = receipt(&r);
    let r = send(&r, json!({"type":"cancel"}));
    let r = send(
        &r,
        json!({"type":"receipt","effectId":effect["id"],"receipt":known}),
    );
    assert_eq!(r["view"]["saved"], true);
    assert_eq!(r["view"]["phase"], "cancelled");
    assert!(r["state"]["pending"].is_null());
}
#[test]
fn a_failed_receipt_query_remains_recoverable_as_a_read_and_does_not_repeat_the_write() {
    let r = prepare(&ingested());
    let r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
    let r = prepare(&r);
    let r = send(
        &r,
        json!({"type":"effect_failed","effectId":r["state"]["pending"]["id"],"error":"unknown"}),
    );
    assert_eq!(r["view"]["phase"], "paused");
    let r = op(&r, "source_restore", None, auth(&r), 20);
    assert_eq!(r["result"]["state"]["pending"]["kind"], "query_receipt");
}
#[test]
fn a_crash_during_a_receipt_read_issues_a_fresh_read_instead_of_stalling_forever() {
    let r = prepare(&ingested());
    let r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
    let r = prepare(&r);
    let query = r["state"]["pending"].clone();
    let r = op(&r, "source_restore", None, auth(&r), 20);
    assert_eq!(r["ok"], true, "{r}");
    let next = &r["result"]["state"]["pending"];
    assert_eq!(next["kind"], "query_receipt");
    assert_ne!(next["id"], query["id"]);
    assert_eq!(next["targetKey"], query["targetKey"]);
}
#[test]
fn hiding_a_source_with_a_missing_original_still_preserves_that_original_status() {
    let mut s = source();
    s["status"] = json!("origin_missing");
    s["original"]["availability"] = json!("missing");
    s["original"]["handle"] = Value::Null;
    let r = call(
        json!({"schemaVersion":1,"operation":"source_begin","spec":{"runId":"run1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"mutation":{"type":"set_hidden","source":s,"hidden":true,"recordedAtMs":1100}}}),
    );
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(
        r["result"]["state"]["source"]["original"]["availability"],
        "missing"
    );
}
#[test]
fn a_completed_source_is_withheld_when_a_later_authority_snapshot_has_a_new_revision() {
    let r = ack(&prepare(&ack(&prepare(&ack(&prepare(&ingested()))))));
    let mut a = auth(&r);
    a["rowRevision"] = json!(9);
    let r = op(&r, "source_advance", Some(json!({"type":"tick"})), a, 20);
    assert_eq!(r["result"]["view"]["phase"], "invalidated");
    assert_eq!(r["result"]["view"]["indexed"], false);
}
#[test]
fn deleting_a_source_cannot_claim_purge_completion_with_only_an_index_receipt() {
    let r = begin(json!({"type":"delete","source":source(),"recordedAtMs":1100}));
    let r = prepare(&ack(&prepare(&r)));
    let receipt = json!({"kind":"index_applied","projectionSha256":r["state"]["pending"]["projectionSha256"],"version":r["state"]["version"],"receiptId":"partial","purgedScopes":[]});
    let r = op(
        &r,
        "source_advance",
        Some(json!({"type":"receipt","effectId":r["state"]["pending"]["id"],"receipt":receipt})),
        auth(&r),
        20,
    );
    assert_eq!(r["error"]["code"], "original_mismatch", "{r}");
}
#[test]
fn idempotency_keys_cannot_collide_when_opaque_ids_contain_delimiters() {
    let mut a = source();
    a["id"] = json!("s1:2");
    let a = begin(json!({"type":"ingest","source":a}));
    let mut b = source();
    b["id"] = json!("2");
    let b = call(
        json!({"schemaVersion":1,"operation":"source_begin","spec":{"runId":"run1:s1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"mutation":{"type":"ingest","source":b}}}),
    );
    assert_eq!(b["ok"], true, "{b}");
    assert_ne!(
        a["state"]["pending"]["idempotencyKey"],
        b["result"]["state"]["pending"]["idempotencyKey"]
    );
}
#[test]
fn an_index_receipt_hash_is_over_exact_bytes_that_every_host_can_persist() {
    let r = ack(&prepare(&ack(&prepare(&ingested()))));
    let e = &r["state"]["pending"];
    let bytes = e["projectionJson"]
        .as_str()
        .expect("host must receive exact index bytes");
    assert_eq!(
        serde_json::from_str::<Value>(bytes).unwrap(),
        e["projection"]
    );
    assert_eq!(
        memoed_core::content::sha256(bytes.as_bytes()),
        e["projectionSha256"].as_str().unwrap()
    );
}
#[test]
fn a_corrupted_base_revision_cannot_turn_a_correction_into_a_canonical_rollback() {
    let mut r = begin(
        json!({"type":"correct_text","source":source(),"body":"corrected","recordedAtMs":1100}),
    );
    r["state"]["baseVersion"]["rowRevision"] = json!(9);
    r["state"]["pending"]["baseVersion"]["rowRevision"] = json!(9);
    r["state"]["outbox"][0]["effect"] = r["state"]["pending"].clone();
    r["state"]["pending"]["outbox"]["invalidateThroughRowRevision"] = json!(9);
    // Keep all serialized copies coherent; a version-chain check must still reject it.
    let encoded = r["state"]["pending"]["outboxJson"]
        .as_str()
        .unwrap()
        .replace(
            "\"invalidateThroughRowRevision\":1",
            "\"invalidateThroughRowRevision\":9",
        );
    r["state"]["pending"]["outboxJson"] = json!(encoded);
    r["state"]["pending"]["outboxSha256"] = json!(memoed_core::content::sha256(encoded.as_bytes()));
    r["state"]["outbox"][0]["effect"] = r["state"]["pending"].clone();
    assert_eq!(
        op(&r, "source_prepare_effect", None, auth(&r), 20)["ok"],
        false
    );
}

// The Store has committed the new row even when its ACK was lost. Its fresh
// authority must not make the outstanding commit impossible to reconcile.
fn current_store_auth(r: &Value) -> Value {
    let s = &r["state"];
    let v = &s["version"];
    json!({"ownerId":"owner1","sourceId":"s1","rowRevision":v["rowRevision"],"contentRevision":v["contentRevision"],"sourceEpoch":v["sourceEpoch"],"deleted":matches!(s["source"]["status"].as_str(),Some("deleted"|"access_revoked")),"observedAtMs":20})
}
#[test]
fn receipt_absence_does_not_discard_a_later_exact_owned_commit() {
    for retry_first in [false, true] {
        let mut r = prepare(&ack(&prepare(&ingested())));
        let original = r["state"]["pending"].clone();
        let known = receipt(&r);
        r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
        r = prepare(&r);
        r = send(
            &r,
            json!({"type":"receipt_absent","effectId":r["state"]["pending"]["id"]}),
        );
        if retry_first {
            r = send(&r, json!({"type":"retry"}));
            r = prepare(&r);
        }
        let out = op(
            &r,
            "source_advance",
            Some(json!({"type":"receipt","effectId":original["id"],"receipt":known})),
            current_store_auth(&r),
            20,
        );
        assert_eq!(out["ok"], true, "retry={retry_first}: {out}");
        r = out["result"].clone();
        assert_eq!(r["view"]["saved"], true);
        assert_eq!(r["state"]["pending"]["kind"], "apply_index");
        r = ack(&prepare(&r));
        assert_eq!(r["view"]["indexed"], true);
    }
}

#[test]
fn tombstone_purge_remains_recoverable_after_cancel_or_deadline() {
    for kind in ["delete", "revoke"] {
        for cancelled in [false, true] {
            for lost_commit_ack in [false, true] {
                let mut r = prepare(&begin(
                    json!({"type":kind,"source":source(),"recordedAtMs":1100}),
                ));
                let known = receipt(&r);
                if !lost_commit_ack {
                    r = ack(&r);
                }
                let now = if cancelled { 20 } else { 1000 };
                let mut a = current_store_auth(&r);
                a["observedAtMs"] = json!(now);
                r = if cancelled {
                    op(
                        &r,
                        "source_advance",
                        Some(json!({"type":"cancel"})),
                        a.clone(),
                        now,
                    )
                } else {
                    op(&r, "source_restore", None, a.clone(), now)
                }["result"]
                    .clone();
                assert_eq!(
                    r["view"]["phase"],
                    if cancelled { "cancelled" } else { "expired" }
                );
                let out = op(&r, "source_restore", None, a.clone(), now);
                assert_eq!(out["ok"], true, "{out}");
                r = out["result"].clone();
                let out = op(&r, "source_prepare_effect", None, a.clone(), now);
                assert_eq!(out["ok"], true, "{out}");
                r = out["result"].clone();
                if lost_commit_ack {
                    assert_eq!(r["effect"]["kind"], "query_receipt", "{r}");
                    let out = op(
                        &r,
                        "source_advance",
                        Some(
                            json!({"type":"receipt_found","effectId":r["effect"]["id"],"receipt":known}),
                        ),
                        a.clone(),
                        now,
                    );
                    assert_eq!(out["ok"], true, "{out}");
                    r = out["result"].clone();
                    r = op(&r, "source_prepare_effect", None, a.clone(), now)["result"].clone();
                }
                assert_eq!(
                    r["effect"]["kind"], "apply_index",
                    "{kind}/cancel={cancelled}/lost={lost_commit_ack}: {r}"
                );
                assert_eq!(r["effect"]["removeOriginal"], true);
                let out = op(
                    &r,
                    "source_advance",
                    Some(
                        json!({"type":"receipt","effectId":r["effect"]["id"],"receipt":receipt(&r)}),
                    ),
                    a,
                    now,
                );
                assert_eq!(out["ok"], true, "{out}");
                assert_eq!(out["result"]["view"]["purged"], true);
                assert_eq!(
                    out["result"]["view"]["phase"],
                    if cancelled { "cancelled" } else { "expired" }
                );
            }
        }
    }
}
#[test]
fn a_terminal_tombstone_at_the_command_cap_keeps_its_phase_after_restore_and_late_purge() {
    for kind in ["delete", "revoke"] {
        for cancelled in [false, true] {
            let mut r = prepare(&ack(&prepare(&begin(
                json!({"type":kind,"source":source(),"recordedAtMs":1100}),
            ))));
            let index_id = r["effect"]["id"].clone();
            let index_receipt = receipt(&r);
            r = send(
                &r,
                json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"}),
            );
            for _ in 0..24 {
                if r["state"]["outbox"].as_array().unwrap().len() == 24 {
                    break;
                }
                r = prepare(&send(&r, json!({"type":"retry"})));
                if r["state"]["outbox"].as_array().unwrap().len() < 24 {
                    r = send(
                        &r,
                        json!({"type":"effect_failed","effectId":r["effect"]["id"],"error":"unknown"}),
                    );
                }
            }
            assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
            let now = if cancelled { 20 } else { 1000 };
            let mut a = auth(&r);
            a["observedAtMs"] = json!(now);
            let phase = if cancelled { "cancelled" } else { "expired" };
            let out = if cancelled {
                op(
                    &r,
                    "source_advance",
                    Some(json!({"type":"cancel"})),
                    a.clone(),
                    now,
                )
            } else {
                op(&r, "source_restore", None, a.clone(), now)
            };
            assert_eq!(out["ok"], true, "{out}");
            r = out["result"].clone();
            assert_eq!(r["view"]["phase"], phase);
            let out = op(&r, "source_restore", None, a.clone(), now);
            assert_eq!(out["ok"], true, "{out}");
            r = out["result"].clone();
            assert_eq!(r["view"]["phase"], phase, "{kind}: {r}");
            assert_eq!(r["state"]["outbox"].as_array().unwrap().len(), 24);
            assert_eq!(r["view"]["recoveryRequired"], true);
            assert!(r["state"]["pending"].is_null());
            let out = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt","effectId":index_id,"receipt":index_receipt})),
                a,
                now,
            );
            assert_eq!(out["ok"], true, "{out}");
            assert_eq!(out["result"]["view"]["phase"], phase);
            assert_eq!(out["result"]["view"]["purged"], true);
            assert_eq!(out["result"]["view"]["recoveryRequired"], false);
        }
    }
}
#[test]
fn stopping_after_receipt_absence_keeps_the_tombstone_reconciliation_identity() {
    for kind in ["delete", "revoke"] {
        for cancelled in [false, true] {
            let mut r = prepare(&begin(
                json!({"type":kind,"source":source(),"recordedAtMs":1100}),
            ));
            let known = receipt(&r);
            r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
            r = prepare(&r);
            r = send(
                &r,
                json!({"type":"receipt_absent","effectId":r["effect"]["id"]}),
            );
            let now = if cancelled { 20 } else { 1000 };
            let mut base = auth(&r);
            base["observedAtMs"] = json!(now);
            r = op(
                &r,
                if cancelled {
                    "source_advance"
                } else {
                    "source_restore"
                },
                if cancelled {
                    Some(json!({"type":"cancel"}))
                } else {
                    None
                },
                base,
                now,
            )["result"]
                .clone();
            assert_eq!(r["view"]["recoveryRequired"], true, "{r}");
            let mut current = current_store_auth(&r);
            current["observedAtMs"] = json!(now);
            r = op(&r, "source_restore", None, current.clone(), now)["result"].clone();
            r = op(&r, "source_prepare_effect", None, current.clone(), now)["result"].clone();
            assert!(
                r["effect"].is_null(),
                "restore must retain the retry intent: {r}"
            );
            r = op(
                &r,
                "source_advance",
                Some(json!({"type":"retry"})),
                current.clone(),
                now,
            )["result"]
                .clone();
            r = op(&r, "source_prepare_effect", None, current.clone(), now)["result"].clone();
            assert_eq!(r["effect"]["kind"], "query_receipt", "{r}");
            r = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt_found","effectId":r["effect"]["id"],"receipt":known})),
                current.clone(),
                now,
            )["result"]
                .clone();
            r = op(&r, "source_prepare_effect", None, current.clone(), now)["result"].clone();
            assert_eq!(r["effect"]["kind"], "apply_index", "{r}");
            let out = op(
                &r,
                "source_advance",
                Some(json!({"type":"receipt","effectId":r["effect"]["id"],"receipt":receipt(&r)})),
                current,
                now,
            );
            assert_eq!(out["ok"], true, "{out}");
            assert_eq!(out["result"]["view"]["purged"], true);
        }
    }
}
#[test]
fn a_late_receipt_query_cannot_replace_the_next_stage_after_an_exact_ack() {
    for found in [false, true] {
        let mut r = prepare(&ingested());
        let first = r["state"]["pending"].clone();
        let known = receipt(&r);
        r = op(&r, "source_restore", None, auth(&r), 20)["result"].clone();
        r = prepare(&r);
        let query = r["effect"]["id"].clone();
        r = send(
            &r,
            json!({"type":"receipt","effectId":first["id"],"receipt":known}),
        );
        let next = r["state"]["pending"].clone();
        let event = if found {
            json!({"type":"receipt_found","effectId":query,"receipt":known})
        } else {
            json!({"type":"receipt_absent","effectId":query})
        };
        let out = op(&r, "source_advance", Some(event), auth(&r), 20);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["result"]["state"]["pending"], next);
    }
}
#[test]
fn unknown_source_commit_reconciles_against_the_actual_new_store_row() {
    for kind in ["ingest", "correct_text", "delete", "revoke"] {
        let mut mutation = json!({"type":kind,"source":source()});
        if kind != "ingest" {
            mutation["recordedAtMs"] = json!(1100);
        }
        if kind == "correct_text" {
            mutation["body"] = json!("user correction");
        }
        let mut r = begin(mutation);
        if kind == "ingest" {
            r = ack(&prepare(&r));
        }
        r = prepare(&r);
        let known = receipt(&r);
        let id = r["state"]["pending"]["id"].clone();
        let a = current_store_auth(&r);
        let out = op(
            &r,
            "source_advance",
            Some(json!({"type":"effect_failed","effectId":id,"error":"unknown"})),
            a.clone(),
            20,
        );
        assert_eq!(out["ok"], true, "{out}");
        r = out["result"].clone();
        let out = op(
            &r,
            "source_advance",
            Some(json!({"type":"tick"})),
            a.clone(),
            20,
        );
        assert_eq!(out["result"]["view"]["phase"], "paused", "{kind}: {out}");
        r = out["result"].clone();
        let out = op(&r, "source_restore", None, a.clone(), 20);
        r = out["result"].clone();
        assert_eq!(
            r["state"]["pending"]["kind"], "query_receipt",
            "{kind}: {r}"
        );
        r = op(&r, "source_prepare_effect", None, a.clone(), 20)["result"].clone();
        let out = op(
            &r,
            "source_advance",
            Some(
                json!({"type":"receipt_found","effectId":r["state"]["pending"]["id"],"receipt":known}),
            ),
            a.clone(),
            20,
        );
        assert_eq!(out["ok"], true, "{kind}: {out}");
        r = out["result"].clone();
        assert_eq!(r["view"]["saved"], true);
        assert_eq!(r["state"]["pending"]["kind"], "apply_index");
        r = ack(&prepare(&r));
        assert_eq!(r["view"]["phase"], "complete");
        assert_eq!(r["view"]["indexed"], true);
        if kind == "delete" || kind == "revoke" {
            assert_eq!(r["view"]["purged"], true);
        }
        assert_eq!(
            r["state"]["outbox"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| c["effect"]["kind"] == "commit_source")
                .count(),
            1
        );
    }
}
#[test]
fn late_exact_original_or_index_receipt_resumes_a_paused_source_without_replay() {
    for stage in ["stage_original", "apply_index"] {
        let mut r = ingested();
        if stage == "apply_index" {
            r = ack(&prepare(&ack(&prepare(&r))));
        }
        r = prepare(&r);
        assert_eq!(r["state"]["pending"]["kind"], stage);
        let known = receipt(&r);
        let id = r["state"]["pending"]["id"].clone();
        r = send(
            &r,
            json!({"type":"effect_failed","effectId":id,"error":"unknown"}),
        );
        assert_eq!(r["view"]["phase"], "paused");
        r = send(&r, json!({"type":"receipt","effectId":id,"receipt":known}));
        assert!(r["state"]["uncertain"].is_null());
        if stage == "stage_original" {
            assert_eq!(r["view"]["phase"], "running");
            assert_eq!(r["state"]["pending"]["kind"], "commit_source");
        } else {
            assert_eq!(r["view"]["phase"], "complete");
            assert_eq!(r["view"]["indexed"], true);
        }
        assert_eq!(
            r["state"]["outbox"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| c["effect"]["kind"] == stage)
                .count(),
            1
        );
    }
}
