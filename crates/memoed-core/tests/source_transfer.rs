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
    ExportHandoffStatus, ExportPlan, ExportPlanReason, ExportPlanRequest, ExportRetentionAction,
    ExportRetentionInput, ExportRetentionReason, HandoffObservation, HandoffRoute,
    HandoffVerdictReason, OsHandoffOutcome, TransferState, check_export_handoff,
    export_copy_retention, export_handoff_plan,
};
const COPY_SHA: &str = "abababababababababababababababababababababababababababababababab";
const SHARE_ONLY: &str = r#"{"sync":false,"cloudAi":false,"share":true}"#;
fn share_only() -> Value {
    serde_json::from_str(SHARE_ONLY).unwrap()
}
fn cases() -> Value {
    serde_json::from_str(include_str!(
        "../../../packages/export/tests/handoff-cases.json"
    ))
    .unwrap()
}
fn raw(request: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
fn sha(text: &str) -> String {
    memoed_core::content::sha256(text.as_bytes())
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
    let out = try_step(r, name, event, a, now);
    assert_eq!(out["ok"], true, "{name}: {out}");
    out["result"].clone()
}
fn try_step(r: &Value, name: &str, event: Option<Value>, a: &Value, now: u64) -> Value {
    let mut q = json!({"schemaVersion":1,"operation":name,"state":r["state"],"expectedRevision":r["state"]["revision"],"nowMs":now,"clockDomain":"clock1","authority":a});
    if let Some(e) = event {
        q["event"] = e;
    }
    raw(q)
}
/// preview -> begin -> prepare_effect -> advance until the Share dispatch is claimed.
fn run_export(spec: Value, combo: &Value, copy_sha: &str) -> (Value, Value) {
    let begun = raw(json!({"schemaVersion":1,"operation":"source_transfer_begin","spec":spec}));
    assert_eq!(begun["ok"], true, "{begun}");
    let mut r = begun["result"].clone();
    while r["state"]["phase"] == "awaiting_original_copy" {
        let a = grant(&r, combo);
        r = step(&r, "source_transfer_prepare_effect", None, &a, 20);
        let e = r["effect"].clone();
        assert_eq!(e["kind"], "prepare_original_copy", "{r}");
        assert_eq!(e["removeMetadata"], true);
        let photo = e["source"]["sourceId"] == "photo-synthetic";
        let copy = json!({"source":e["source"],"originalSha256":e["originalSha256"],
            "sha256":if photo {json!(copy_sha)} else {e["originalSha256"].clone()},
            "bytes":if photo {json!(2048)} else {e["originalBytes"].clone()},
            "mime":if photo {"image/png"} else {"text/plain"},"metadataPolicy":"memoed-export@1",
            "handle":format!("owned-{}-copy", if photo {"photo"} else {"note"})});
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
fn export_flow(combo: &Value, with_attachment: bool, copy_sha: &str) -> (Value, Value) {
    run_export(
        export_spec(export_intent(with_attachment, true), Value::Null),
        combo,
        copy_sha,
    )
}
fn state(r: &Value) -> TransferState {
    serde_json::from_value(r["state"].clone()).unwrap()
}
fn code(e: memoed_core::CoreError) -> Value {
    serde_json::to_value(e.code).unwrap()
}
fn plan_with(r: &Value, subject: &str, routes: &Value) -> Result<ExportPlan, Value> {
    let request: ExportPlanRequest =
        serde_json::from_value(json!({"subject":subject,"routes":routes})).unwrap();
    export_handoff_plan(&state(r), request).map_err(code)
}
fn plan_for(r: &Value, routes: &Value) -> Result<ExportPlan, Value> {
    plan_with(r, "준비 메모 공유 & 검토", routes)
}
fn check(r: &Value, plan: &ExportPlan, observation: Value) -> Result<Value, Value> {
    let observation: HandoffObservation = serde_json::from_value(observation).unwrap();
    check_export_handoff(&state(r), plan, observation)
        .map(|v| serde_json::to_value(v).unwrap())
        .map_err(code)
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
    let bytes = plan["bodyBytes"].as_u64().unwrap() + u64::from(case["body"] == "bytes_off");
    let late = case["observedAt"] == "after_stop";
    json!({"exportId":plan["exportId"],"payloadSha256":plan["payloadSha256"],"route":case["route"],"attempt":case.get("attempt").cloned().unwrap_or(json!(1)),"bodySha256":body,"bodyBytes":bytes,"attachments":attachments,"outcome":case["outcome"],"observedAtMs":if late {plan["stopAtMs"].clone()} else {json!(30)}})
}
fn obs_for(plan: &ExportPlan, route: &str, outcome: &str, attachments: &str) -> Value {
    observation(
        &serde_json::to_value(plan).unwrap(),
        &json!({"route":route,"outcome":outcome,"attachments":attachments}),
    )
}
fn percent_decode(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap();
            out.push(u8::from_str_radix(hex, 16).unwrap());
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap()
}
/// Splits `mailto:?subject=…&body=…` and decodes as a host would (CRLF -> LF).
fn mailto_fields(uri: &str) -> (Option<String>, String) {
    let query = uri.strip_prefix("mailto:?").unwrap();
    let mut subject = None;
    let mut body = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap();
        match key {
            "subject" => subject = Some(percent_decode(value)),
            "body" => body = Some(percent_decode(value).replace("\r\n", "\n")),
            other => panic!("unexpected mailto field {other}"),
        }
    }
    (subject, body.unwrap())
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
                assert_eq!(
                    plan_for(&r, &cases["defaultRoutes"]).unwrap_err(),
                    "invalid_state",
                    "{id}"
                );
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
            let plan = plan_for(&r, &routes).unwrap();
            let plan_json = serde_json::to_value(&plan).unwrap();
            // EMAIL-01: the reviewed redacted bytes and only the selected copy leave.
            assert!(
                plan.body_text.contains("[redacted]") && !plan.body_text.contains("참고"),
                "{id}"
            );
            assert_eq!(plan.body_bytes, plan.body_text.len());
            assert_eq!(plan.body_sha256, sha(&plan.body_text));
            assert!(!plan.sends_automatically);
            let handles: Vec<&str> = plan.attachments.iter().map(|a| a.handle.as_str()).collect();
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
                assert_eq!(plan.attachments[0].sha256, COPY_SHA);
                assert_ne!(plan.attachments[0].sha256, photo()["original"]["sha256"]);
            }
            let checked = check(&r, &plan, observation(&plan_json, case));
            let expect = &case["expect"];
            if let Some(error) = expect.get("error") {
                assert_eq!(&checked.unwrap_err(), error, "{id}");
                exercised += 1;
                continue;
            }
            let verdict = checked.unwrap();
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
        let planned = plan_for(&r, &case["routes"]);
        let expect = &case["expect"];
        if let Some(error) = expect.get("error") {
            assert_eq!(&planned.unwrap_err(), error, "{id}");
            continue;
        }
        let plan = serde_json::to_value(planned.unwrap()).unwrap();
        for key in ["completeRoute", "fallbackRoutes", "reason"] {
            assert_eq!(plan[key], expect[key], "{id} {key}: {plan}");
        }
        for route in plan["routes"].as_array().unwrap() {
            if let Some(usable) = expect
                .get("usable")
                .and_then(|u| u.get(route["route"].as_str().unwrap()))
            {
                assert_eq!(&route["usable"], usable, "{id}");
            }
            if route["route"] == "mailto_text" {
                let uri = route["mailtoUri"].as_str().unwrap();
                assert_eq!(
                    route["mailtoUriBytes"].as_u64().unwrap() as usize,
                    uri.len()
                );
                assert!(uri.starts_with("mailto:?subject="), "{uri}");
                assert!(uri.contains("%26") && uri.contains("%0D%0A"), "{uri}");
                assert!(!uri.contains("attach"), "{uri}");
                assert_eq!(route["attachments"], json!([]));
            } else {
                assert!(route["mailtoUri"].is_null() && route["mailtoUriBytes"].is_null());
                assert_eq!(route["usable"], true);
            }
        }
    }
}

