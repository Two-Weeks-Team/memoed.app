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

// Reviewed export and OS mail handoff (M3-04). Synthetic sources only; no OS
// route, mail client or network is exercised by these checks.
use memoed_core::sources::{
    ExportPlan, ExportPlanRequest, ExportRetentionInput, HandoffObservation, check_export_handoff,
    export_copy_retention, export_handoff_plan,
};
const COPY_SHA: &str = "abababababababababababababababababababababababababababababababab";
fn cases() -> Value {
    serde_json::from_str(include_str!(
        "../../../packages/export/tests/handoff-cases.json"
    ))
    .unwrap()
}
fn raw(request: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
fn photo() -> Value {
    json!({"schemaVersion":1,"id":"photo-synthetic","ownerId":"owner-synthetic","kind":"photo","origin":"own_capture","isSample":true,"status":"active","uploadStatus":"pending","rowRevision":1,"contentRevision":1,"sourceEpoch":1,"original":{"sha256":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","bytes":4096,"availability":"local","handle":"photo-original"},"content":null,"correction":null,"sourceDeclaredAt":null,"firstObservedAtMs":1794690000000i64,"recordedAtMs":1794691000000i64})
}
fn export_intent(with_attachment: bool, redact: bool) -> Value {
    let note = json!({"rowRevision":1,"contentRevision":1,"sourceEpoch":3});
    let redactions = if redact {
        json!([{"startByte":7,"endByte":13}])
    } else {
        json!([])
    };
    json!({"ownerId":"owner-synthetic","purpose":"share","selections":[
        {"sourceId":"source-synthetic","version":note,"excerpt":{"range":{"startByte":0,"endByte":27},"redactions":redactions},"includeOriginal":false},
        {"sourceId":"photo-synthetic","version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":1},"excerpt":null,"includeOriginal":with_attachment}],
        "collections":[{"id":"collection1","body":"검토한 준비 메모\n두 번째 줄","sources":[{"sourceId":"source-synthetic","version":note}]}]})
}
fn export_spec(intent: Value, reviewed: Value) -> Value {
    json!({"runId":"export1","clockDomain":"clock1","startedAtMs":10,"stopAtMs":1000,"consentEpoch":1,"intent":intent,"sources":[source(),photo()],"reviewedSha256":reviewed})
}
fn grant(r: &Value, combo: &Value) -> Value {
    json!({"ownerId":"owner-synthetic","scopeDigest":r["state"]["preview"]["payloadSha256"],"consentEpoch":1,"sourceVersions":r["state"]["preview"]["payload"]["sources"],"sync":combo["sync"],"share":combo["share"],"cloudAi":combo["cloudAi"],"revoked":false,"observedAtMs":20,"serverSequence":0})
}
fn step(r: &Value, name: &str, event: Option<Value>, a: &Value, now: u64) -> Value {
    let mut q = json!({"schemaVersion":1,"operation":name,"state":r["state"],"expectedRevision":r["state"]["revision"],"nowMs":now,"clockDomain":"clock1","authority":a});
    if let Some(e) = event {
        q["event"] = e;
    }
    let out = raw(q);
    assert_eq!(out["ok"], true, "{name}: {out}");
    out["result"].clone()
}
/// preview -> begin -> prepare_effect -> advance until the Share dispatch is claimed.
fn export_flow(combo: &Value, with_attachment: bool, copy_sha: &str) -> (Value, Value) {
    let begun = raw(
        json!({"schemaVersion":1,"operation":"source_transfer_begin","spec":export_spec(export_intent(with_attachment,true),Value::Null)}),
    );
    assert_eq!(begun["ok"], true, "{begun}");
    let mut r = begun["result"].clone();
    if with_attachment {
        let a = grant(&r, combo);
        r = step(&r, "source_transfer_prepare_effect", None, &a, 20);
        let e = r["effect"].clone();
        assert_eq!(e["kind"], "prepare_original_copy", "{r}");
        assert_eq!(e["removeMetadata"], true);
        let copy = json!({"source":e["source"],"originalSha256":e["originalSha256"],"sha256":copy_sha,"bytes":2048,"mime":"image/png","metadataPolicy":"memoed-export@1","handle":"owned-photo-copy"});
        r = step(
            &r,
            "source_transfer_advance",
            Some(json!({"type":"original_copy_prepared","effectId":e["id"],"copy":copy})),
            &a,
            20,
        );
    }
    let a = grant(&r, combo);
    let reviewed =
        json!({"type":"reviewed","payloadSha256":r["state"]["preview"]["payloadSha256"]});
    r = step(&r, "source_transfer_advance", Some(reviewed), &a, 20);
    r = step(&r, "source_transfer_prepare_effect", None, &a, 20);
    (r, a)
}
fn plan_for(dispatch: &Value, routes: &Value) -> Result<ExportPlan, Value> {
    let request: ExportPlanRequest = serde_json::from_value(
        json!({"dispatch":dispatch,"subject":"준비 메모 공유 & 검토","routes":routes}),
    )
    .unwrap();
    export_handoff_plan(request).map_err(|e| serde_json::to_value(e.code).unwrap())
}
fn observation(plan: &Value, case: &Value) -> Value {
    let all: Vec<Value> = plan["attachments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| json!({"handle":a["handle"],"sha256":a["sha256"],"bytes":a["bytes"]}))
        .collect();
    let attachments = match case["attachments"].as_str().unwrap() {
        "all" => json!(all),
        "none" => json!([]),
        "tampered" => {
            let mut t = all.clone();
            t[0]["bytes"] = json!(t[0]["bytes"].as_u64().unwrap() + 1);
            json!(t)
        }
        "foreign" => {
            let mut t = all.clone();
            t[0]["handle"] = json!("foreign-copy");
            json!(t)
        }
        other => panic!("{other}"),
    };
    let body = if case["body"] == "tampered" {
        json!("0".repeat(64))
    } else {
        plan["bodySha256"].clone()
    };
    let late = case["observedAt"] == "after_stop";
    json!({"exportId":plan["exportId"],"payloadSha256":plan["payloadSha256"],"route":case["route"],"attempt":case.get("attempt").cloned().unwrap_or(json!(1)),"bodySha256":body,"bodyBytes":plan["bodyBytes"],"attachments":attachments,"outcome":case["outcome"],"observedAtMs":if late {plan["stopAtMs"].clone()} else {json!(30)}})
}

#[test]
fn export_handoff_matrix_runs_every_case_under_all_eight_purpose_combinations() {
    let cases = cases();
    let mut exercised = 0;
    let mut share_digests = std::collections::BTreeSet::new();
    for combo in cases["purposeCombinations"].as_array().unwrap() {
        for case in cases["observationCases"].as_array().unwrap() {
            let id = format!("{combo} {}", case["id"]);
            let with_attachment = case
                .get("withAttachment")
                .is_none_or(|v| v.as_bool().unwrap());
            let (r, a) = export_flow(combo, with_attachment, COPY_SHA);
            if combo["share"] == false {
                // Sync or Cloud AI permission never opens an external export.
                assert!(r["effect"].is_null(), "{id}: {r}");
                assert_eq!(r["state"]["phase"], "awaiting_consent", "{id}");
                assert_eq!(r["state"]["dispatched"], false, "{id}");
                exercised += 1;
                continue;
            }
            let dispatch = r["effect"].clone();
            assert_eq!(dispatch["kind"], "dispatch_transfer", "{id}: {r}");
            assert_eq!(dispatch["purpose"], "share", "{id}");
            if with_attachment {
                share_digests.insert(dispatch["payloadSha256"].as_str().unwrap().to_owned());
            }
            let routes = case
                .get("routes")
                .cloned()
                .unwrap_or(cases["defaultRoutes"].clone());
            let plan = serde_json::to_value(plan_for(&dispatch, &routes).unwrap()).unwrap();
            // EMAIL-01: the reviewed redacted bytes and only the selected copy leave.
            let body = plan["bodyText"].as_str().unwrap();
            assert!(
                body.contains("[redacted]") && !body.contains("참고"),
                "{id}"
            );
            assert_eq!(plan["bodyBytes"].as_u64().unwrap() as usize, body.len());
            assert_eq!(plan["sendsAutomatically"], false);
            let handles: Vec<&str> = plan["attachments"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| a["handle"].as_str().unwrap())
                .collect();
            assert_eq!(
                handles,
                if with_attachment {
                    vec!["owned-photo-copy"]
                } else {
                    vec![]
                },
                "{id}"
            );
            if with_attachment {
                assert_eq!(plan["attachments"][0]["sha256"], COPY_SHA);
                assert_ne!(
                    plan["attachments"][0]["sha256"],
                    photo()["original"]["sha256"]
                );
            }
            let checked = check_export_handoff(
                &serde_json::from_value(plan.clone()).unwrap(),
                serde_json::from_value::<HandoffObservation>(observation(&plan, case)).unwrap(),
            );
            let expect = &case["expect"];
            if let Some(code) = expect.get("error") {
                assert_eq!(
                    &serde_json::to_value(checked.unwrap_err().code).unwrap(),
                    code,
                    "{id}"
                );
                exercised += 1;
                continue;
            }
            let verdict = serde_json::to_value(checked.unwrap()).unwrap();
            assert_eq!(verdict["status"], expect["status"], "{id}: {verdict}");
            assert_eq!(
                verdict["needsFileFallback"], expect["needsFileFallback"],
                "{id}"
            );
            assert_eq!(verdict["deliveryConfirmed"], false, "{id}");
            assert_eq!(
                verdict["late"],
                expect.get("late").cloned().unwrap_or(json!(false)),
                "{id}"
            );
            let now = if verdict["late"] == true { 1000 } else { 30 };
            let after = if verdict["flowEvent"].is_null() {
                r.clone()
            } else {
                step(
                    &r,
                    "source_transfer_advance",
                    Some(verdict["flowEvent"].clone()),
                    &a,
                    now,
                )
            };
            assert_eq!(
                after["state"]["phase"], expect["flowPhase"],
                "{id}: {after}"
            );
            assert_eq!(after["view"]["delivered"], false, "{id}");
            assert_eq!(after["view"]["canRetry"], false, "{id}");
            if let Some(current) = expect.get("current") {
                assert_eq!(&after["view"]["current"], current, "{id}");
            }
            if expect["flowPhase"] == "handed_off" {
                assert_eq!(
                    after["state"]["reason"], "os_handoff_delivery_unconfirmed",
                    "{id}"
                );
            }
            exercised += 1;
        }
    }
    assert_eq!(
        share_digests.len(),
        1,
        "Sync/Cloud AI flags must not widen the export"
    );
    assert_eq!(
        exercised,
        cases["expectedCoreCombinationCases"].as_u64().unwrap()
    );
}

#[test]
fn export_route_plans_keep_mailto_text_only_and_separate_file_fallback() {
    let full = json!({"sync":true,"cloudAi":true,"share":true});
    for case in cases()["planCases"].as_array().unwrap() {
        let id = &case["id"];
        let with_attachment = case
            .get("withAttachment")
            .is_none_or(|v| v.as_bool().unwrap());
        let (r, _) = export_flow(&full, with_attachment, COPY_SHA);
        let planned = plan_for(&r["effect"], &case["routes"]);
        let expect = &case["expect"];
        if let Some(code) = expect.get("error") {
            assert_eq!(&planned.unwrap_err(), code, "{id}");
            continue;
        }
        let plan = serde_json::to_value(planned.unwrap()).unwrap();
        for key in ["completeRoute", "fallbackRoutes", "reason"] {
            assert_eq!(plan[key], expect[key], "{id} {key}: {plan}");
        }
        for route in plan["routes"].as_array().unwrap() {
            if route["route"] == "mailto_text" {
                let uri = route["mailtoUri"].as_str().unwrap();
                assert!(uri.starts_with("mailto:?subject="), "{uri}");
                assert!(uri.contains("%26") && uri.contains("%0D%0A"), "{uri}");
                assert!(!uri.contains("attach"), "{uri}");
                assert_eq!(route["attachments"], json!([]));
            } else {
                assert!(route["mailtoUri"].is_null());
            }
        }
    }
}

#[test]
fn delivery_send_and_resend_claims_are_not_representable_in_an_os_observation() {
    let cases = cases();
    let (r, _) = export_flow(
        &json!({"sync":false,"cloudAi":false,"share":true}),
        true,
        COPY_SHA,
    );
    let plan =
        serde_json::to_value(plan_for(&r["effect"], &cases["defaultRoutes"]).unwrap()).unwrap();
    let base = observation(
        &plan,
        &json!({"route":"mail_compose","outcome":"completed","attachments":"all"}),
    );
    assert!(serde_json::from_value::<HandoffObservation>(base.clone()).is_ok());
    for case in cases["rejectedObservationPatches"].as_array().unwrap() {
        let mut patched = base.clone();
        for (key, value) in case["patch"].as_object().unwrap() {
            patched[key] = value.clone();
        }
        assert!(
            serde_json::from_value::<HandoffObservation>(patched).is_err(),
            "{}",
            case["id"]
        );
    }
    // A non-Share dispatch can never become an external export plan.
    let mut sync_dispatch = r["effect"].clone();
    sync_dispatch["purpose"] = json!("sync");
    assert_eq!(
        plan_for(&sync_dispatch, &cases["defaultRoutes"]).unwrap_err(),
        "original_mismatch"
    );
    let mut altered = r["effect"].clone();
    altered["payloadJson"] = json!(
        altered["payloadJson"]
            .as_str()
            .unwrap()
            .replace("[redacted]", "참고")
    );
    assert_eq!(
        plan_for(&altered, &cases["defaultRoutes"]).unwrap_err(),
        "original_mismatch"
    );
}

#[test]
fn protected_copy_retention_never_deletes_before_acceptance_or_deadline() {
    for case in cases()["retentionCases"].as_array().unwrap() {
        let input: ExportRetentionInput = serde_json::from_value(case["input"].clone()).unwrap();
        let expect = &case["expect"];
        match export_copy_retention(input) {
            Err(e) => assert_eq!(
                serde_json::to_value(e.code).unwrap(),
                expect["error"],
                "{}",
                case["id"]
            ),
            Ok(decision) => {
                let decision = serde_json::to_value(decision).unwrap();
                assert_eq!(decision["action"], expect["action"], "{}", case["id"]);
                assert_eq!(decision["reason"], expect["reason"], "{}", case["id"]);
                assert_eq!(decision["externalCopiesRecalled"], false);
            }
        }
    }
}

#[test]
fn handed_off_export_keeps_its_copy_until_deadline_then_cleans_without_recall() {
    let combo = json!({"sync":false,"cloudAi":false,"share":true});
    let (r, a) = export_flow(&combo, true, COPY_SHA);
    let dispatch = r["effect"].clone();
    // A second tap on the same reviewed export claims no second dispatch.
    let again = step(&r, "source_transfer_prepare_effect", None, &a, 25);
    assert!(again["effect"].is_null(), "{again}");
    let plan = plan_for(&dispatch, &cases()["defaultRoutes"]).unwrap();
    let plan_json = serde_json::to_value(&plan).unwrap();
    let verdict = check_export_handoff(
        &plan,
        serde_json::from_value(observation(
            &plan_json,
            &json!({"route":"mail_compose","outcome":"ui_opened","attachments":"all"}),
        ))
        .unwrap(),
    )
    .unwrap();
    let event = serde_json::to_value(&verdict.flow_event).unwrap();
    let mut r = step(&again, "source_transfer_advance", Some(event), &a, 40);
    assert_eq!(r["state"]["phase"], "handed_off");
    let retention = |r: &Value, now: u64, readers: bool| {
        serde_json::to_value(
            export_copy_retention(
                serde_json::from_value(json!({"phase":r["state"]["phase"],"hasPreparedCopies":!r["state"]["preparedCopies"].as_array().unwrap().is_empty(),"copyAccepted":false,"activeReaders":readers,"nowMs":now,"retainUntilMs":900})).unwrap(),
            )
            .unwrap(),
        )
        .unwrap()["action"]
            .clone()
    };
    assert_eq!(retention(&r, 40, false), "keep");
    assert_eq!(r["view"]["cleanupRequired"], true);
    assert_eq!(retention(&r, 900, false), "cleanup_now");
    r = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        &a,
        900,
    );
    r = step(&r, "source_transfer_prepare_effect", None, &a, 900);
    let cleanup = r["effect"].clone();
    assert_eq!(cleanup["kind"], "cleanup_prepared_copies", "{r}");
    assert_eq!(cleanup["requireNoActiveReaders"], true);
    r = step(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copy_cleanup_deferred","effectId":cleanup["id"],"activeHandles":["owned-photo-copy"]}),
        ),
        &a,
        901,
    );
    assert_eq!(retention(&r, 901, true), "defer");
    assert_eq!(r["view"]["cleanupRequired"], true);
    r = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        &a,
        902,
    );
    r = step(&r, "source_transfer_prepare_effect", None, &a, 902);
    let cleanup = r["effect"].clone();
    r = step(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copies_cleaned","effectId":cleanup["id"],"removedHandles":["owned-photo-copy"]}),
        ),
        &a,
        903,
    );
    assert_eq!(r["view"]["cleanupRequired"], false, "{r}");
    assert_eq!(r["view"]["delivered"], false);
    assert_eq!(r["state"]["phase"], "handed_off");
}