#[test]
fn mailto_round_trip_reproduces_the_hashed_body_and_subject() {
    let body = "첫 줄\r\n둘째 줄\r셋째 ? = # % + & 😀 끝";
    for subject in ["", "질문? a=b #1 50% + & 😀", "plain"] {
        let mut spec = export_spec(export_intent(false, true), Value::Null);
        spec["intent"]["collections"][0]["body"] = json!(body);
        let (r, _) = run_export(spec, &share_only(), COPY_SHA);
        let routes = json!([{"route":"mailto_text","carriesAttachments":false}]);
        let plan = plan_with(&r, subject, &routes).unwrap();
        assert!(!plan.body_text.contains('\r'), "{:?}", plan.body_text);
        assert!(
            plan.body_text
                .starts_with("첫 줄\n둘째 줄\n셋째 ? = # % + & 😀 끝")
        );
        let uri = plan.routes[0].mailto_uri.as_deref().unwrap();
        assert_eq!(plan.routes[0].mailto_uri_bytes, Some(uri.len()));
        assert!(uri.bytes().all(|b| b.is_ascii_graphic()), "{uri}");
        let (decoded_subject, decoded_body) = mailto_fields(uri);
        assert_eq!(
            decoded_subject.as_deref(),
            (!subject.is_empty()).then_some(subject)
        );
        assert_eq!(decoded_body, plan.body_text);
        assert_eq!(sha(&decoded_body), plan.body_sha256);
        assert_eq!(decoded_body.len(), plan.body_bytes);
        // The digest the host computes after decoding is accepted.
        let mut observed = obs_for(&plan, "mailto_text", "ui_opened", "none");
        observed["bodySha256"] = json!(sha(&decoded_body));
        observed["bodyBytes"] = json!(decoded_body.len());
        assert_eq!(
            check(&r, &plan, observed).unwrap()["status"],
            "compose_opened"
        );
    }
}

#[test]
fn export_plans_and_checks_are_bound_to_the_claimed_reviewed_state() {
    let defaults = cases()["defaultRoutes"].clone();
    let (r, _) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &defaults).unwrap();
    // A dispatch whose payload and digest were replaced together is refused.
    let mut forged = r.clone();
    let json = forged["state"]["preview"]["payloadJson"]
        .as_str()
        .unwrap()
        .replace("[redacted]", "참고");
    let dispatch = &mut forged["state"]["outbox"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap()["effect"];
    assert_eq!(dispatch["kind"], "dispatch_transfer");
    dispatch["payloadSha256"] = json!(sha(&json));
    dispatch["payloadJson"] = json!(json);
    assert_eq!(
        plan_for(&forged, &defaults).unwrap_err(),
        "original_mismatch"
    );
    // So is a preview whose JSON and digest no longer match its payload.
    let mut forged = r.clone();
    forged["state"]["preview"]["payloadJson"] = json!(json);
    forged["state"]["preview"]["payloadSha256"] = json!(sha(&json));
    forged["state"]["reviewedSha256"] = json!(sha(&json));
    assert_eq!(
        plan_for(&forged, &defaults).unwrap_err(),
        "original_mismatch"
    );
    // A plan whose body (and its digest) changed after planning is refused.
    for with_digest in [false, true] {
        let mut changed = plan.clone();
        changed.body_text = "다른 본문".into();
        if with_digest {
            changed.body_sha256 = sha(&changed.body_text);
            changed.body_bytes = changed.body_text.len();
        }
        let mut observed = obs_for(&plan, "mail_compose", "ui_opened", "all");
        observed["bodySha256"] = json!(changed.body_sha256);
        observed["bodyBytes"] = json!(changed.body_bytes);
        assert_eq!(
            check(&r, &changed, observed).unwrap_err(),
            "original_mismatch"
        );
    }
    let mut duplicated = plan.clone();
    duplicated.attachments.push(plan.attachments[0].clone());
    assert_eq!(
        check(
            &r,
            &duplicated,
            obs_for(&plan, "mail_compose", "ui_opened", "all")
        )
        .unwrap_err(),
        "original_mismatch"
    );
    // One prepared copy cannot stand in for two reviewed originals.
    let mut intent = export_intent(true, true);
    intent["selections"][0]["includeOriginal"] = json!(true);
    let (two, _) = run_export(export_spec(intent, Value::Null), &share_only(), COPY_SHA);
    assert_eq!(plan_for(&two, &defaults).unwrap().attachments.len(), 2);
    let mut forged = two.clone();
    let mut copies = forged["state"]["preparedCopies"]
        .as_array()
        .unwrap()
        .clone();
    let mut duplicate = copies[0].clone();
    duplicate["handle"] = json!("owned-duplicate-copy");
    copies[1] = duplicate;
    forged["state"]["preparedCopies"] = json!(copies);
    forged["state"]["outbox"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap()["effect"]["attachments"] = json!(copies);
    assert_eq!(
        plan_for(&forged, &defaults).unwrap_err(),
        "original_mismatch"
    );
    // A Sync dispatch can never become an external export plan.
    let mut sync_state = r.clone();
    sync_state["state"]["spec"]["purpose"] = json!("sync");
    assert_eq!(
        plan_for(&sync_state, &defaults).unwrap_err(),
        "invalid_state"
    );
}

#[test]
fn a_fallback_route_after_a_compose_handoff_replays_the_same_receipt() {
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let routes = json!([{"route":"mail_compose","carriesAttachments":false},{"route":"file_save","carriesAttachments":true},{"route":"copy_text","carriesAttachments":false}]);
    let plan = plan_for(&r, &routes).unwrap();
    let first = check(
        &r,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "none"),
    )
    .unwrap();
    assert_eq!(first["needsFileFallback"], true);
    let handed = step(
        &r,
        "source_transfer_advance",
        Some(first["flowEvent"].clone()),
        &a,
        30,
    );
    assert_eq!(handed["state"]["phase"], "handed_off");
    let receipt = handed["state"]["receiptId"].clone();
    // The file export for the attachment is the same handoff fact, replayed.
    let second = check(
        &handed,
        &plan,
        obs_for(&plan, "file_save", "file_saved", "all"),
    )
    .unwrap();
    assert_eq!(second["flowEvent"], first["flowEvent"]);
    let replayed = step(
        &handed,
        "source_transfer_advance",
        Some(second["flowEvent"].clone()),
        &a,
        31,
    );
    assert_eq!(replayed["state"]["phase"], "handed_off");
    assert_eq!(replayed["state"]["receiptId"], receipt);
    // A later cancel or failure on another route never undoes it.
    for outcome in ["cancelled", "failed", "unknown"] {
        let later = check(
            &replayed,
            &plan,
            obs_for(&plan, "copy_text", outcome, "none"),
        )
        .unwrap();
        assert!(later["flowEvent"].is_null(), "{later}");
        assert_eq!(later["reason"], "earlier_handoff_stands");
    }
}