#[test]
fn changing_redaction_or_attachments_after_review_invalidates_the_reviewed_export() {
    let preview = |intent: Value| {
        let out = call(intent, vec![source(), photo()]);
        assert_eq!(out["ok"], true, "{out}");
        out["result"]["payloadSha256"].clone()
    };
    let unredacted = preview(export_intent(false, false));
    let redacted = preview(export_intent(false, true));
    assert_ne!(unredacted, redacted);
    for (intent, reviewed) in [
        (export_intent(false, true), unredacted.clone()),
        (export_intent(true, true), redacted.clone()),
    ] {
        let begun = raw(
            json!({"schemaVersion":1,"operation":"source_transfer_begin","spec":export_spec(intent,reviewed)}),
        );
        assert_eq!(begun["error"]["code"], "original_mismatch", "{begun}");
    }
    let combo = json!({"sync":false,"cloudAi":false,"share":true});
    let (first, _) = export_flow(&combo, true, COPY_SHA);
    let (replaced, _) = export_flow(
        &combo,
        true,
        "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef",
    );
    assert_ne!(
        first["effect"]["payloadSha256"],
        replaced["effect"]["payloadSha256"]
    );
}

#[test]
fn export_contract_schema_names_exactly_the_core_wire_fields() {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../packages/export/contract.schema.json"
    ))
    .unwrap();
    let combo = json!({"sync":false,"cloudAi":false,"share":true});
    let (r, _) = export_flow(&combo, true, COPY_SHA);
    let plan = plan_for(&r["effect"], &cases()["defaultRoutes"]).unwrap();
    let plan_json = serde_json::to_value(&plan).unwrap();
    let obs = observation(
        &plan_json,
        &json!({"route":"share_sheet","outcome":"target_chosen","attachments":"all"}),
    );
    let verdict = serde_json::to_value(
        check_export_handoff(&plan, serde_json::from_value(obs.clone()).unwrap()).unwrap(),
    )
    .unwrap();
    let retention = serde_json::to_value(
        export_copy_retention(
            serde_json::from_value(cases()["retentionCases"][0]["input"].clone()).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    let keys = |v: &Value| {
        v.as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
    };
    for (name, value) in [
        ("exportPlan", &plan_json),
        ("exportRoutePlan", &plan_json["routes"][0]),
        ("exportAttachment", &plan_json["attachments"][0]),
        ("handoffObservation", &obs),
        ("handoffVerdict", &verdict),
        ("retentionInput", &cases()["retentionCases"][0]["input"]),
        ("retentionDecision", &retention),
    ] {
        let def = &schema["$defs"][name];
        assert_eq!(def["additionalProperties"], false, "{name}");
        let declared = keys(&def["properties"]);
        let required: std::collections::BTreeSet<_> = def["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(keys(value), declared, "{name}");
        assert_eq!(required, declared, "{name}");
    }
}

#[test]
fn real_client_matrix_covers_only_hackathon_surfaces_and_is_not_claimed_as_run() {
    let matrix = &cases()["clientMatrix"];
    assert_eq!(matrix["status"], "NOT_RUN");
    let hosts: Vec<&str> = matrix["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["host"].as_str().unwrap())
        .collect();
    assert_eq!(
        hosts,
        ["ios", "android", "chrome_browser", "chrome_extension"]
    );
    let rows: usize = matrix["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["routes"].as_array().unwrap().len() * h["clients"].as_array().unwrap().len())
        .sum();
    let cells = rows
        * matrix["attachments"].as_array().unwrap().len()
        * matrix["failures"].as_array().unwrap().len();
    assert_eq!(
        cells as u64,
        matrix["expectedClientCases"].as_u64().unwrap()
    );
    let deferred = &matrix["deferredToGtm"];
    assert_eq!(deferred["status"], "GTM_DEFERRED");
    let gtm: Vec<&str> = deferred["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["host"].as_str().unwrap())
        .collect();
    assert_eq!(gtm, ["macos", "windows"]);
}