#[test]
fn an_outcome_the_flow_no_longer_awaits_produces_no_flow_event() {
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &cases()["defaultRoutes"]).unwrap();
    // After the deadline the flow already records an unknown outcome.
    let expired = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"tick"})),
        &a,
        1000,
    );
    assert_eq!(expired["state"]["phase"], "unknown");
    let direct = try_step(
        &expired,
        "source_transfer_advance",
        Some(json!({"type":"effect_failed","effectId":plan.export_id,"error":"unknown"})),
        &a,
        1001,
    );
    assert_eq!(direct["error"]["code"], "invalid_state", "{direct}");
    let mut late = obs_for(&plan, "share_sheet", "failed", "all");
    late["observedAtMs"] = json!(1001);
    let verdict = check(&expired, &plan, late).unwrap();
    assert_eq!(verdict["status"], "failed");
    assert_eq!(verdict["late"], true);
    assert_eq!(verdict["reason"], "flow_no_longer_awaits_outcome");
    assert!(verdict["flowEvent"].is_null());
}

#[test]
fn delivery_send_and_resend_claims_are_not_representable_in_an_os_observation() {
    let cases = cases();
    let (r, _) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &cases["defaultRoutes"]).unwrap();
    let base = obs_for(&plan, "mail_compose", "completed", "all");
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
}

#[test]
fn protected_copy_retention_never_deletes_before_acceptance_or_deadline() {
    for case in cases()["retentionCases"].as_array().unwrap() {
        let input: ExportRetentionInput = serde_json::from_value(case["input"].clone()).unwrap();
        let expect = &case["expect"];
        match export_copy_retention(input) {
            Err(e) => assert_eq!(code(e), expect["error"], "{}", case["id"]),
            Ok(decision) => {
                let decision = serde_json::to_value(decision).unwrap();
                assert_eq!(decision["action"], expect["action"], "{}", case["id"]);
                assert_eq!(decision["reason"], expect["reason"], "{}", case["id"]);
                assert_eq!(decision["externalCopiesRecalled"], false);
                assert_eq!(
                    decision["reanchorRequired"],
                    expect
                        .get("reanchorRequired")
                        .cloned()
                        .unwrap_or(json!(false)),
                    "{}",
                    case["id"]
                );
            }
        }
    }
}

#[test]
fn handed_off_export_keeps_its_copy_until_deadline_then_cleans_without_recall() {
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    // A second tap on the same reviewed export claims no second dispatch.
    let again = step(&r, "source_transfer_prepare_effect", None, &a, 25);
    assert!(again["effect"].is_null(), "{again}");
    let plan = plan_for(&again, &cases()["defaultRoutes"]).unwrap();
    let verdict = check(
        &again,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "all"),
    )
    .unwrap();
    let mut r = step(
        &again,
        "source_transfer_advance",
        Some(verdict["flowEvent"].clone()),
        &a,
        40,
    );
    assert_eq!(r["state"]["phase"], "handed_off");
    let retention = |r: &Value, now: u64, readers: bool| {
        serde_json::to_value(
            export_copy_retention(
                serde_json::from_value(json!({"phase":r["state"]["phase"],"hasPreparedCopies":!r["state"]["preparedCopies"].as_array().unwrap().is_empty(),"copyAccepted":false,"activeReaders":readers,"clockDomain":"clock1","nowMs":now,"retainUntil":{"clockDomain":"clock1","atMs":900}})).unwrap(),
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
    let (first, _) = export_flow(&share_only(), true, COPY_SHA);
    let (replaced, _) = export_flow(
        &share_only(),
        true,
        "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef",
    );
    assert_ne!(
        first["effect"]["payloadSha256"],
        replaced["effect"]["payloadSha256"]
    );
}

fn schema() -> Value {
    serde_json::from_str(include_str!(
        "../../../packages/export/contract.schema.json"
    ))
    .unwrap()
}
fn key_set(v: &Value) -> std::collections::BTreeSet<String> {
    v.as_object().unwrap().keys().cloned().collect()
}

#[test]
fn export_contract_schema_names_exactly_the_core_wire_fields() {
    let schema = schema();
    let (r, _) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &cases()["defaultRoutes"]).unwrap();
    let plan_json = serde_json::to_value(&plan).unwrap();
    let obs = obs_for(&plan, "share_sheet", "target_chosen", "all");
    let verdict = check(&r, &plan, obs.clone()).unwrap();
    let input = cases()["retentionCases"][0]["input"].clone();
    let retention = serde_json::to_value(
        export_copy_retention(serde_json::from_value(input.clone()).unwrap()).unwrap(),
    )
    .unwrap();
    let request = json!({"subject":plan.subject,"routes":plan_json["capabilities"]});
    for (name, value, optional) in [
        ("exportPlanRequest", &request, &[][..]),
        ("exportPlan", &plan_json, &[][..]),
        ("exportRoutePlan", &plan_json["routes"][0], &[][..]),
        ("exportAttachment", &plan_json["attachments"][0], &[][..]),
        (
            "routeCapability",
            &plan_json["capabilities"][0],
            &["maxMailtoUriBytes"][..],
        ),
        ("handoffObservation", &obs, &[][..]),
        ("handoffVerdict", &verdict, &[][..]),
        ("retentionInput", &input, &[][..]),
        ("retentionDeadline", &input["retainUntil"], &[][..]),
        ("retentionDecision", &retention, &[][..]),
    ] {
        let def = &schema["$defs"][name];
        assert_eq!(def["additionalProperties"], false, "{name}");
        let declared = key_set(&def["properties"]);
        let required: std::collections::BTreeSet<String> = def["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k.as_str().unwrap().to_owned())
            .collect();
        let mut present = key_set(value);
        present.extend(optional.iter().map(|k| k.to_string()));
        assert_eq!(present, declared, "{name}");
        let mut expected_required = declared.clone();
        for k in optional {
            expected_required.remove(*k);
        }
        assert_eq!(required, expected_required, "{name}");
    }
}

fn names<T: serde::Serialize>(values: &[T]) -> std::collections::BTreeSet<String> {
    values
        .iter()
        .map(|v| {
            serde_json::to_value(v)
                .unwrap()
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}
fn schema_enum(pointer: &str) -> std::collections::BTreeSet<String> {
    let schema = schema();
    let node = schema
        .pointer(pointer)
        .unwrap_or_else(|| panic!("{pointer}"));
    let list = node
        .get("enum")
        .or_else(|| node["anyOf"][0].get("enum"))
        .unwrap();
    list.as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect()
}

/// One token list builds both the variant array and an exhaustive match, so a
/// new Rust variant fails to compile until it is listed (and thus compared).
macro_rules! all_variants {
    ($t:path => $($v:ident),+ $(,)?) => {{
        use $t as Enum;
        let list = [$(Enum::$v),+];
        for value in list {
            match value {
                $(Enum::$v)|+ => {}
            }
        }
        list
    }};
}

#[test]
fn export_contract_schema_enums_equal_the_core_enums() {
    let routes =
        all_variants!(HandoffRoute => MailCompose, ShareSheet, MailtoText, FileSave, CopyText);
    let outcomes = all_variants!(OsHandoffOutcome => UiOpened, TargetChosen, Completed, FileSaved, TextCopied, Cancelled, Failed, Unknown);
    let statuses = all_variants!(ExportHandoffStatus => ShareUiOpen, ComposeOpened, HandedToTarget, FileSaved, TextCopied, Cancelled, Failed, HandoffUnknown);
    let plan_reasons = all_variants!(ExportPlanReason => NoHandoffRoute, ComposeUnavailableTextFallback, AttachmentsUnavailableOnThisClient, AttachmentsNeedSeparateFileExport, MailtoBodyTooLong);
    let verdict_reasons = all_variants!(HandoffVerdictReason => ShareUiOpenTargetNotChosen, ComposeUiOpenedUserSendsDeliveryUnconfirmed, OsHandoffDeliveryUnconfirmed, FileSavedUserAttaches, TextCopiedUserPastes, HandoffCancelledNoResend, HandoffFailedNoResend, HandoffOutcomeUnknownNoResend, EarlierHandoffStands, FlowNoLongerAwaitsOutcome);
    let actions = all_variants!(ExportRetentionAction => NothingOwned, Keep, Defer, CleanupNow);
    let retention_reasons = all_variants!(ExportRetentionReason => NoOwnedCopy, OwnedCopyHasActiveReaders, TransferInProgress, NeverHandedOff, TargetAcceptedCopy, ProtectedCopyRetentionExpired, AwaitingTargetCopy, RetentionDeadlineRequired, RetentionClockChanged);
    let phases = all_variants!(memoed_core::sources::TransferPhase => AwaitingOriginalCopy, AwaitingReview, AwaitingConsent, Ready, Sending, Cancelling, HandedOff, Synced, Cancelled, Unknown, Expired, Invalidated);
    let failures = all_variants!(memoed_core::runtime::HostFailure => Unavailable, PermissionDenied, Conflict, Unknown);
    let pairs = [
        (names(&routes), "/$defs/route"),
        (
            names(&outcomes),
            "/$defs/handoffObservation/properties/outcome",
        ),
        (names(&statuses), "/$defs/handoffVerdict/properties/status"),
        (names(&plan_reasons), "/$defs/exportPlan/properties/reason"),
        (
            names(&verdict_reasons),
            "/$defs/handoffVerdict/properties/reason",
        ),
        (
            names(&actions),
            "/$defs/retentionDecision/properties/action",
        ),
        (
            names(&retention_reasons),
            "/$defs/retentionDecision/properties/reason",
        ),
    ];
    for (rust, pointer) in pairs {
        assert_eq!(rust, schema_enum(pointer), "{pointer}");
    }
    // retentionInput.phase is every TransferPhase except synced, which the
    // retention decision refuses: Sync copies are not export copies.
    let mut export_phases = names(&phases);
    assert!(export_phases.remove("synced"));
    assert_eq!(
        export_phases,
        schema_enum("/$defs/retentionInput/properties/phase")
    );
    // flowEvent.error is the subset of HostFailure that Core actually emits.
    let schema = schema();
    let failed_event = &schema["$defs"]["handoffVerdict"]["properties"]["flowEvent"]["anyOf"][2];
    assert_eq!(failed_event["properties"]["type"]["const"], "effect_failed");
    let declared: std::collections::BTreeSet<String> = failed_event["properties"]["error"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    assert!(declared.is_subset(&names(&failures)));
    let (r, _) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &cases()["defaultRoutes"]).unwrap();
    let emitted: std::collections::BTreeSet<String> = ["cancelled", "failed", "unknown"]
        .iter()
        .map(|outcome| {
            let verdict = check(&r, &plan, obs_for(&plan, "mail_compose", outcome, "all")).unwrap();
            assert_eq!(verdict["flowEvent"]["type"], "effect_failed", "{verdict}");
            verdict["flowEvent"]["error"].as_str().unwrap().to_owned()
        })
        .collect();
    assert_eq!(emitted, declared);
    // The flowEvent kinds Core emits are exactly the schema's alternatives.
    let kinds: std::collections::BTreeSet<String> = schema["$defs"]["handoffVerdict"]["properties"]
        ["flowEvent"]["anyOf"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["properties"]["type"]["const"].as_str().map(str::to_owned))
        .collect();
    let declined = check(&r, &plan, obs_for(&plan, "share_sheet", "cancelled", "all")).unwrap();
    let accepted = check(
        &r,
        &plan,
        obs_for(&plan, "share_sheet", "target_chosen", "all"),
    )
    .unwrap();
    let produced: std::collections::BTreeSet<String> = [&declined, &accepted]
        .iter()
        .map(|v| v["flowEvent"]["type"].as_str().unwrap().to_owned())
        .chain(["effect_failed".to_owned()])
        .collect();
    assert_eq!(produced, kinds);
}

fn fallback_routes() -> Value {
    json!([{"route":"mail_compose","carriesAttachments":false},{"route":"file_save","carriesAttachments":true}])
}
#[test]
fn no_new_plan_after_revocation_but_the_old_plan_records_a_late_fact() {
    let routes = fallback_routes();
    // Revocation after a compose handoff: no new plan for a second route, yet the
    // existing plan still records the file export as the same, non-current fact.
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &routes).unwrap();
    let first = check(
        &r,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "none"),
    )
    .unwrap();
    let handed = step(
        &r,
        "source_transfer_advance",
        Some(first["flowEvent"].clone()),
        &a,
        30,
    );
    let mut revoked = a.clone();
    revoked["revoked"] = json!(true);
    let vetoed = step(
        &handed,
        "source_transfer_advance",
        Some(json!({"type":"tick"})),
        &revoked,
        31,
    );
    assert_eq!(vetoed["state"]["publicationVeto"], true, "{vetoed}");
    assert_eq!(vetoed["view"]["current"], false);
    assert_eq!(plan_for(&vetoed, &routes).unwrap_err(), "invalid_state");
    let late = check(
        &vetoed,
        &plan,
        obs_for(&plan, "file_save", "file_saved", "all"),
    )
    .unwrap();
    assert_eq!(late["flowEvent"], first["flowEvent"]);
    let recorded = step(
        &vetoed,
        "source_transfer_advance",
        Some(late["flowEvent"].clone()),
        &revoked,
        32,
    );
    assert_eq!(recorded["state"]["phase"], "handed_off");
    assert_eq!(recorded["view"]["current"], false);
}

#[test]
fn no_new_plan_after_a_source_correction_before_handoff() {
    let routes = fallback_routes();
    // A correction of a selected source before any handoff.
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &routes).unwrap();
    let mut corrected = a.clone();
    corrected["sourceVersions"][0]["version"]["rowRevision"] = json!(2);
    let changed = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"tick"})),
        &corrected,
        30,
    );
    assert_eq!(changed["state"]["phase"], "unknown", "{changed}");
    assert_eq!(plan_for(&changed, &routes).unwrap_err(), "invalid_state");
    assert_eq!(
        check(
            &changed,
            &plan,
            obs_for(&plan, "mail_compose", "ui_opened", "none")
        )
        .unwrap()["status"],
        "compose_opened"
    );
}

#[test]
fn no_new_plan_while_a_cancel_is_pending() {
    let routes = fallback_routes();
    // A user cancel while the OS UI is open.
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &routes).unwrap();
    let cancelling = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cancel"})),
        &a,
        30,
    );
    assert_eq!(cancelling["state"]["phase"], "cancelling", "{cancelling}");
    assert_eq!(plan_for(&cancelling, &routes).unwrap_err(), "invalid_state");
    let failed = check(
        &cancelling,
        &plan,
        obs_for(&plan, "mail_compose", "failed", "none"),
    )
    .unwrap();
    assert_eq!(failed["reason"], "flow_no_longer_awaits_outcome");
    assert!(failed["flowEvent"].is_null());
}

#[test]
fn no_new_plan_after_an_unknown_outcome_without_a_veto() {
    let routes = fallback_routes();
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &routes).unwrap();
    let lost = check(&r, &plan, obs_for(&plan, "mail_compose", "unknown", "none")).unwrap();
    let unknown = step(
        &r,
        "source_transfer_advance",
        Some(lost["flowEvent"].clone()),
        &a,
        30,
    );
    assert_eq!(unknown["state"]["phase"], "unknown", "{unknown}");
    assert_eq!(unknown["state"]["publicationVeto"], false);
    assert_eq!(plan_for(&unknown, &routes).unwrap_err(), "invalid_state");
    // A late OS callback with the earlier plan is still recorded.
    let late = check(
        &unknown,
        &plan,
        obs_for(&plan, "file_save", "file_saved", "all"),
    )
    .unwrap();
    let recorded = step(
        &unknown,
        "source_transfer_advance",
        Some(late["flowEvent"].clone()),
        &a,
        31,
    );
    assert_eq!(recorded["state"]["phase"], "handed_off");
}

#[test]
fn a_share_sheet_declined_before_any_target_closes_the_export() {
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let routes = cases()["defaultRoutes"].clone();
    let plan = plan_for(&r, &routes).unwrap();
    let verdict = check(&r, &plan, obs_for(&plan, "share_sheet", "cancelled", "all")).unwrap();
    assert_eq!(
        verdict["flowEvent"]["type"], "handoff_declined",
        "{verdict}"
    );
    let closed = step(
        &r,
        "source_transfer_advance",
        Some(verdict["flowEvent"].clone()),
        &a,
        30,
    );
    assert_eq!(closed["state"]["phase"], "cancelled", "{closed}");
    assert_eq!(closed["state"]["reason"], "handoff_declined_before_target");
    // Replaying the decline is idempotent; a later handoff of the same export is refused.
    let replay = step(
        &closed,
        "source_transfer_advance",
        Some(verdict["flowEvent"].clone()),
        &a,
        31,
    );
    assert_eq!(replay["state"]["phase"], "cancelled");
    let accepted = check(
        &r,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "all"),
    )
    .unwrap();
    let refused = try_step(
        &replay,
        "source_transfer_advance",
        Some(accepted["flowEvent"].clone()),
        &a,
        32,
    );
    assert_eq!(refused["error"]["code"], "original_mismatch", "{refused}");
    // A declined export has neither a new plan nor a check: a new transfer is needed.
    assert_eq!(plan_for(&replay, &routes).unwrap_err(), "invalid_state");
    assert_eq!(
        check(
            &replay,
            &plan,
            obs_for(&plan, "file_save", "file_saved", "all")
        )
        .unwrap_err(),
        "invalid_state"
    );
    // Its protected copy is owed cleanup at once.
    assert_eq!(replay["view"]["cleanupRequired"], true);
    let decision = serde_json::to_value(
        export_copy_retention(serde_json::from_value(json!({"phase":"cancelled","hasPreparedCopies":true,"copyAccepted":false,"activeReaders":false,"clockDomain":"clock1","nowMs":32,"retainUntil":null})).unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(decision["action"], "cleanup_now");
}

#[test]
fn a_decline_judged_on_a_state_before_the_compose_ack_cannot_overwrite_the_handoff() {
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &cases()["defaultRoutes"]).unwrap();
    // Both observations are judged on the same pre-ACK state.
    let compose = check(
        &r,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "all"),
    )
    .unwrap();
    let share = check(&r, &plan, obs_for(&plan, "share_sheet", "cancelled", "all")).unwrap();
    assert_eq!(share["flowEvent"]["type"], "handoff_declined", "{share}");
    let handed = step(
        &r,
        "source_transfer_advance",
        Some(compose["flowEvent"].clone()),
        &a,
        30,
    );
    assert_eq!(handed["state"]["phase"], "handed_off");
    // (a) The decline still expects the pre-ACK revision: the journal moved on.
    let stale = json!({"schemaVersion":1,"operation":"source_transfer_advance","state":handed["state"],
        "expectedRevision":r["state"]["revision"],"nowMs":31,"clockDomain":"clock1","authority":a,
        "event":share["flowEvent"]});
    assert_eq!(raw(stale)["error"]["code"], "stale_revision");
    // (b) Re-judged on the current state, the cancel cannot undo the handoff.
    let again = check(
        &handed,
        &plan,
        obs_for(&plan, "share_sheet", "cancelled", "all"),
    )
    .unwrap();
    assert_eq!(again["reason"], "earlier_handoff_stands", "{again}");
    assert!(again["flowEvent"].is_null());
}

#[test]
fn no_new_attachment_plan_once_owned_copies_are_being_or_were_cleaned() {
    let routes = cases()["defaultRoutes"].clone();
    let (r, a) = export_flow(&share_only(), true, COPY_SHA);
    let plan = plan_for(&r, &routes).unwrap();
    let opened = check(
        &r,
        &plan,
        obs_for(&plan, "mail_compose", "ui_opened", "all"),
    )
    .unwrap();
    let mut r = step(
        &r,
        "source_transfer_advance",
        Some(opened["flowEvent"].clone()),
        &a,
        30,
    );
    assert!(plan_for(&r, &routes).is_ok());
    r = step(
        &r,
        "source_transfer_advance",
        Some(json!({"type":"cleanup_requested"})),
        &a,
        31,
    );
    assert_eq!(
        plan_for(&r, &routes).unwrap_err(),
        "invalid_state",
        "pending cleanup"
    );
    r = step(&r, "source_transfer_prepare_effect", None, &a, 32);
    let cleanup = r["effect"].clone();
    assert_eq!(cleanup["kind"], "cleanup_prepared_copies");
    r = step(
        &r,
        "source_transfer_advance",
        Some(
            json!({"type":"copies_cleaned","effectId":cleanup["id"],"removedHandles":["owned-photo-copy"]}),
        ),
        &a,
        33,
    );
    assert_eq!(r["state"]["cleanupComplete"], true, "{r}");
    assert_eq!(
        plan_for(&r, &routes).unwrap_err(),
        "invalid_state",
        "cleaned"
    );
    // The earlier plan still records a late OS callback.
    let late = check(&r, &plan, obs_for(&plan, "file_save", "file_saved", "all")).unwrap();
    assert_eq!(late["status"], "file_saved");
    // A text-only export owns no copy, so cleanup never blocks its plan.
    let (t, ta) = export_flow(&share_only(), false, COPY_SHA);
    let text = plan_for(&t, &routes).unwrap();
    let opened = check(
        &t,
        &text,
        obs_for(&text, "mail_compose", "ui_opened", "none"),
    )
    .unwrap();
    let t = step(
        &t,
        "source_transfer_advance",
        Some(opened["flowEvent"].clone()),
        &ta,
        30,
    );
    assert!(plan_for(&t, &routes).is_ok());
}

#[test]
fn a_lone_carriage_return_at_a_part_boundary_keeps_its_line_break() {
    let mut spec = export_spec(export_intent(false, true), Value::Null);
    spec["intent"]["collections"][0]["body"] = json!("첫 줄\r");
    let (r, _) = run_export(spec, &share_only(), COPY_SHA);
    let plan = plan_for(
        &r,
        &json!([{"route":"mailto_text","carriesAttachments":false}]),
    )
    .unwrap();
    assert_eq!(plan.body_text, "첫 줄\n\n\n합성 [redacted] 글입니다.");
    let (_, decoded) = mailto_fields(plan.routes[0].mailto_uri.as_deref().unwrap());
    assert_eq!(decoded, plan.body_text);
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
    let mut rows = 0;
    for host in matrix["hosts"].as_array().unwrap() {
        for route in host["routes"].as_array().unwrap() {
            let carries = route["expectedCarriesAttachments"].as_bool().unwrap();
            if matches!(
                route["route"].as_str().unwrap(),
                "mailto_text" | "copy_text"
            ) || (host["host"] == "android" && route["route"] == "mail_compose")
            {
                assert!(!carries, "{host}");
            }
        }
        rows +=
            host["routes"].as_array().unwrap().len() * host["clients"].as_array().unwrap().len();
    }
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
