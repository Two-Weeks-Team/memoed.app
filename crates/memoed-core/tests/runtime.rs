use memoed_core::process_json;
use serde_json::{Value, json};

fn policy() -> Value {
    json!({"schemaVersion":1,"operation":"runtime_policy","policy":{
        "host":{"platform":"chrome","surface":"firebase_web","sdkVersion":"13.3.0",
            "localApi":true,"localReady":true,"secureContext":true,"userActivation":true,
            "noCloudGuardVerified":true,"cloudApi":true,"appCheckReady":true},
        "mode":"prefer_on_device","cloudAllowed":true,"localAllowed":true,
        "task":"plan","features":[],"transportId":"web-fetch-single",
        "modelProfile":{"id":"synthetic-text-profile","cloudModel":"gemini-3.5-flash-lite",
            "localModel":"chrome-managed","configDigest":"config-1","evidenceId":"synthetic-model-contract",
            "inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text","audio"],"features":[],"languages":["ko","en"]},
        "input":{"inputTokenUpperBound":1024,"outputTokens":256,"imageCount":0,
            "audioMs":0,"videoMs":0,"documentCount":0,"serializedBytes":8192},
        "dispatchBound":{"maximum":1,"cloudMaximum":1,"evidenceId":"verified-web-nonstream-v1",
            "binding":{"platform":"chrome","surface":"firebase_web","sdkVersion":"13.3.0",
                "mode":"prefer_on_device","task":"plan","features":[],"transportId":"web-fetch-single",
                "modelProfileId":"synthetic-text-profile","modelConfigDigest":"config-1"}},
        "remainingGoalAttempts":2,"remainingStageAttempts":1
    }})
}
fn bind_policy(p: &mut Value) {
    for key in ["platform", "surface", "sdkVersion"] {
        p["dispatchBound"]["binding"][key] = p["host"][key].clone();
    }
    for key in ["mode", "task", "features", "transportId"] {
        p["dispatchBound"]["binding"][key] = p[key].clone();
    }
}
fn run(input: &Value) -> Value {
    let out: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(input).unwrap())).unwrap();
    // Invariant for every successful workflow transition: the returned state is
    // accepted by the next real Core consumer. A later `invalid_state` must
    // never be mistaken for a duplicate rejection. (Direct call, no recursion.)
    if out["ok"] == true
        && matches!(
            input["operation"].as_str(),
            Some(
                "runtime_start"
                    | "runtime_begin"
                    | "runtime_advance"
                    | "runtime_restore"
                    | "runtime_prepare_effect"
            )
        )
    {
        let check = json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":out["result"]["state"]});
        let w: Value =
            serde_json::from_slice(&process_json(&serde_json::to_vec(&check).unwrap())).unwrap();
        assert_eq!(
            w["ok"], true,
            "{} returned a state the next Core call rejects: {w}",
            input["operation"]
        );
    }
    out
}
#[test]
fn policy_preserves_official_hybrid_as_one_sdk_call() {
    let v = run(&policy());
    assert_eq!(v["result"]["status"], "ready");
    assert_eq!(v["result"]["mode"], "prefer_on_device");
    assert_eq!(v["result"]["route"], "official_hybrid");
    assert_eq!(v["result"]["reservedAttempts"], 1);
}
#[test]
fn absent_web_api_keeps_the_official_prefer_mode_with_a_cloud_bound() {
    let mut p = policy();
    p["policy"]["host"]["localApi"] = json!(false);
    p["policy"]["host"]["localReady"] = json!(false);
    let r = run(&p);
    assert_eq!(r["result"]["status"], "ready");
    assert_eq!(r["result"]["route"], "official_hybrid");
    assert_eq!(r["result"]["mode"], "prefer_on_device");
    p["policy"]["cloudAllowed"] = json!(false);
    assert_ne!(run(&p)["result"]["status"], "ready");
}

#[test]
fn windows_sdk_companion_requires_exact_registration_and_stays_text_only() {
    let mut p = policy();
    let q = &mut p["policy"];
    q["host"]["platform"] = json!("windows");
    q["host"]["localApi"] = json!(false);
    q["host"]["localReady"] = json!(false);
    q["host"]["companionApi"] = json!(true);
    q["transportId"] = json!("node-sdk-stdio-v1");
    q["mode"] = json!("only_in_cloud");
    bind_policy(q);
    assert_eq!(run(&p)["result"]["status"], "ready");
    // Node has no browser secure-context flag or local provider. Its explicitly
    // registered owned transport may retain the SDK's API-absent PREFER mode.
    p["policy"]["host"]["secureContext"] = json!(false);
    p["policy"]["mode"] = json!("prefer_on_device");
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["mode"], "prefer_on_device");
    p["policy"]["mode"] = json!("only_in_cloud");
    bind_policy(&mut p["policy"]);
    p["policy"]["host"]["companionApi"] = json!(false);
    assert_eq!(run(&p)["result"]["status"], "needs_companion");
    p["policy"]["host"]["companionApi"] = json!(true);
    p["policy"]["input"]["audioMs"] = json!(1000);
    assert_ne!(run(&p)["result"]["status"], "ready");
    p["policy"]["input"]["audioMs"] = json!(0);
    p["policy"]["mode"] = json!("only_on_device");
    bind_policy(&mut p["policy"]);
    assert_ne!(run(&p)["result"]["status"], "ready");
}

#[test]
fn chrome_document_companion_transport_is_registered_for_both_requesters() {
    assert_eq!(
        memoed_core::runtime::CHROME_DOCUMENT_COMPANION_TRANSPORT,
        "chrome-document-companion-v1"
    );
    let companion = |platform: &str, transport: &str| {
        let mut p = policy();
        let q = &mut p["policy"];
        q["host"]["platform"] = json!(platform);
        q["host"]["companionApi"] = json!(true);
        q["transportId"] = json!(transport);
        q["mode"] = json!("only_in_cloud");
        bind_policy(q);
        p
    };
    for platform in ["chrome", "windows"] {
        let mut p = companion(platform, "chrome-document-companion-v1");
        let r = run(&p);
        assert_eq!(r["result"]["status"], "ready", "{platform}: {r}");
        assert_eq!(r["result"]["route"], "cloud_only");
        // A document companion is a secure browser realm; without that report
        // it is not the registered transport.
        p["policy"]["host"]["secureContext"] = json!(false);
        assert_eq!(run(&p)["result"]["reason"], "explicit_companion_required");
        // Any other delegated transport is unregistered.
        let r = run(&companion(platform, "web-fetch-single"));
        assert_eq!(r["result"]["reason"], "explicit_companion_required");
    }
    // The historical Node route stays Windows-only.
    let mut p = companion("chrome", "node-sdk-stdio-v1");
    p["policy"]["host"]["localApi"] = json!(false);
    p["policy"]["host"]["localReady"] = json!(false);
    assert_eq!(run(&p)["result"]["reason"], "explicit_companion_required");
    p["policy"]["host"]["platform"] = json!("windows");
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["status"], "ready");
    // In a Chrome document a Windows requester keeps every Web local gate, so
    // ONLY_ON_DEVICE is possible there and never through Node.
    let mut p = companion("windows", "chrome-document-companion-v1");
    p["policy"]["mode"] = json!("only_on_device");
    p["policy"]["cloudAllowed"] = json!(false);
    bind_policy(&mut p["policy"]);
    let r = run(&p);
    assert_eq!(r["result"]["route"], "local_only", "{r}");
    p["policy"]["host"]["userActivation"] = json!(false);
    assert_eq!(run(&p)["result"]["status"], "needs_device_setup");
    // API-absent PREFER keeps the official SDK hybrid mode, as in Chrome.
    let mut p = companion("windows", "chrome-document-companion-v1");
    p["policy"]["host"]["localApi"] = json!(false);
    p["policy"]["host"]["localReady"] = json!(false);
    p["policy"]["mode"] = json!("prefer_on_device");
    bind_policy(&mut p["policy"]);
    let r = run(&p);
    assert_eq!(r["result"]["route"], "official_hybrid", "{r}");
    assert_eq!(r["result"]["mode"], "prefer_on_device");
    // A direct Chrome document without delegation is unchanged.
    assert_eq!(run(&policy())["result"]["status"], "ready");
}

#[test]
fn companion_transport_ids_never_pass_the_direct_chrome_route() {
    // Without the companion report a registered transport id is not a direct
    // document route, for either transport.
    for transport in ["chrome-document-companion-v1", "node-sdk-stdio-v1"] {
        let mut p = policy();
        let q = &mut p["policy"];
        q["transportId"] = json!(transport);
        q["mode"] = json!("only_in_cloud");
        if transport == "node-sdk-stdio-v1" {
            q["host"]["localApi"] = json!(false);
            q["host"]["localReady"] = json!(false);
        }
        bind_policy(q);
        assert!(p["policy"]["host"].get("companionApi").is_none());
        let r = run(&p);
        assert_eq!(
            r["result"]["reason"], "explicit_companion_required",
            "{transport}: {r}"
        );
        // The same id with the companion report: only the document route
        // is registered for a Chrome requester.
        p["policy"]["host"]["companionApi"] = json!(true);
        let r = run(&p);
        if transport == "chrome-document-companion-v1" {
            assert_eq!(r["result"]["status"], "ready", "{r}");
        } else {
            assert_eq!(r["result"]["reason"], "explicit_companion_required", "{r}");
        }
    }
}

#[test]
fn unready_preferred_local_routes_use_the_verified_cloud_subset_without_local_measurement() {
    for (platform, surface, sdk) in [
        ("chrome", "firebase_web", "13.3.0"),
        (
            "android",
            "firebase_android",
            "18.2.0+ondevice16.0.0-beta08",
        ),
    ] {
        for mode in ["prefer_on_device", "prefer_in_cloud"] {
            let mut p = policy();
            let p = &mut p["policy"];
            p["host"]["platform"] = json!(platform);
            p["host"]["surface"] = json!(surface);
            p["host"]["sdkVersion"] = json!(sdk);
            p["host"]["localReady"] = json!(false);
            p["mode"] = json!(mode);
            p["dispatchBound"]["maximum"] = json!(2);
            p["remainingGoalAttempts"] = json!(1);
            p["remainingStageAttempts"] = json!(1);
            bind_policy(p);
            let r = run(&json!({"schemaVersion":1,"operation":"runtime_policy","policy":p}));
            assert_eq!(r["result"]["status"], "ready", "{platform}/{mode}: {r}");
            assert_eq!(
                r["result"]["mode"], "only_in_cloud",
                "{platform}/{mode}: {r}"
            );
            assert_eq!(r["result"]["route"], "cloud_only");
            assert_eq!(r["result"]["reservedAttempts"], 1);
            p["cloudAllowed"] = json!(false);
            let denied = run(&json!({"schemaVersion":1,"operation":"runtime_policy","policy":p}));
            assert_ne!(denied["result"]["status"], "ready");
            assert!(denied["result"]["mode"].is_null());
        }
    }
}

#[test]
fn a_cloud_subset_still_rejects_a_foreign_hybrid_mode_binding() {
    let mut p = policy();
    p["policy"]["host"]["localReady"] = json!(false);
    p["policy"]["dispatchBound"]["binding"]["mode"] = json!("prefer_in_cloud");
    p["policy"]["dispatchBound"]["maximum"] = json!(2);
    assert_eq!(run(&p)["result"]["reason"], "dispatch_bound_unverified");
}

#[test]
fn unready_preferred_local_workflow_reaches_dispatch_with_only_the_cloud_measurement() {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["host"]["localReady"] = json!(false);
    }
    let r = flight_from_spec(spec);
    assert_eq!(r["result"]["effect"]["kind"], "invoke_sdk", "{r}");
    assert_eq!(r["result"]["effect"]["request"]["mode"], "only_in_cloud");
    let measurements = r["result"]["state"]["inputMeasurements"]
        .as_array()
        .unwrap();
    assert_eq!(measurements.len(), 1);
    assert_eq!(measurements[0]["method"], "firebase_cloud_count_tokens");
}
#[test]
fn cloud_first_web_bound_cannot_hide_the_second_local_dispatch() {
    let mut p = policy();
    p["policy"]["mode"] = json!("prefer_in_cloud");
    bind_policy(&mut p["policy"]);
    p["policy"]["remainingStageAttempts"] = json!(2);
    assert_eq!(run(&p)["result"]["reason"], "dispatch_bound_unverified");
    p["policy"]["dispatchBound"]["maximum"] = json!(2);
    let r = run(&p);
    assert_eq!(r["result"]["status"], "ready");
    assert_eq!(r["result"]["reservedAttempts"], 2);
    p["policy"]["remainingGoalAttempts"] = json!(1);
    assert_eq!(run(&p)["result"]["reason"], "attempt_budget_exhausted");
}
#[test]
fn cloud_refusal_never_returns_prefer_or_cloud_route() {
    let mut p = policy();
    p["policy"]["cloudAllowed"] = json!(false);
    p["policy"]["dispatchBound"]["binding"]["mode"] = json!("only_on_device");
    let v = run(&p);
    assert_eq!(v["result"]["mode"], "only_on_device");
    assert_eq!(v["result"]["reservedCloudAttempts"], 0);
    p["policy"]["host"]["localApi"] = json!(false);
    let v = run(&p);
    assert_eq!(v["result"]["status"], "blocked");
    assert!(v["result"]["mode"].is_null());
}
#[test]
fn unknown_bound_and_exhausted_budget_do_not_dispatch() {
    let mut p = policy();
    p["policy"]["dispatchBound"] = Value::Null;
    assert_eq!(run(&p)["result"]["reason"], "dispatch_bound_unverified");
    p = policy();
    p["policy"]["remainingStageAttempts"] = json!(0);
    assert_eq!(run(&p)["result"]["reason"], "attempt_budget_exhausted");
}
#[test]
fn local_only_requires_verified_no_cloud_guard() {
    let mut p = policy();
    p["policy"]["mode"] = json!("only_on_device");
    p["policy"]["host"]["noCloudGuardVerified"] = json!(false);
    assert_eq!(run(&p)["result"]["reason"], "no_cloud_guard_unverified");
}
#[test]
fn no_native_windows_firebase_sdk_is_invented() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("windows");
    assert_eq!(run(&p)["result"]["status"], "needs_companion");
    p["policy"]["cloudAllowed"] = json!(false);
    assert_eq!(run(&p)["result"]["status"], "blocked");
}
#[test]
fn removed_apple_hybrid_surface_is_not_reported_supported() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("ios");
    p["policy"]["host"]["surface"] = json!("firebase_apple");
    p["policy"]["host"]["sdkVersion"] = json!("13.1.1");
    bind_policy(&mut p["policy"]);
    p["policy"]["dispatchBound"]["binding"]["mode"] = json!("only_in_cloud");
    let v = run(&p);
    assert_eq!(v["result"]["mode"], "only_in_cloud");
    p["policy"]["mode"] = json!("only_on_device");
    assert_eq!(run(&p)["result"]["reason"], "local_unavailable");
}
#[test]
fn unsafe_local_features_require_explicit_cloud_selection_or_block() {
    for feature in ["chat", "function_calling", "url_context"] {
        let mut p = policy();
        p["policy"]["features"] = json!([feature]);
        p["policy"]["modelProfile"]["features"] = json!([feature]);
        bind_policy(&mut p["policy"]);
        p["policy"]["dispatchBound"]["binding"]["mode"] = json!("only_in_cloud");
        assert_eq!(run(&p)["result"]["mode"], "only_in_cloud");
        p["policy"]["cloudAllowed"] = json!(false);
        assert_eq!(run(&p)["result"]["status"], "blocked");
    }
}
#[test]
fn android_local_envelope_is_not_web_envelope() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("android");
    p["policy"]["host"]["surface"] = json!("firebase_android");
    p["policy"]["host"]["sdkVersion"] = json!("18.2.0+ondevice16.0.0-beta08");
    p["policy"]["input"]["inputTokenUpperBound"] = json!(4096);
    bind_policy(&mut p["policy"]);
    p["policy"]["dispatchBound"]["binding"]["mode"] = json!("only_in_cloud");
    assert_eq!(run(&p)["result"]["mode"], "only_in_cloud");
    p["policy"]["mode"] = json!("only_on_device");
    assert_eq!(run(&p)["result"]["reason"], "local_input_unsupported");
}
#[test]
fn android_raw_images_are_not_advertised_as_a_ready_local_port() {
    let mut p = policy();
    let p = &mut p["policy"];
    p["host"]["platform"] = json!("android");
    p["host"]["surface"] = json!("firebase_android");
    p["host"]["sdkVersion"] = json!("18.2.0+ondevice16.0.0-beta08");
    p["mode"] = json!("only_on_device");
    p["task"] = json!("vision");
    p["input"]["imageCount"] = json!(1);
    p["input"]["imageMimeTypes"] = json!(["image/png"]);
    p["modelProfile"]["modalities"] = json!(["text", "image"]);
    bind_policy(p);
    let result = run(&json!({"schemaVersion":1,"operation":"runtime_policy","policy":p}));
    assert_eq!(result["result"]["reason"], "local_input_unsupported");
    assert_ne!(result["result"]["status"], "ready");
}
#[test]
fn chrome_local_output_requires_bound_tokenizer_evidence_when_sdk_usage_is_absent() {
    let r = in_flight();
    let raw = format!("{{\"type\":\"plan\",\"steps\":[]}}{}", " ".repeat(300));
    let mut event = success_event(&r, json!(raw));
    event["observation"]["outputTokenUpperBound"] = Value::Null;
    let next = advance(&r["result"]["state"], event, 1300);
    assert_eq!(next["result"]["state"]["status"], "failed");
    assert_eq!(
        next["result"]["state"]["reason"],
        "local_output_tokens_unverified"
    );
    assert_eq!(next["result"]["state"]["ledger"]["committed"], 1);
}
#[test]
fn valid_local_plan_bytes_are_not_mistaken_for_generated_tokens() {
    let mut spec = scoped_spec();
    spec["spec"]["scope"]["sources"]
        .as_array_mut()
        .unwrap()
        .push(json!({"originalId":"source-c","revision":1}));
    spec["spec"]["scope"]["sourceVersions"].as_array_mut().unwrap().push(json!({"sourceId":"source-c","contentRevision":1,"rowRevision":1,"contentDigest":"content-c","tombstoneGeneration":0}));
    spec["spec"]["records"]
        .as_array_mut()
        .unwrap()
        .push(synthetic_record("source-c"));
    let r = flight_from_spec(spec);
    let step = json!({"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1},{"originalId":"source-b","revision":1},{"originalId":"source-c","revision":1}]});
    let output = json!({"type":"plan","steps":[step.clone(),step.clone(),step.clone(),step]});
    assert!(serde_json::to_vec(&output).unwrap().len() > 512);
    let next = advance(&r["result"]["state"], success_event(&r, output), 1300);
    assert_eq!(next["result"]["effect"]["kind"], "read_tool");
}
#[test]
fn local_output_measurement_binds_returned_text_configuration_time_and_token_limit() {
    for (field, value) in [
        ("rawSha256", json!("wrong")),
        ("payloadSha256", json!("foreign")),
        ("modelConfigDigest", json!("foreign")),
        ("finishedAtMs", json!(1301)),
        ("totalTokens", json!(257)),
    ] {
        let r = in_flight();
        let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
        event["observation"]["outputTokenUpperBound"][field] = value;
        let result = advance(&r["result"]["state"], event, 1300);
        assert_eq!(
            result["result"]["state"]["reason"],
            if field == "totalTokens" {
                "output_token_limit_exceeded"
            } else {
                "local_output_tokens_unverified"
            }
        );
        assert_eq!(result["result"]["state"]["ledger"]["committed"], 1);
        assert!(result["result"]["view"]["artifact"].is_null());
    }
}
#[test]
fn structured_task_envelope_and_unverified_sdk_fail_closed() {
    let mut p = policy();
    p["policy"]["input"]["outputTokens"] = json!(513);
    assert_eq!(run(&p)["result"]["reason"], "task_envelope_exceeded");
    p = policy();
    p["policy"]["host"]["sdkVersion"] = json!("future");
    assert_eq!(run(&p)["result"]["reason"], "sdk_contract_unverified");
}

fn explain_policy() -> Value {
    let mut p = policy()["policy"].clone();
    p["task"] = json!("explain");
    bind_policy(&mut p);
    p["input"]["inputTokenUpperBound"] = json!(1024);
    p
}
fn start_spec() -> Value {
    json!({"schemaVersion":1,"operation":"runtime_start","spec":{
        "runId":"run-1","ownerId":"owner-1","kind":"text_goal",
        "lease":{"generation":1,"expiresAtMs":60000},
        "scope":{"digest":"digest-1","epoch":4,"sourceRevision":7,
            "cloudAi":true,"sync":false,"share":false,"serverSequence":10,"sourceVersions":[]},
        "nowMs":1000,"deadlineMs":46000,"stopAtMs":90000,
        "policies":[policy()["policy"].clone(),explain_policy()],"inputRef":"query-1","inputText":"Find saved references."
    }})
}

// A2: exercise the real Core workflow, with SDK I/O represented only by its
// versioned observation. No model, account, or Android host is invoked here.
fn android_hybrid_typed_in_flight() -> Value {
    android_hybrid_typed_in_flight_ready(true)
}
fn android_hybrid_typed_in_flight_ready(ready: bool) -> Value {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["host"]["platform"] = json!("android");
        p["host"]["surface"] = json!("firebase_android");
        p["host"]["sdkVersion"] = json!("18.2.0+ondevice16.0.0-beta08");
        p["host"]["localReady"] = json!(ready);
        p["host"]["noCloudGuardVerified"] = json!(ready);
        p["transportId"] = json!("android-text-hybrid-v1");
        p["modelProfile"]["id"] = json!("android-text-hybrid-v1");
        p["modelProfile"]["localModel"] = json!("nano-v4-synthetic");
        p["modelProfile"]["modalities"] = json!(["text"]);
        p["modelProfile"]["thinkingLevel"] = Value::Null;
        p["dispatchBound"]["maximum"] = json!(2);
        p["dispatchBound"]["cloudMaximum"] = json!(1);
        p["dispatchBound"]["binding"]["modelProfileId"] = json!("android-text-hybrid-v1");
        p["remainingStageAttempts"] = json!(2);
        bind_policy(p);
    }
    let r = run(&spec);
    assert_eq!(r["ok"], true, "{r}");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["effect"]["kind"], "reserve_attempts", "{r}");
    assert_eq!(r["result"]["effect"]["attempts"], if ready { 2 } else { 1 });
    assert_eq!(r["result"]["effect"]["cloudAttempts"], 1);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"android-hybrid-reservation"}),
        1200,
    );
    assert_eq!(r["result"]["effect"]["kind"], "invoke_sdk", "{r}");
    r
}

fn android_hybrid_typed_event(r: &Value, source: &str) -> Value {
    use sha2::{Digest, Sha256};
    let object = json!({"type":"plan","steps":[]});
    let object_sha: String = Sha256::digest(serde_json::to_vec(&object).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let request = &r["result"]["effect"]["request"];
    json!({"type":"sdk_typed_plan_returned_v2","effectId":r["result"]["effect"]["id"],
        "request":request,"provenance":source,"typedObject":object,
        "typedReceipt":{"candidateCount":1,"sdkFinish":0,"typedObjectSha256":object_sha},
        "observation":{"sdkVersion":request["sdkVersion"],
            "modelId":request["modelProfile"][if source=="on_device" {"localModel"} else {"cloudModel"}],
            "startedAtMs":1200,"finishedAtMs":1300,"traceId":"android-hybrid-synthetic",
            "usage":null,"rawSha256":null}})
}

#[test]
fn android_hybrid_typed_local_settles_unused_cloud_without_inventing_usage() {
    let r = android_hybrid_typed_in_flight();
    let next = advance(
        &r["result"]["state"],
        android_hybrid_typed_event(&r, "on_device"),
        1300,
    );
    assert_eq!(next["ok"], true, "{next}");
    let ledger = &next["result"]["state"]["ledger"];
    assert_eq!(ledger["limit"], 2);
    assert_eq!(ledger["logicalCalls"], 1);
    assert_eq!(ledger["observedLocal"], 1);
    assert_eq!(ledger["observedCloud"], 0);
    assert_eq!(ledger["unknown"], 0);
    assert_eq!(
        next["result"]["state"]["reservations"][0]["verifiedUnused"],
        1
    );
}

#[test]
fn android_hybrid_typed_cloud_keeps_unobserved_local_attempt_unknown() {
    let r = android_hybrid_typed_in_flight();
    let next = advance(
        &r["result"]["state"],
        android_hybrid_typed_event(&r, "in_cloud"),
        1300,
    );
    assert_eq!(next["ok"], true, "{next}");
    let ledger = &next["result"]["state"]["ledger"];
    assert_eq!(ledger["limit"], 2);
    assert_eq!(ledger["logicalCalls"], 1);
    assert_eq!(ledger["observedLocal"], 0);
    assert_eq!(ledger["observedCloud"], 1);
    assert_eq!(ledger["unknown"], 1);
    assert_eq!(
        next["result"]["state"]["reservations"][0]["verifiedUnused"],
        0
    );
}

#[test]
fn android_hybrid_typed_cloud_subset_settles_one_and_rejects_a_local_result() {
    let r = android_hybrid_typed_in_flight_ready(false);
    assert_eq!(r["result"]["effect"]["request"]["mode"], "only_in_cloud");
    let next = advance(
        &r["result"]["state"],
        android_hybrid_typed_event(&r, "in_cloud"),
        1300,
    );
    assert_eq!(next["ok"], true, "{next}");
    assert_eq!(next["result"]["state"]["ledger"]["observedCloud"], 1);
    assert_eq!(next["result"]["state"]["ledger"]["unknown"], 0);
    let wrong = advance(
        &r["result"]["state"],
        android_hybrid_typed_event(&r, "on_device"),
        1300,
    );
    assert_eq!(wrong["ok"], false, "{wrong}");
    assert_eq!(wrong["error"]["code"], "invalid_state");
}

#[test]
fn android_hybrid_typed_unknown_source_keeps_both_attempts_unknown_without_a_result() {
    let r = android_hybrid_typed_in_flight();
    let next = advance(
        &r["result"]["state"],
        android_hybrid_typed_event(&r, "unknown"),
        1300,
    );
    assert_eq!(next["ok"], true, "{next}");
    assert_eq!(next["result"]["state"]["ledger"]["unknown"], 2);
    assert_eq!(next["result"]["state"]["ledger"]["committed"], 0);
    assert!(next["result"]["view"]["artifact"].is_null());
}

#[test]
fn android_hybrid_typed_rejects_legacy_completion_or_host_supplied_unused_counts() {
    let r = android_hybrid_typed_in_flight();
    let mut legacy = android_hybrid_typed_event(&r, "on_device");
    legacy["type"] = json!("sdk_typed_plan_returned_v1");
    legacy.as_object_mut().unwrap().remove("provenance");
    let rejected = advance(&r["result"]["state"], legacy, 1300);
    assert_eq!(rejected["ok"], false, "{rejected}");
    let mut forged = android_hybrid_typed_event(&r, "in_cloud");
    forged["verifiedUnused"] = json!(1);
    let rejected = advance(&r["result"]["state"], forged, 1300);
    assert_eq!(rejected["ok"], false, "{rejected}");
}

#[test]
fn android_hybrid_typed_object_must_match_its_observed_hash() {
    let r = android_hybrid_typed_in_flight();
    let mut forged = android_hybrid_typed_event(&r, "on_device");
    forged["typedObject"]["steps"] = json!([{"tool":"read_saved_source","sources":[]}]);
    let rejected = advance(&r["result"]["state"], forged, 1300);
    assert_eq!(rejected["ok"], false, "{rejected}");
    assert_eq!(rejected["error"]["code"], "invalid_state");
}
fn advance(state: &Value, event: Value, now: u64) -> Value {
    let result = run(
        &json!({"schemaVersion":1,"operation":"runtime_advance","state":state,
        "expectedRevision":state["revision"],"nowMs":now,
        "authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,
            "sourceRevision":7,"cloudAi":state["spec"]["scope"]["cloudAi"],"sync":state["spec"]["scope"]["sync"],"share":state["spec"]["scope"]["share"],
            "deleted":false,"observedAtMs":now,"leaseGeneration":1,"serverSequence":10,"sourceVersions":state["spec"]["scope"]["sourceVersions"]},"event":event}),
    );
    // Most lifecycle helpers assume a measured request. The dedicated raw-API
    // regressions below separately exercise omission, rejection and stale data.
    if result["result"]["effect"]["kind"] == "measure_input" {
        let r = &result["result"]["effect"]["request"];
        let mode = r["mode"].as_str().unwrap();
        let mut measurements = Vec::new();
        for cloud in [false, true] {
            if (cloud && mode == "only_on_device") || (!cloud && mode == "only_in_cloud") {
                continue;
            }
            let media_hash = if r["media"].is_null() {
                Value::Null
            } else {
                use sha2::{Digest, Sha256};
                json!(
                    Sha256::digest(serde_json::to_vec(&r["media"]).unwrap())
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                )
            };
            measurements.push(json!({"method":if cloud {"firebase_cloud_count_tokens"} else if r["surface"]=="firebase_android" {if r["transportId"]=="android-text-hybrid-v1" {"ml_kit_android_typed_plan_count_tokens_v1"} else {"firebase_android_on_device_count_tokens"}} else if r["surface"]=="firebase_apple" {"apple_system_token_count"} else {"chrome_prompt_measure_context"},
                "payloadSha256":r["payload"]["sha256"],"mediaSha256":media_hash,"sdkVersion":r["sdkVersion"],
                "modelId":r["modelProfile"][if cloud {"cloudModel"} else {"localModel"}],"modelConfigDigest":r["modelProfile"]["configDigest"],
                "totalTokens":1,"startedAtMs":now,"finishedAtMs":now,"completeEnvelope":true,"responseSha256":"a".repeat(64)}));
        }
        return advance(
            &result["result"]["state"],
            json!({"type":"input_measured","effectId":result["result"]["effect"]["id"],"measurements":measurements}),
            now,
        );
    }
    result
}
#[test]
fn workflow_starts_with_authority_not_a_model_call() {
    let r = run(&start_spec());
    assert_eq!(r["result"]["effect"]["kind"], "refresh_authority");
    assert_eq!(r["result"]["state"]["revision"], 1);
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 0);
}
#[test]
fn actual_input_measurement_is_a_rust_owned_effect_before_any_reservation_or_generation() {
    let r = run(&start_spec());
    let mut req = input_admission_request(&r["result"]["state"], 12, 1100);
    req.as_object_mut().unwrap().remove("measurements");
    req["operation"] = json!("runtime_advance");
    req["event"] = json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]});
    let measured = run(&req);
    assert_eq!(measured["result"]["effect"]["kind"], "measure_input");
    assert_eq!(measured["result"]["state"]["ledger"]["reserved"], 0);
    assert_eq!(measured["result"]["state"]["ledger"]["logicalCalls"], 0);
    let bypass = advance(
        &measured["result"]["state"],
        success_event(&measured, json!({"type":"plan","steps":[]})),
        1200,
    );
    assert_eq!(bypass["error"]["code"], "invalid_state");
}
#[test]
fn sdk_completion_and_restore_cannot_bypass_the_stored_input_admission() {
    let r = in_flight();
    let mut state = r["result"]["state"].clone();
    state["inputRequest"] = Value::Null;
    state["inputMeasurements"] = json!([]);
    let next = advance(
        &state,
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    assert_eq!(next["result"]["state"]["reason"], "input_not_admitted");
    assert_eq!(next["result"]["state"]["ledger"]["committed"], 1);
    assert!(next["result"]["view"]["artifact"].is_null());
    let mut request = input_admission_request(&state, 12, 1300);
    request.as_object_mut().unwrap().remove("measurements");
    request["operation"] = json!("runtime_prepare_effect");
    let next = run(&request);
    assert_ne!(next["result"]["effect"]["kind"], "invoke_sdk");
    assert_eq!(next["result"]["state"]["reason"], "input_not_admitted");
}

#[test]
fn rejected_measurement_is_retained_without_reserving_or_calling_a_model() {
    let r = run(&start_spec());
    let mut request = input_admission_request(&r["result"]["state"], 12, 1100);
    request.as_object_mut().unwrap().remove("measurements");
    request["operation"] = json!("runtime_advance");
    request["event"] = json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]});
    let r = run(&request);
    let mut measured = input_admission_request(&r["result"]["state"], 1025, 1300);
    let mut local = measured["measurements"][0].clone();
    local["method"] = json!("chrome_prompt_measure_context");
    local["modelId"] = json!("chrome-managed");
    measured["measurements"].as_array_mut().unwrap().push(local);
    request["state"] = r["result"]["state"].clone();
    request["expectedRevision"] = r["result"]["state"]["revision"].clone();
    request["nowMs"] = json!(1300);
    request["authority"]["observedAtMs"] = json!(1300);
    request["event"] = json!({"type":"input_measured","effectId":r["result"]["effect"]["id"],"measurements":measured["measurements"]});
    let denied = run(&request);
    assert_eq!(
        denied["result"]["state"]["reason"],
        "input_token_limit_exceeded"
    );
    assert_eq!(denied["result"]["state"]["ledger"]["reserved"], 0);
    assert_eq!(denied["result"]["state"]["ledger"]["logicalCalls"], 0);
    assert_eq!(
        denied["result"]["state"]["inputMeasurements"][0]["totalTokens"],
        1025
    );
}
fn reserved_flow() -> Value {
    let r = run(&start_spec());
    let s = &r["result"]["state"];
    advance(
        s,
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    )
}
#[test]
fn workflow_reserves_atomically_before_sdk_dispatch() {
    let r = reserved_flow();
    assert_eq!(r["result"]["effect"]["kind"], "reserve_attempts");
    assert_eq!(r["result"]["effect"]["attempts"], 1);
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 1);
    let s = &r["result"]["state"];
    let v = advance(
        s,
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    );
    assert_eq!(v["result"]["effect"]["kind"], "invoke_sdk");
    assert_eq!(v["result"]["state"]["status"], "in_flight");
}
#[test]
fn workflow_rejects_wrong_effect_stale_revision_and_changed_scope() {
    let r = run(&start_spec());
    let s = &r["result"]["state"];
    let bad = advance(
        s,
        json!({"type":"authority_refreshed","effectId":"foreign-effect"}),
        1100,
    );
    assert_eq!(bad["error"]["code"], "invalid_state");
    let mut req = json!({"schemaVersion":1,"operation":"runtime_advance","state":s,
        "expectedRevision":0,"nowMs":1100,"authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,"cloudAi":true,"sync":false,"share":false,"deleted":false,"observedAtMs":1100,"leaseGeneration":1,"serverSequence":10,"sourceVersions":[]},
        "event":{"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}});
    assert_eq!(run(&req)["error"]["code"], "stale_revision");
    req["expectedRevision"] = json!(1);
    req["authority"]["epoch"] = json!(5);
    let v = run(&req);
    assert_eq!(v["result"]["state"]["status"], "invalidated");
    assert!(v["result"]["effect"].is_null());
}
#[test]
fn workflow_does_not_dispatch_after_deadline_or_permit_expiry() {
    let r = reserved_flow();
    let s = &r["result"]["state"];
    let v = advance(
        s,
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        32000,
    );
    assert_eq!(v["result"]["state"]["status"], "expired");
    assert_ne!(v["result"]["effect"]["kind"], "invoke_sdk");
}
#[test]
fn restored_sdk_outbox_and_token_admission_expire_with_the_reservation_permit() {
    let r = in_flight();
    let state = &r["result"]["state"];
    let mut request = input_admission_request(state, 12, 31_100);
    request["operation"] = json!("runtime_prepare_effect");
    request.as_object_mut().unwrap().remove("measurements");
    let prepared = run(&request);
    assert_ne!(prepared["result"]["effect"]["kind"], "invoke_sdk");
    assert_eq!(
        prepared["result"]["state"]["terminalAfterCleanup"],
        "expired"
    );
    assert_eq!(prepared["result"]["state"]["ledger"]["unknown"], 1);
    assert_eq!(
        input_admission(state, 12, 31_100)["result"]["reason"],
        "execution_expired"
    );
}

#[test]
fn explain_failures_commit_current_evidence_templates_without_another_model_call() {
    for failure in ["safety", "network", "truncated", "invalid_citation"] {
        let r = explaining_known_source(true);
        let event = match failure {
            "safety" | "network" => {
                json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":failure,"noDispatchVerified":false})
            }
            "truncated" => {
                let mut e = success_event(
                    &r,
                    json!({"type":"explain","claim":{"placeId":"gangmun","visited":true,"sources":[]}}),
                );
                e["finishReason"] = json!("max_tokens");
                e
            }
            _ => success_event(
                &r,
                json!({"type":"explain","claim":{"placeId":"gangmun","visited":true,"sources":[{"originalId":"unread-source","revision":1}]}}),
            ),
        };
        let next = advance(&r["result"]["state"], event, 1700);
        assert_eq!(
            next["result"]["effect"]["kind"], "commit_artifact",
            "{failure}: {next}"
        );
        let a = &next["result"]["effect"]["artifact"];
        assert_eq!(a["answer"]["origin"], "deterministic_template");
        assert_eq!(a["answer"]["visited"], true);
        assert_eq!(a["answer"]["sources"][0]["originalId"], "source-a");
        assert_eq!(
            a["answer"]["modelOutputRejected"],
            matches!(failure, "truncated" | "invalid_citation")
        );
        assert_eq!(a["omissions"].as_array().unwrap().len(), 1);
        assert_eq!(next["result"]["state"]["ledger"]["logicalCalls"], 2);
    }
}
#[test]
fn workflow_cancellation_keeps_unknown_consumption_and_requires_cleanup_ack() {
    let r = reserved_flow();
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    );
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    assert_eq!(c["result"]["state"]["status"], "cancelling");
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation");
    assert_eq!(c["result"]["state"]["ledger"]["unknown"], 1);
    let v = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        50000,
    );
    assert_eq!(v["result"]["state"]["status"], "cleanup_failed");
}
#[test]
fn cancelling_a_pending_reservation_cleans_the_operation_and_releases_a_late_owned_receipt() {
    let r = reserved_flow();
    let reservation_effect = r["result"]["effect"]["id"].clone();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation");
    assert_eq!(c["result"]["effect"]["targetEffectId"], reservation_effect);
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1300,
    );
    assert_eq!(c["result"]["state"]["status"], "cancelled");
    let late = advance(
        &c["result"]["state"],
        json!({"type":"reservation_committed","effectId":reservation_effect,"receiptId":"late-owned-receipt"}),
        1400,
    );
    assert_eq!(late["result"]["effect"]["kind"], "release_reservation");
    assert_eq!(late["result"]["effect"]["receiptId"], "late-owned-receipt");
    assert_eq!(late["result"]["state"]["ledger"]["logicalCalls"], 0);
    assert_eq!(late["result"]["state"]["ledger"]["unknown"], 1);
    let foreign = advance(
        &c["result"]["state"],
        json!({"type":"reservation_committed","effectId":"foreign:2","receiptId":"foreign"}),
        1400,
    );
    assert_eq!(foreign["error"]["code"], "invalid_state");
}
#[test]
fn verified_no_dispatch_releases_the_store_reservation_before_refund_or_template() {
    for explain in [false, true] {
        let r = if explain {
            explaining_known_source(true)
        } else {
            in_flight()
        };
        let now = r["result"]["effect"]["request"]["dispatchedAtMs"]
            .as_u64()
            .unwrap()
            + 100;
        let failed = advance(
            &r["result"]["state"],
            json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":"app_check","noDispatchVerified":true}),
            now,
        );
        assert_eq!(failed["result"]["effect"]["kind"], "release_reservation");
        assert_eq!(failed["result"]["state"]["ledger"]["reserved"], 1);
        assert_eq!(failed["result"]["state"]["ledger"]["unknown"], 0);
        assert_eq!(failed["result"]["view"]["cleanupRequired"], true);
        let released = advance(
            &failed["result"]["state"],
            json!({"type":"cleanup_finished","effectId":failed["result"]["effect"]["id"],"success":true}),
            now + 100,
        );
        assert_eq!(released["result"]["state"]["ledger"]["reserved"], 0);
        assert_eq!(
            released["result"]["state"]["reservations"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["verifiedUnused"],
            1
        );
        if explain {
            assert_eq!(released["result"]["effect"]["kind"], "commit_artifact");
        } else {
            assert_eq!(released["result"]["state"]["status"], "failed");
        }
    }
}
#[test]
fn cancelling_an_sdk_outbox_closes_its_store_permit_without_refunding_unknown_consumption() {
    let r = in_flight();
    let r = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let released = advance(
        &r["result"]["state"],
        json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
        1400,
    );
    assert_eq!(released["result"]["effect"]["kind"], "release_reservation");
    assert_eq!(
        released["result"]["effect"]["disposition"],
        "unknown_consumption"
    );
    let done = advance(
        &released["result"]["state"],
        json!({"type":"cleanup_finished","effectId":released["result"]["effect"]["id"],"success":true}),
        1500,
    );
    assert_eq!(done["result"]["state"]["status"], "cancelled");
    assert_eq!(done["result"]["state"]["ledger"]["unknown"], 1);
    assert!(done["result"]["state"]["reservationReceipt"].is_null());
}

fn in_flight() -> Value {
    let r = reserved_flow();
    advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    )
}
fn success_event(result: &Value, output: Value) -> Value {
    use sha2::{Digest, Sha256};
    let raw = match &output {
        Value::String(raw) => raw.as_bytes().to_vec(),
        value => serde_json::to_vec(value).unwrap(),
    };
    let raw_sha = Sha256::digest(&raw)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    json!({"type":"sdk_completed","effectId":result["result"]["effect"]["id"],
        "request":result["result"]["effect"]["request"],
        "observation":{"sdkVersion":"13.3.0","modelId":"chrome-managed","startedAtMs":result["result"]["effect"]["request"]["dispatchedAtMs"],"finishedAtMs":result["result"]["effect"]["request"]["dispatchedAtMs"],"usage":null,"traceId":"sdk-trace-1",
          "outputTokenUpperBound":{"method":"chrome_prompt_measure_output_upper","rawSha256":raw_sha,"payloadSha256":result["result"]["effect"]["request"]["payload"]["sha256"],
          "modelConfigDigest":result["result"]["effect"]["request"]["modelProfile"]["configDigest"],"totalTokens":1,
          "startedAtMs":result["result"]["effect"]["request"]["dispatchedAtMs"],"finishedAtMs":result["result"]["effect"]["request"]["dispatchedAtMs"],"responseSha256":"a".repeat(64)}},
        "provenance":"on_device","observedLocal":1,"observedCloud":0,"verifiedUnused":0,
        "finishReason":"stop","output":output})
}
#[test]
fn complete_text_flow_is_orchestrated_in_rust_and_commits_only_checked_answer() {
    let r = in_flight();
    let plan = success_event(&r, json!({"type":"plan","steps":[]}));
    let r = advance(&r["result"]["state"], plan, 1300);
    assert_eq!(r["result"]["effect"]["kind"], "refresh_authority");
    assert_eq!(r["result"]["state"]["ledger"]["committed"], 1);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1500,
    );
    assert_eq!(r["result"]["effect"]["task"], "explain");
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{"placeId":"gangmun","visited":false,"sources":[]}}),
        ),
        1600,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    assert_eq!(
        r["result"]["effect"]["artifact"]["answer"]["status"],
        "insufficient_evidence"
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"commit-1","records":[]}),
        1700,
    );
    assert_eq!(r["result"]["state"]["status"], "completed");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 2);
    assert!(r["result"]["effect"].is_null());
}
#[test]
fn sdk_generation_failure_does_not_create_an_application_fallback_call() {
    for error in [
        "rate_limited",
        "safety",
        "network",
        "app_check",
        "unavailable",
    ] {
        let r = in_flight();
        let s = &r["result"]["state"];
        let v = advance(
            s,
            json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":error,"noDispatchVerified":false}),
            1300,
        );
        assert_eq!(v["result"]["state"]["status"], "failed");
        assert_eq!(v["result"]["state"]["ledger"]["unknown"], 1);
        assert_eq!(v["result"]["state"]["ledger"]["logicalCalls"], 1);
        assert!(v["result"]["effect"].is_null());
    }
}
#[test]
fn privacy_violation_and_unverifiable_provenance_cannot_publish_output() {
    let mut spec = start_spec();
    spec["spec"]["scope"]["cloudAi"] = json!(false);
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["dispatchBound"]["binding"]["mode"] = json!("only_on_device");
    }
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    );
    let mut e = success_event(&r, json!({"type":"plan","steps":[]}));
    e["provenance"] = json!("in_cloud");
    e["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
    e["observedCloud"] = json!(1);
    e["observedLocal"] = json!(0);
    let v = advance(&r["result"]["state"], e, 1300);
    assert_eq!(v["result"]["state"]["status"], "privacy_violation");
    assert!(v["result"]["effect"].is_null());
    let r = in_flight();
    let mut e = success_event(&r, json!({"type":"plan","steps":[]}));
    e["provenance"] = json!("unknown");
    let v = advance(&r["result"]["state"], e, 1300);
    assert_eq!(v["result"]["state"]["status"], "failed");
    assert!(v["result"]["effect"].is_null());
}
#[test]
fn provider_plan_cannot_request_unknown_source_or_arbitrary_tool() {
    let r = in_flight();
    let e = success_event(
        &r,
        json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"foreign-source","revision":1}]}]}),
    );
    let v = advance(&r["result"]["state"], e, 1300);
    assert_eq!(v["result"]["state"]["status"], "failed");
    assert_eq!(v["result"]["state"]["reason"], "invalid_task_output");
    let e = success_event(
        &r,
        json!({"type":"plan","steps":[{"tool":"send_email","sources":[]}]}),
    );
    assert_eq!(
        advance(&r["result"]["state"], e, 1300)["result"]["state"]["reason"],
        "invalid_task_output"
    );
}

#[test]
fn sdk_effect_carries_prior_rust_validated_context_for_next_step() {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("ptt_goal");
    spec["spec"]["media"] = json!({"contextRef":"query-1","clockDomain":"synthetic-monotonic",
        "acquisitionStartMs":0,"acquisitionEndMs":1000,"frames":[],"audioSegments":[
            {"id":"query-1","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
             "mimeType":"audio/wav","startMs":0,"endMs":1000,"serializedBytes":500}]});
    let mut asr = policy()["policy"].clone();
    asr["task"] = json!("ptt_asr");
    asr["input"]["audioMs"] = json!(1000);
    asr["mode"] = json!("only_in_cloud");
    bind_policy(&mut asr);
    spec["spec"]["policies"].as_array_mut().unwrap().push(asr);
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"asr-1"}),
        1200,
    );
    let mut e = success_event(
        &r,
        json!({"type":"transcript","inputRef":"query-1","text":"Find my saved beach references.","uncertainty":"low","method":"speech_transcription"}),
    );
    e["provenance"] = json!("in_cloud");
    e["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
    e["observedLocal"] = json!(0);
    e["observedCloud"] = json!(1);
    let r = advance(&r["result"]["state"], e, 1300);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"plan-1"}),
        1500,
    );
    assert_eq!(
        r["result"]["effect"]["context"]["transcripts"][0]["text"],
        "Find my saved beach references."
    );
}
#[test]
fn corrupt_snapshot_counters_and_pending_ids_are_rejected_without_panicking() {
    let r = reserved_flow();
    let mut s = r["result"]["state"].clone();
    s["ledger"]["logicalCalls"] = json!(65535);
    assert_eq!(
        advance(
            &s,
            json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"r-1"}),
            1200
        )["error"]["code"],
        "invalid_state"
    );
    let mut s = r["result"]["state"].clone();
    s["pending"]["id"] = json!("forged-other-run");
    assert_eq!(
        advance(
            &s,
            json!({"type":"reservation_committed","effectId":"forged-other-run","receiptId":"r-1"}),
            1200
        )["error"]["code"],
        "invalid_state"
    );
}

#[test]
fn cleanup_failure_remains_visible_and_explicit_retry_never_restarts_inference() {
    let r = in_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let f = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        1400,
    );
    assert_eq!(f["result"]["view"]["cleanupRequired"], true);
    assert!(f["result"]["effect"].is_null());
    let r = advance(&f["result"]["state"], json!({"type":"retry_cleanup"}), 1500);
    assert_eq!(r["result"]["effect"]["kind"], "cancel_operation");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
        50000,
    );
    assert_eq!(r["result"]["effect"]["kind"], "release_reservation");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
        50100,
    );
    assert_eq!(r["result"]["view"]["cleanupRequired"], false);
    assert_eq!(r["result"]["state"]["status"], "cancelled");
    assert_eq!(r["result"]["state"]["ledger"]["unknown"], 1);
}
#[test]
fn a_noop_tick_does_not_reissue_an_sdk_effect() {
    let r = in_flight();
    let t = advance(&r["result"]["state"], json!({"type":"tick"}), 1300);
    assert_eq!(t["result"]["state"]["status"], "in_flight");
    assert!(t["result"]["effect"].is_null());
    assert_eq!(
        t["result"]["state"]["pending"]["id"],
        r["result"]["effect"]["id"]
    );
    assert_eq!(t["result"]["state"]["ledger"]["logicalCalls"], 1);
}

#[test]
fn dispatch_evidence_from_a_different_configuration_cannot_authorize_a_call() {
    for (field, value) in [
        ("sdkVersion", json!("13.2.0")),
        ("mode", json!("only_in_cloud")),
        ("task", json!("explain")),
        ("transportId", json!("retrying-transport")),
        ("modelConfigDigest", json!("another-config")),
        ("modelProfileId", json!("another-profile")),
        ("features", json!(["streaming"])),
    ] {
        let mut p = policy();
        p["policy"]["dispatchBound"]["binding"][field] = value;
        assert_eq!(
            run(&p)["result"]["reason"],
            "dispatch_bound_unverified",
            "{field}"
        );
    }
}
#[test]
fn model_profiles_do_not_invent_modality_or_feature_support() {
    let mut p = policy();
    p["policy"]["modelProfile"]["inputTokenLimit"] = json!(100);
    assert_eq!(run(&p)["result"]["reason"], "model_profile_unsupported");
    let mut p = policy();
    p["policy"]["mode"] = json!("only_in_cloud");
    p["policy"]["features"] = json!(["grounding_search"]);
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["reason"], "model_profile_unsupported");
    let mut p = policy();
    p["policy"]["modelProfile"] = Value::Null;
    assert_eq!(run(&p)["result"]["reason"], "model_profile_unverified");
}

#[test]
fn authority_from_a_different_lease_cannot_dispatch_or_publish() {
    let r = reserved_flow();
    let s = &r["result"]["state"];
    let mut request = json!({"schemaVersion":1,"operation":"runtime_advance","state":s,
        "expectedRevision":s["revision"],"nowMs":1200,
        "authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,
            "cloudAi":true,"sync":false,"share":false,"deleted":false,"observedAtMs":1200,
            "leaseGeneration":2,"serverSequence":10,"sourceVersions":[]},
        "event":{"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}});
    assert_eq!(run(&request)["result"]["state"]["status"], "invalidated");
    request["authority"]["leaseGeneration"] = json!(1);
    request["nowMs"] = json!(60000);
    request["authority"]["observedAtMs"] = json!(60000);
    assert_eq!(run(&request)["result"]["state"]["status"], "invalidated");
}
#[test]
fn sdk_effect_freezes_model_config_lease_and_absolute_deadline() {
    let r = in_flight();
    let request = &r["result"]["effect"]["request"];
    assert_eq!(request["runId"], "run-1");
    assert_eq!(request["leaseGeneration"], 1);
    assert_eq!(request["modelProfile"]["configDigest"], "config-1");
    assert_eq!(request["sdkVersion"], "13.3.0");
    assert_eq!(request["mode"], "prefer_on_device");
    assert_eq!(request["task"], "plan");
    assert_eq!(request["deadlineMs"], 46000);
    assert_eq!(request["dispatchedAtMs"], 1200);
}
#[test]
fn sdk_result_identity_and_usage_are_preserved_without_inventing_missing_usage() {
    let r = in_flight();
    let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
    event["observation"] = json!({"sdkVersion":"13.3.0","modelId":"chrome-managed",
        "startedAtMs":1200,"finishedAtMs":1250,"usage":null,"traceId":"sdk-trace-1"});
    let completed = advance(&r["result"]["state"], event.clone(), 1300);
    assert_eq!(
        completed["result"]["state"]["traces"][0]["observation"]["modelId"],
        "chrome-managed"
    );
    assert!(completed["result"]["state"]["traces"][0]["observation"]["usage"].is_null());
    event["request"]["modelProfile"]["configDigest"] = json!("foreign-config");
    assert_eq!(
        advance(&r["result"]["state"], event, 1300)["error"]["code"],
        "invalid_state"
    );
}
#[test]
fn a_completed_sdk_response_after_revocation_retains_accounting_without_publishing_or_cancelling_it()
 {
    for late in [false, true] {
        let r = in_flight();
        let state = &r["result"]["state"];
        let now = if late { 47_000 } else { 1300 };
        let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
        event["provenance"] = json!("in_cloud");
        event["observedLocal"] = json!(0);
        event["observedCloud"] = json!(1);
        event["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
        event["observation"]["usage"] =
            json!({"inputTokens":900,"outputTokens":40,"thinkingTokens":null,"cachedTokens":null});
        let mut request = input_admission_request(state, 12, now);
        request.as_object_mut().unwrap().remove("measurements");
        request["operation"] = json!("runtime_advance");
        request["event"] = event;
        if !late {
            request["authority"]["cloudAi"] = json!(false);
        }
        let next = run(&request);
        assert!(next["result"]["effect"].is_null(), "{next}");
        assert_eq!(
            next["result"]["state"]["status"],
            if late { "expired" } else { "invalidated" }
        );
        assert_eq!(next["result"]["state"]["ledger"]["committed"], 1);
        assert_eq!(next["result"]["state"]["ledger"]["unknown"], 0);
        assert_eq!(
            next["result"]["state"]["traces"][0]["observation"]["usage"]["inputTokens"],
            900
        );
        assert!(next["result"]["view"]["artifact"].is_null());
    }
}

fn scoped_spec() -> Value {
    let mut spec = start_spec();
    spec["spec"]["scope"]["sources"] = json!([
        {"originalId":"source-a","revision":1},{"originalId":"source-b","revision":1}]);
    spec["spec"]["scope"]["sourceVersions"] = json!([
        {"sourceId":"source-a","contentRevision":1,"rowRevision":1,"contentDigest":"content-a","tombstoneGeneration":0},
        {"sourceId":"source-b","contentRevision":1,"rowRevision":1,"contentDigest":"content-b","tombstoneGeneration":0}]);
    spec["spec"]["records"] = json!([synthetic_record("source-a"), synthetic_record("source-b")]);
    spec
}
#[test]
fn independent_source_access_and_judgment_counters_each_withhold_pending_inference() {
    let mut spec = scoped_spec();
    spec["spec"]["scope"]["sourceVersions"][0]["rowRevision"] = json!(7);
    spec["spec"]["scope"]["sourceVersions"][0]["accessEpoch"] = json!(3);
    spec["spec"]["scope"]["sourceVersions"][0]["judgmentRevision"] = json!(1);
    let r = flight_from_spec(spec);
    for (field, changed) in [
        ("rowRevision", 8),
        ("accessEpoch", 4),
        ("judgmentRevision", 2),
    ] {
        let state = &r["result"]["state"];
        let mut versions = state["spec"]["scope"]["sourceVersions"].clone();
        versions[0][field] = json!(changed);
        let result = run(
            &json!({"schemaVersion":1,"operation":"runtime_prepare_effect","state":state,"expectedRevision":state["revision"],"nowMs":1300,
            "authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,"cloudAi":true,"sync":false,"share":false,"deleted":false,"observedAtMs":1300,"leaseGeneration":1,"serverSequence":10,"sourceVersions":versions}}),
        );
        assert_eq!(result["ok"], true, "{field}: {result}");
        assert_ne!(
            result["result"]["effect"]["kind"], "invoke_sdk",
            "{field}: {result}"
        );
        assert!(
            result["result"]["view"]["artifact"].is_null(),
            "{field}: {result}"
        );
    }
}
fn synthetic_record(id: &str) -> Value {
    json!({"original":{"id":id,"kind":"note","capturedAt":"2026-11-14T00:00:00Z"},
        "revision":1,"deleted":false,"interpretation":null,"correction":null,"visit":null})
}
fn flight_from_spec(spec: Value) -> Value {
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    )
}
fn reading_source_a() -> Value {
    let r = flight_from_spec(scoped_spec());
    advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[
        {"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    )
}
#[test]
fn a_read_tool_cannot_return_another_source_from_the_wider_consent_scope() {
    let r = reading_source_a();
    assert_eq!(r["result"]["effect"]["kind"], "read_tool");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],
        "success":true,"receiptId":"read-1","records":[synthetic_record("source-b")]}),
        1400,
    );
    assert_eq!(r["result"]["state"]["reason"], "unscoped_tool_result");
}
#[test]
fn actual_tool_results_reach_the_next_sdk_request_and_constrain_citations() {
    let r = reading_source_a();
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],
        "success":true,"receiptId":"read-1","records":[synthetic_record("source-a")]}),
        1400,
    );
    assert_eq!(
        r["result"]["state"]["artifact"]["readResults"][0]["records"][0]["original"]["id"],
        "source-a"
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1600,
    );
    let prompt = r["result"]["effect"]["request"]["payload"]["content"]["prompt"]
        .as_str()
        .unwrap();
    assert!(prompt.contains("source-a"));
    assert!(
        !prompt.contains("source-b"),
        "Explain must not transmit unread scoped records"
    );
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{
        "placeId":"gangmun","visited":false,"sources":[{"originalId":"source-b","revision":1}]}}),
        ),
        1700,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    assert_eq!(
        r["result"]["effect"]["artifact"]["answer"]["generationReason"],
        "invalid_task_output"
    );
    assert_eq!(
        r["result"]["effect"]["artifact"]["answer"]["modelOutputRejected"],
        true
    );
}

fn capture_spec() -> Value {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("capture");
    spec["spec"]["audioChunks"] = json!(2);
    spec["spec"]["media"] = json!({"contextRef":"query-1","clockDomain":"synthetic-monotonic",
        "acquisitionStartMs":0,"acquisitionEndMs":1000,
        "audioSegments":[
            {"id":"chunk-1","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mimeType":"audio/wav","startMs":0,"endMs":500,"serializedBytes":2000},
            {"id":"chunk-2","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","mimeType":"audio/wav","startMs":500,"endMs":1000,"serializedBytes":2000}],"frames":[]});
    let mut asr = policy()["policy"].clone();
    asr["task"] = json!("capture_asr");
    asr["mode"] = json!("only_in_cloud");
    asr["input"]["audioMs"] = json!(500);
    asr["input"]["serializedBytes"] = json!(8192);
    bind_policy(&mut asr);
    let mut memo = policy()["policy"].clone();
    memo["task"] = json!("memo");
    bind_policy(&mut memo);
    spec["spec"]["policies"] = json!([asr, memo]);
    spec
}
#[test]
fn extraction_only_capture_omits_unrequested_memo_and_keeps_the_existing_budget() {
    let mut req = capture_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["spec"]["analysisOnly"] = json!(true);
    req["configuration"] = configuration();
    let r = run(&req);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["view"]["totalSteps"], 2);
    assert_eq!(r["result"]["view"]["ledger"]["limit"], 14);
    let tasks = r["result"]["state"]["spec"]["policies"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["task"], "capture_asr");
    let mut wrong = start_spec();
    wrong["spec"]["analysisOnly"] = json!(true);
    assert_eq!(run(&wrong)["ok"], false);
}

#[test]
fn capture_dispatch_binds_each_actual_chunk_instead_of_repeating_one_input() {
    let r = flight_from_spec(capture_spec());
    assert_eq!(r["result"]["effect"]["inputRef"], "chunk-1");
    assert_eq!(
        r["result"]["effect"]["request"]["media"]["audioSegments"][0]["id"],
        "chunk-1"
    );
    let mut event = success_event(
        &r,
        json!({"type":"transcript","inputRef":"chunk-1","text":"Saved reference.","uncertainty":"low","method":"speech_transcription"}),
    );
    event["provenance"] = json!("in_cloud");
    event["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
    event["observedLocal"] = json!(0);
    event["observedCloud"] = json!(1);
    let r = advance(&r["result"]["state"], event, 1300);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reserve-2"}),
        1500,
    );
    assert_eq!(r["result"]["effect"]["inputRef"], "chunk-2");
    assert_eq!(
        r["result"]["effect"]["request"]["media"]["audioSegments"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn capture_rejects_missing_overlapping_late_and_oversize_segments() {
    let spec = capture_spec();
    for (field, value) in [
        ("startMs", json!(499)),
        ("endMs", json!(1001)),
        ("serializedBytes", json!(11 * 1024 * 1024)),
    ] {
        let mut bad = spec.clone();
        bad["spec"]["media"]["audioSegments"][1][field] = value;
        assert_eq!(run(&bad)["error"]["code"], "invalid_field", "{field}");
    }
    let mut bad = spec.clone();
    bad["spec"]["audioChunks"] = json!(3);
    assert_eq!(run(&bad)["error"]["code"], "invalid_field");
}

#[test]
fn continuing_a_partial_capture_skips_failed_chunk_and_never_refunds_unknown() {
    let r = flight_from_spec(capture_spec());
    let r = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":"network","noDispatchVerified":false}),
        1300,
    );
    assert_eq!(r["result"]["view"]["canContinue"], true);
    assert_eq!(
        r["result"]["state"]["artifact"]["omissions"][0]["inputRef"],
        "chunk-1"
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"continue_partial"}),
        1400,
    );
    assert_eq!(r["result"]["state"]["ledger"]["unknown"], 1);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reserve-2"}),
        1600,
    );
    assert_eq!(r["result"]["effect"]["inputRef"], "chunk-2");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 2);
    assert_eq!(r["result"]["state"]["traces"][0]["error"], "network");
}
#[test]
fn truncated_capture_chunks_offer_explicit_partial_continuation() {
    let r = flight_from_spec(capture_spec());
    let mut event = success_event(
        &r,
        json!({"type":"asr","inputRef":"chunk-1","text":"partial"}),
    );
    event["finishReason"] = json!("max_tokens");
    let r = advance(&r["result"]["state"], event, 1300);
    assert_eq!(r["result"]["view"]["canContinue"], true);
    assert_eq!(
        r["result"]["state"]["artifact"]["omissions"][0]["inputRef"],
        "chunk-1"
    );
    assert_eq!(r["result"]["state"]["ledger"]["committed"], 1);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"continue_partial"}),
        1400,
    );
    assert_eq!(r["result"]["state"]["stepIndex"], 1);
    assert_eq!(r["result"]["effect"]["kind"], "refresh_authority");
}
#[test]
fn a_capture_input_over_the_measured_limit_can_be_explicitly_omitted_without_spending_an_attempt() {
    use sha2::{Digest, Sha256};
    let r = run(&capture_spec());
    let mut req = input_admission_request(&r["result"]["state"], 1, 1100);
    req["operation"] = json!("runtime_advance");
    req.as_object_mut().unwrap().remove("measurements");
    req["event"] = json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]});
    let measured = run(&req);
    let state = &measured["result"]["state"];
    let mut req = input_admission_request(state, 99999, 1300);
    req["measurements"][0]["mediaSha256"] = json!(
        Sha256::digest(serde_json::to_vec(&state["pending"]["request"]["media"]).unwrap())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    let observations = req.as_object_mut().unwrap().remove("measurements").unwrap();
    req["operation"] = json!("runtime_advance");
    req["event"] = json!({"type":"input_measured","effectId":state["pending"]["id"],"measurements":observations});
    let rejected = run(&req);
    assert_eq!(
        rejected["result"]["state"]["reason"],
        "input_token_limit_exceeded"
    );
    assert_eq!(rejected["result"]["view"]["canContinue"], true);
    let next = advance(
        &rejected["result"]["state"],
        json!({"type":"continue_partial"}),
        1400,
    );
    assert_eq!(next["result"]["state"]["stepIndex"], 1);
    assert_eq!(next["result"]["state"]["ledger"]["logicalCalls"], 0);
    assert_eq!(next["result"]["state"]["ledger"]["reserved"], 0);
}
#[test]
fn partial_continuation_cannot_retry_a_text_model_or_extend_an_expired_lease() {
    let r = in_flight();
    let r = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":"network","noDispatchVerified":false}),
        1300,
    );
    assert_eq!(
        advance(
            &r["result"]["state"],
            json!({"type":"continue_partial"}),
            1400
        )["error"]["code"],
        "invalid_state"
    );
    let r = flight_from_spec(capture_spec());
    let r = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":"network","noDispatchVerified":false}),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"continue_partial"}),
        60000,
    );
    assert_ne!(r["result"]["effect"]["kind"], "invoke_sdk");
    assert_eq!(r["result"]["state"]["status"], "invalidated");
}

#[test]
fn cancelling_preserves_the_uncertain_request_and_reconciliation_never_runs_a_model() {
    let r = in_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    assert_eq!(
        c["result"]["state"]["traces"][0]["request"]["effectId"],
        r["result"]["effect"]["id"]
    );
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1400,
    );
    let reservation_id = c["result"]["state"]["reservations"][0]["id"].clone();
    assert_eq!(c["result"]["effect"]["kind"], "release_reservation");
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1500,
    );
    let c = advance(
        &c["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":reservation_id,
        "receiptId":"verified-reconciliation-1","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        50000,
    );
    assert_eq!(c["result"]["state"]["status"], "cancelled");
    assert_eq!(c["result"]["state"]["ledger"]["unknown"], 0);
    assert_eq!(c["result"]["state"]["ledger"]["committed"], 1);
    assert_eq!(c["result"]["state"]["ledger"]["observedCloud"], 1);
    assert!(c["result"]["effect"].is_null());
    assert_eq!(
        c["result"]["state"]["reservations"][0]["reconciliations"][0]["receiptId"],
        "verified-reconciliation-1"
    );
}
#[test]
fn reconciliation_rejects_overcounts_duplicate_receipts_and_foreign_reservations() {
    let r = in_flight();
    let f = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":r["result"]["effect"]["id"],"error":"network","noDispatchVerified":false}),
        1300,
    );
    let rid = f["result"]["state"]["reservations"][0]["id"].clone();
    let e = json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"reconciliation-1","observedLocal":2,"observedCloud":0,"verifiedUnused":0});
    assert_eq!(
        advance(&f["result"]["state"], e.clone(), 1400)["error"]["code"],
        "invalid_state"
    );
    let mut e = e;
    e["observedLocal"] = json!(0);
    e["verifiedUnused"] = json!(1);
    let reconciled = advance(&f["result"]["state"], e.clone(), 1400);
    assert_eq!(reconciled["result"]["state"]["ledger"]["unknown"], 0);
    assert_eq!(
        advance(&reconciled["result"]["state"], e.clone(), 1500)["error"]["code"],
        "invalid_state"
    );
    e["reservationId"] = json!("foreign-reservation");
    assert_eq!(
        advance(&f["result"]["state"], e, 1500)["error"]["code"],
        "invalid_state"
    );
}

#[test]
fn corrupt_reservation_accounting_is_rejected_before_another_completion() {
    let r = in_flight();
    let mut state = r["result"]["state"].clone();
    state["reservations"][0]["maximum"] = json!(65535);
    assert_eq!(
        advance(
            &state,
            success_event(&r, json!({"type":"plan","steps":[]})),
            1300
        )["error"]["code"],
        "invalid_state"
    );
}

#[test]
fn rust_builds_the_common_sdk_payload_schema_and_digest() {
    let r = in_flight();
    let payload = &r["result"]["effect"]["request"]["payload"];
    assert_eq!(
        payload["content"]["schema"]["properties"]["type"]["enum"],
        json!(["plan"])
    );
    assert!(
        payload["content"]["prompt"]
            .as_str()
            .unwrap()
            .contains("Find saved references.")
    );
    assert_eq!(payload["sha256"].as_str().unwrap().len(), 64);
    assert!(
        payload["content"]["prompt"]
            .as_str()
            .unwrap()
            .contains("OUTPUT_JSON_SCHEMA")
    );
}
#[test]
fn output_constraints_are_derived_from_the_current_source_scope() {
    let r = in_flight();
    let schema = &r["result"]["effect"]["request"]["payload"]["content"]["schema"];
    assert_eq!(schema["properties"]["steps"]["maxItems"], 0);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"read_saved_source","sources":[{"originalId":"source1","revision":1}]}]}),
        ),
        1200,
    );
    assert_eq!(r["result"]["state"]["reason"], "invalid_task_output");
}
#[test]
fn plan_sources_schema_excludes_the_observed_empty_fourth_step() {
    let mut spec = scoped_spec();
    spec["spec"]["scope"]["sources"]
        .as_array_mut()
        .unwrap()
        .push(json!({"originalId":"source-c","revision":1}));
    spec["spec"]["scope"]["sourceVersions"].as_array_mut().unwrap().push(json!({"sourceId":"source-c","contentRevision":1,"rowRevision":1,"contentDigest":"content-c","tombstoneGeneration":0}));
    spec["spec"]["records"]
        .as_array_mut()
        .unwrap()
        .push(synthetic_record("source-c"));
    let r = flight_from_spec(spec);
    // Same [1, 1, 1, 0] shape as the rejected physical Apple local response.
    let output = json!({"type":"plan","steps":[
        {"tool":"read_saved_source","sources":[{"originalId":"source-a","revision":1}]},
        {"tool":"read_saved_source","sources":[{"originalId":"source-b","revision":1}]},
        {"tool":"read_saved_source","sources":[{"originalId":"source-c","revision":1}]},
        {"tool":"read_saved_source","sources":[]}
    ]});
    let rejected = advance(
        &r["result"]["state"],
        success_event(&r, output.clone()),
        1300,
    );
    assert_eq!(rejected["result"]["state"]["reason"], "invalid_task_output");
    assert_eq!(
        rejected["result"]["state"]["inferenceError"]["class"],
        "schema_violation"
    );
    let sources = &r["result"]["effect"]["request"]["payload"]["content"]["schema"]["properties"]["steps"]
        ["items"]["properties"]["sources"];
    let minimum = sources["minItems"].as_u64().unwrap_or(0);
    assert!(
        (output["steps"][3]["sources"].as_array().unwrap().len() as u64) < minimum,
        "the SDK schema must exclude the empty-source step already rejected by Core"
    );
    assert!(minimum <= 1);
    assert_eq!(sources["maxItems"], 3);
    let mut valid = output;
    valid["steps"].as_array_mut().unwrap().pop();
    let accepted = advance(&r["result"]["state"], success_event(&r, valid), 1300);
    assert_eq!(accepted["result"]["effect"]["kind"], "read_tool");
}
#[test]
fn plan_sources_schema_keeps_the_no_source_empty_plan_valid() {
    let r = in_flight();
    let steps =
        &r["result"]["effect"]["request"]["payload"]["content"]["schema"]["properties"]["steps"];
    assert_eq!(steps["maxItems"], 0);
    let sources = &steps["items"]["properties"]["sources"];
    assert!(sources["minItems"].as_u64().unwrap_or(0) <= sources["maxItems"].as_u64().unwrap());
    for field in ["originalId", "revision"] {
        assert!(sources["items"]["properties"][field]["enum"].is_null());
    }
    let accepted = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    assert_eq!(accepted["result"]["effect"]["kind"], "refresh_authority");
}
fn previously_measured_a1_plan() -> (Value, Value) {
    use sha2::{Digest, Sha256};
    let doc = legacy5_packets();
    let mut spec = doc["bec8932"]["textGoalCompleted"]["spec"].clone();
    for p in spec["policies"].as_array_mut().unwrap() {
        p["modelProfile"]["languages"] = json!(["ko", "en"]);
    }
    let start = run(&json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
    let measured = auth_op(
        &start["result"]["state"],
        "runtime_advance",
        1100,
        Some(json!({"type":"authority_refreshed","effectId":start["result"]["effect"]["id"]})),
        false,
    );
    assert_eq!(measured["result"]["effect"]["kind"], "measure_input");
    let mut payload = measured["result"]["effect"]["request"]["payload"].clone();
    let content = &mut payload["content"];
    content["schema"]["properties"]["steps"]["items"]["properties"]["sources"]
        .as_object_mut()
        .unwrap()
        .remove("minItems");
    let old_schema = serde_json::to_string(&content["schema"]).unwrap();
    let mut lines = content["prompt"]
        .as_str()
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    lines[2] = old_schema;
    content["prompt"] = json!(lines.join("\n"));
    let digest: String = Sha256::digest(serde_json::to_vec(content).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    // Independently captured from the cached CLI before this schema change.
    assert_eq!(
        digest,
        "587e325b53626b6a902ba21e2c73977a07c1a1050616e6b693590b1f23a4054a"
    );
    payload["sha256"] = json!(digest);
    let mut state = measured["result"]["state"].clone();
    state["pending"]["request"]["payload"] = payload.clone();
    if state["inputRequest"].is_object() {
        state["inputRequest"]["payload"] = payload.clone();
    }
    (state, payload)
}
#[test]
fn plan_sources_schema_preserves_a_previously_measured_a1_payload() {
    let (state, payload) = previously_measured_a1_plan();
    assert_usable(&state, 1101, "stored A1 measurement");
    let (done, kinds, requests) = drive_checkpoint(
        &state,
        &[
            json!({"type":"plan","steps":[]}),
            json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}),
        ],
    );
    assert!(kinds.iter().any(|k| k == "reserve_attempts"));
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["payload"], payload);
    assert_eq!(done["result"]["state"]["status"], "completed");
    let final_state = &done["result"]["state"];
    assert_usable(
        final_state,
        final_state["lastNowMs"].as_u64().unwrap() + 1,
        "finished stored A1 request",
    );
}
#[test]
fn plan_sources_schema_checks_the_selected_payload_at_the_byte_limit() {
    let (base, payload) = previously_measured_a1_plan();
    let old_bytes = serde_json::to_vec(&payload["content"]).unwrap().len() as u64;
    for extra in [0, 27] {
        let limit = old_bytes + extra;
        let mut state = base.clone();
        state["spec"]["policies"][0]["input"]["serializedBytes"] = json!(limit);
        state["pending"]["request"]["envelope"]["serializedBytes"] = json!(limit);
        assert_usable(&state, 1101, "old Plan at the byte limit");
        let (done, _, requests) = drive_checkpoint(
            &state,
            &[
                json!({"type":"plan","steps":[]}),
                json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}),
            ],
        );
        assert_eq!(requests[0]["payload"], payload);
        assert_eq!(requests[0]["envelope"]["serializedBytes"], limit);
        assert_eq!(done["result"]["state"]["status"], "completed");
    }
    // The new canonical request needs 28 more bytes. Its original guard stays
    // strict: N+27 rejects before measurement, while N+28 fits exactly.
    for extra in [27, 28] {
        let mut spec = base["spec"].clone();
        spec["policies"][0]["input"]["serializedBytes"] = json!(old_bytes + extra);
        let start = run(&json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
        let result = auth_op(
            &start["result"]["state"],
            "runtime_advance",
            1100,
            Some(json!({"type":"authority_refreshed","effectId":start["result"]["effect"]["id"]})),
            false,
        );
        if extra == 27 {
            assert_eq!(
                result["result"]["state"]["reason"],
                "request_envelope_exceeded"
            );
            assert!(result["result"]["effect"].is_null());
        } else {
            assert_eq!(result["result"]["effect"]["kind"], "measure_input");
            let current = &result["result"]["effect"]["request"]["payload"]["content"];
            assert_eq!(
                serde_json::to_vec(current).unwrap().len() as u64,
                old_bytes + 28
            );
        }
    }
}
#[test]
fn pending_effect_dispatch_is_rechecked_by_rust_without_creating_a_new_call() {
    let r = in_flight();
    let request = |now| {
        json!({"schemaVersion":1,"operation":"runtime_prepare_effect",
        "state":r["result"]["state"],"expectedRevision":r["result"]["state"]["revision"],
        "nowMs":now,"authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,
            "sourceRevision":7,"cloudAi":true,"sync":false,"share":false,"deleted":false,
            "observedAtMs":now,"leaseGeneration":1,"serverSequence":10,"sourceVersions":[]}})
    };
    let current = run(&request(1250));
    assert_eq!(current["ok"], true);
    assert_eq!(current["result"]["effect"], r["result"]["effect"]);
    assert_eq!(current["result"]["state"], r["result"]["state"]);
    let expired = run(&request(47000));
    assert_eq!(expired["result"]["view"]["status"], "cancelling");
    assert_eq!(
        expired["result"]["state"]["terminalAfterCleanup"],
        "expired"
    );
    assert_ne!(expired["result"]["effect"]["kind"], "invoke_sdk");
}
#[test]
fn the_core_view_owns_visible_actions_and_withholds_uncommitted_artifacts() {
    let r = in_flight();
    assert_eq!(r["result"]["view"]["canCancel"], true);
    assert_eq!(r["result"]["view"]["currentTask"], "plan");
    assert_eq!(r["result"]["view"]["totalSteps"], 2);
    assert_eq!(r["result"]["view"]["ledger"]["logicalCalls"], 1);
    assert!(r["result"]["view"]["artifact"].is_null());
    let r = advance(&r["result"]["state"], json!({"type":"cancel"}), 1250);
    assert_eq!(r["result"]["view"]["canCancel"], false);
    assert_eq!(r["result"]["view"]["canReconcile"], false);
}
#[test]
fn stable_android_cloud_does_not_advertise_an_uninstalled_beta_local_provider() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("android");
    p["policy"]["host"]["surface"] = json!("firebase_android");
    p["policy"]["host"]["sdkVersion"] = json!("18.2.0");
    p["policy"]["mode"] = json!("only_in_cloud");
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["status"], "ready");
    p["policy"]["mode"] = json!("only_on_device");
    bind_policy(&mut p["policy"]);
    assert_ne!(run(&p)["result"]["status"], "ready");
}
#[test]
fn the_atomic_reservation_carries_the_exact_dispatch_intent() {
    let r = reserved_flow();
    let intent = &r["result"]["effect"]["intent"];
    assert_eq!(intent["ownerId"], "owner-1");
    assert_eq!(intent["leaseGeneration"], 1);
    assert_eq!(intent["epoch"], 4);
    assert_eq!(intent["task"], "plan");
    assert_eq!(intent["scopeDigest"], "digest-1");
    assert_eq!(intent["payloadSha256"].as_str().unwrap().len(), 64);
    assert_eq!(r["result"]["state"]["reservations"][0]["intent"], *intent);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"bound-receipt"}),
        1200,
    );
    assert_eq!(
        r["result"]["effect"]["request"]["payload"]["sha256"],
        intent["payloadSha256"]
    );
}
#[test]
fn actual_core_request_must_fit_the_declared_serialized_envelope_before_reservation() {
    let mut spec = start_spec();
    spec["spec"]["policies"][0]["input"]["serializedBytes"] = json!(64);
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["state"]["status"], "deferred");
    assert_eq!(r["result"]["state"]["reason"], "request_envelope_exceeded");
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 0);
}

#[test]
fn latest_apple_132_contract_is_cloud_only_after_exact_sdk_compile() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("macos");
    p["policy"]["host"]["surface"] = json!("firebase_apple");
    p["policy"]["host"]["sdkVersion"] = json!("13.2.0");
    bind_policy(&mut p["policy"]);
    p["policy"]["dispatchBound"]["binding"]["mode"] = json!("only_in_cloud");
    assert_eq!(run(&p)["result"]["mode"], "only_in_cloud");
    p["policy"]["mode"] = json!("only_on_device");
    assert_eq!(run(&p)["result"]["reason"], "local_unavailable");
}

#[test]
fn ios_native_text_registration_is_local_only_without_a_cloud_budget() {
    let mut p = policy();
    let v = &mut p["policy"];
    v["host"]["platform"] = json!("ios");
    v["host"]["surface"] = json!("firebase_apple");
    v["host"]["sdkVersion"] = json!("13.2.0");
    v["mode"] = json!("only_on_device");
    v["cloudAllowed"] = json!(false);
    v["transportId"] = json!("ios-question-native-v1");
    v["modelProfile"]["localModel"] = json!("apple-system-language-model");
    v["dispatchBound"]["cloudMaximum"] = json!(0);
    bind_policy(v);
    let result = run(&p);
    assert_eq!(result["result"]["route"], "local_only", "{result}");
    assert_eq!(result["result"]["reservedCloudAttempts"], 0);
    p["policy"]["host"]["localReady"] = json!(false);
    assert_eq!(run(&p)["result"]["reason"], "local_preparation_required");
}

#[test]
fn apple_local_requires_the_ios_native_registration_and_text() {
    let mut p = policy();
    let v = &mut p["policy"];
    v["host"]["platform"] = json!("ios");
    v["host"]["surface"] = json!("firebase_apple");
    v["host"]["sdkVersion"] = json!("13.2.0");
    v["mode"] = json!("only_on_device");
    v["transportId"] = json!("ios-question-native-v1");
    bind_policy(v);
    for (platform, version, transport) in [
        ("macos", "13.2.0", "ios-question-native-v1"),
        ("ios", "13.1.1", "ios-question-native-v1"),
        ("ios", "13.2.0", "ios-question-firebase-v1"),
    ] {
        p["policy"]["host"]["platform"] = json!(platform);
        p["policy"]["host"]["sdkVersion"] = json!(version);
        p["policy"]["transportId"] = json!(transport);
        bind_policy(&mut p["policy"]);
        assert_eq!(run(&p)["result"]["reason"], "local_unavailable");
    }
    p["policy"]["host"]["sdkVersion"] = json!("13.2.0");
    p["policy"]["transportId"] = json!("ios-question-native-v1");
    p["policy"]["task"] = json!("vision");
    p["policy"]["input"]["imageCount"] = json!(1);
    p["policy"]["input"]["imageMimeTypes"] = json!(["image/jpeg"]);
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["reason"], "local_input_unsupported");
}

#[test]
fn ios_native_input_rejects_cloud_or_chrome_tokenizers() {
    let mut spec = start_spec();
    spec["spec"]["scope"]["cloudAi"] = json!(false);
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["host"]["platform"] = json!("ios");
        p["host"]["surface"] = json!("firebase_apple");
        p["host"]["sdkVersion"] = json!("13.2.0");
        p["mode"] = json!("only_on_device");
        p["cloudAllowed"] = json!(false);
        p["transportId"] = json!("ios-question-native-v1");
        p["modelProfile"]["localModel"] = json!("apple-system-language-model");
        p["dispatchBound"]["cloudMaximum"] = json!(0);
        bind_policy(p);
    }
    let result = flight_from_spec(spec);
    assert_eq!(result["result"]["effect"]["kind"], "invoke_sdk", "{result}");
    assert_eq!(
        result["result"]["effect"]["request"]["mode"],
        "only_on_device"
    );
    let mut request = input_admission_request(&result["result"]["state"], 24, 1300);
    request["authority"]["cloudAi"] = json!(false);
    request["measurements"][0]["modelId"] = json!("apple-system-language-model");
    request["measurements"][0]["method"] = json!("apple_system_token_count");
    assert_eq!(run(&request)["result"]["permitted"], true);
    for method in [
        "firebase_cloud_count_tokens",
        "chrome_prompt_measure_context",
    ] {
        request["measurements"][0]["method"] = json!(method);
        assert_eq!(
            run(&request)["result"]["reason"],
            "measurement_route_unverified"
        );
    }
}

#[test]
fn whole_goal_route_bounds_are_checked_before_the_first_paid_reservation() {
    let mut spec = ptt_budget_spec();
    let p = &mut spec["spec"]["policies"][0];
    p["mode"] = json!("prefer_in_cloud");
    p["remainingStageAttempts"] = json!(3);
    p["dispatchBound"]["maximum"] = json!(3);
    bind_policy(p);
    let started = run(&spec);
    let r = advance(
        &started["result"]["state"],
        json!({"type":"authority_refreshed","effectId":started["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["state"]["status"], "deferred");
    assert_eq!(r["result"]["state"]["reason"], "goal_route_budget_exceeded");
    assert!(r["result"]["effect"].is_null());
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 0);
    assert_eq!(r["result"]["state"]["ledger"]["committed"], 0);
}

#[test]
fn a_later_unverified_route_prevents_a_partial_paid_goal() {
    let mut spec = ptt_budget_spec();
    spec["spec"]["policies"][0]["dispatchBound"] = Value::Null;
    let started = run(&spec);
    let r = advance(
        &started["result"]["state"],
        json!({"type":"authority_refreshed","effectId":started["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["state"]["status"], "deferred");
    assert_eq!(r["result"]["state"]["reason"], "dispatch_bound_unverified");
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 0);
    assert!(r["result"]["effect"].is_null());
}

#[test]
fn android_local_first_reserves_default_and_exception_fallback_dispatches() {
    let mut p = policy();
    p["policy"]["host"]["platform"] = json!("android");
    p["policy"]["host"]["surface"] = json!("firebase_android");
    p["policy"]["host"]["sdkVersion"] = json!("18.2.0+ondevice16.0.0-beta08");
    p["policy"]["remainingStageAttempts"] = json!(2);
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["reason"], "dispatch_bound_unverified");
    p["policy"]["dispatchBound"]["maximum"] = json!(2);
    assert_eq!(run(&p)["result"]["reservedAttempts"], 2);
    p["policy"]["mode"] = json!("prefer_in_cloud");
    p["policy"]["dispatchBound"]["maximum"] = json!(1);
    bind_policy(&mut p["policy"]);
    assert_eq!(run(&p)["result"]["reservedAttempts"], 1);
}

fn configuration() -> Value {
    let p = policy()["policy"].clone();
    json!({"host":p["host"],"mode":"prefer_on_device","localAllowed":true,"transportId":p["transportId"],"modelProfile":p["modelProfile"],
        "bounds":[
            {"mode":"prefer_on_device","maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-web-generateContent","configDigest":"config-1"},
            {"mode":"only_on_device","maximum":1,"cloudMaximum":0,"evidenceId":"synthetic-web-local","configDigest":"config-1"},
            {"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-web-cloud","configDigest":"config-1"}]})
}
#[test]
fn begin_builds_shared_task_policies_so_shells_do_not_reimplement_the_workflow() {
    let mut req = start_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["configuration"] = configuration();
    let r = run(&req);
    assert_eq!(r["result"]["effect"]["kind"], "refresh_authority");
    assert_eq!(
        r["result"]["state"]["spec"]["policies"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(r["result"]["state"]["spec"]["policies"][0]["task"], "plan");
    assert_eq!(
        r["result"]["state"]["spec"]["policies"][1]["task"],
        "explain"
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["effect"]["kind"], "reserve_attempts");
}
#[test]
fn begin_selects_separate_no_cloud_evidence_and_rejects_a_stale_config_registry() {
    let mut req = start_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["configuration"] = configuration();
    req["spec"]["scope"]["cloudAi"] = json!(false);
    let r = run(&req);
    assert_eq!(
        r["result"]["state"]["spec"]["policies"][0]["dispatchBound"]["binding"]["mode"],
        "only_on_device"
    );
    for b in req["configuration"]["bounds"].as_array_mut().unwrap() {
        b["configDigest"] = json!("old-config");
    }
    let r = run(&req);
    assert_eq!(r["result"]["effect"]["kind"], "refresh_authority");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["state"]["reason"], "dispatch_bound_unverified");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 0);
}

#[test]
fn begin_preserves_local_refusal_instead_of_manufacturing_permission() {
    let mut req = start_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["configuration"] = configuration();
    req["spec"]["scope"]["cloudAi"] = json!(false);
    req["configuration"]["localAllowed"] = json!(false);
    let r = run(&req);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["state"]["reason"], "local_unavailable");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 0);
}
#[test]
fn begin_uses_the_longest_actual_capture_segment_when_building_one_stage_profile() {
    let mut req = capture_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["configuration"] = configuration();
    req["spec"]["nowMs"] = json!(2000);
    req["spec"]["media"]["acquisitionEndMs"] = json!(1500);
    req["spec"]["media"]["audioSegments"][1]["endMs"] = json!(1500);
    let r = run(&req);
    assert_eq!(
        r["result"]["state"]["spec"]["policies"][0]["input"]["audioMs"],
        1000
    );
}

#[test]
fn begin_keeps_capture_media_out_of_the_final_text_memo_stage() {
    let mut req = capture_spec();
    req["operation"] = json!("runtime_begin");
    req["spec"].as_object_mut().unwrap().remove("policies");
    req["configuration"] = configuration();
    let r = run(&req);
    assert_eq!(
        r["result"]["state"]["spec"]["policies"][1]["input"]["audioMs"],
        0
    );
}

#[test]
fn trace_retains_the_request_hash_without_copying_unbounded_payload_history() {
    let r = in_flight();
    let digest = r["result"]["effect"]["request"]["payload"]["sha256"].clone();
    let r = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    assert_eq!(
        r["result"]["state"]["traces"][0]["request"]["payloadSha256"],
        digest
    );
    assert!(r["result"]["state"]["traces"][0]["request"]["payload"].is_null());
}

#[test]
fn a_failed_host_reservation_is_unknown_and_cannot_be_refunded_as_a_rejection() {
    let r = reserved_flow();
    let r = advance(
        &r["result"]["state"],
        json!({"type":"effect_failed","effectId":r["result"]["effect"]["id"],"error":"unknown"}),
        1200,
    );
    assert_eq!(r["result"]["state"]["ledger"]["unknown"], 1);
    assert_eq!(r["result"]["state"]["reason"], "host_reservation_unknown");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 0);
    assert_eq!(r["result"]["effect"]["kind"], "cancel_operation");
}
#[test]
fn authority_failure_defers_without_a_model_or_reservation() {
    let r = run(&start_spec());
    let r = advance(
        &r["result"]["state"],
        json!({"type":"effect_failed","effectId":r["result"]["effect"]["id"],"error":"unavailable"}),
        1100,
    );
    assert_eq!(r["result"]["state"]["reason"], "authority_unavailable");
    assert_eq!(
        r["result"]["state"]["hostFailures"][0]["error"],
        "unavailable"
    );
    assert_eq!(r["result"]["state"]["ledger"]["reserved"], 0);
}
#[test]
fn cancelling_a_host_sync_also_requires_the_real_operation_cleanup_ack() {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("sync");
    spec["spec"]["scope"]["sync"] = json!(true);
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["effect"]["kind"], "synchronize");
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation");
    assert_eq!(c["result"]["state"]["status"], "cancelling");
}

#[test]
fn malformed_provider_json_is_a_consumed_failed_result_not_a_transport_replay() {
    let r = in_flight();
    let mut e = success_event(&r, json!("{truncated-json"));
    e["type"] = json!("sdk_returned");
    e.as_object_mut().unwrap().remove("output");
    e["rawOutput"] = json!("{truncated-json");
    let r = advance(&r["result"]["state"], e, 1300);
    assert_eq!(r["result"]["state"]["status"], "failed");
    assert_eq!(r["result"]["state"]["reason"], "invalid_task_output");
    assert_eq!(r["result"]["state"]["ledger"]["committed"], 1);
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
}
#[test]
fn a_place_free_explanation_has_an_explicit_unresolved_result_without_a_fake_place_id() {
    let r = in_flight();
    let r = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1500,
    );
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}),
        ),
        1600,
    );
    assert_eq!(
        r["result"]["effect"]["artifact"]["answer"]["status"],
        "insufficient_evidence"
    );
    assert_eq!(
        r["result"]["effect"]["artifact"]["answer"]["reason"],
        "no_read_sources"
    );
    assert!(r["result"]["effect"]["artifact"]["answer"]["placeId"].is_null());
}

#[test]
fn a_store_snapshot_cannot_send_records_outside_the_selected_source_scope() {
    let mut spec = start_spec();
    spec["spec"]["records"] = json!([synthetic_record("not-selected")]);
    assert_eq!(run(&spec)["error"]["code"], "invalid_field");
    let mut spec = scoped_spec();
    spec["spec"]["records"]
        .as_array_mut()
        .unwrap()
        .push(synthetic_record("not-selected"));
    assert_eq!(run(&spec)["error"]["code"], "invalid_field");
}

fn explaining_known_source(confirmed: bool) -> Value {
    let mut spec = scoped_spec();
    spec["spec"]["scope"]["sources"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    spec["spec"]["scope"]["sourceVersions"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    spec["spec"]["records"].as_array_mut().unwrap().truncate(1);
    spec["spec"]["records"][0]["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14T00:00:00Z"});
    if confirmed {
        spec["spec"]["records"][0]["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    }
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reserve-2"}),
        1600,
    )
}
#[test]
fn omitted_model_citations_use_current_selected_evidence_in_a_deterministic_template() {
    let r = explaining_known_source(false);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}),
        ),
        1700,
    );
    let answer = &r["result"]["effect"]["artifact"]["answer"];
    assert_eq!(answer["placeId"], "gangmun");
    assert_eq!(answer["visited"], false);
    assert_eq!(answer["sources"][0]["originalId"], "source-a");
    assert_eq!(answer["origin"], "deterministic_template");
    assert_eq!(answer["modelOutputRejected"], true);
}
#[test]
fn a_model_cannot_downgrade_an_explicit_current_visit_confirmation() {
    let r = explaining_known_source(true);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{"placeId":"gangmun","visited":false,"sources":[{"originalId":"source-a","revision":1}]}}),
        ),
        1700,
    );
    let answer = &r["result"]["effect"]["artifact"]["answer"];
    assert_eq!(answer["status"], "confirmed_visit");
    assert_eq!(answer["visited"], true);
    assert_eq!(answer["origin"], "deterministic_template");
    assert_eq!(answer["modelOutputRejected"], true);
}
#[test]
fn confirmed_and_reference_evidence_cannot_be_mixed_to_bypass_the_confirmation_projection() {
    use memoed_core::runtime::{RuntimeArtifact, Task, validate_output};
    let mut confirmed = synthetic_record("confirmed-a");
    confirmed["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14T00:00:00Z"});
    confirmed["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    let mut reference = synthetic_record("reference-b");
    reference["interpretation"] = confirmed["interpretation"].clone();
    let records: Vec<memoed_core::Record> =
        serde_json::from_value(json!([confirmed, reference])).unwrap();
    let allowed: Vec<memoed_core::SourceRef> = serde_json::from_value(json!([{"originalId":"confirmed-a","revision":1},{"originalId":"reference-b","revision":1}])).unwrap();
    let candidate = serde_json::from_value(json!({"type":"explain","claim":{"placeId":"gangmun","visited":true,"sources":[{"originalId":"reference-b","revision":1}]}})).unwrap();
    let mut artifact = RuntimeArtifact::default();
    validate_output(
        Task::Explain,
        candidate,
        "query-1",
        &allowed,
        &records,
        &mut artifact,
    )
    .unwrap();
    let answer = artifact.answer.unwrap();
    assert!(answer.visited);
    assert!(answer.model_output_rejected);
    assert_eq!(answer.sources[0].original_id, "confirmed-a");
    assert_eq!(
        answer.reason.as_deref(),
        Some("model_cited_incompatible_evidence")
    );
}
#[test]
fn memo_drafts_reject_new_numeric_literals_and_more_than_two_sentences() {
    use memoed_core::runtime::{RuntimeArtifact, Task, TranscriptCandidate, validate_output};
    let records: Vec<memoed_core::Record> =
        serde_json::from_value(json!([synthetic_record("source-a")])).unwrap();
    let allowed: Vec<memoed_core::SourceRef> =
        serde_json::from_value(json!([{"originalId":"source-a","revision":1}])).unwrap();
    for body in [
        "Save 99 places.",
        "Read the article. Keep the reference. Plan a visit.",
    ] {
        let mut artifact = RuntimeArtifact {
            transcripts: vec![TranscriptCandidate {
                input_ref: "query-1".into(),
                text: "Read 3 pages tomorrow. Read the article. Keep the reference. Plan a visit."
                    .into(),
                anchor: None,
                method: Some(Task::CaptureAsr),
                frame_refs: vec![],
                uncertainty: None,
                candidate_method: None,
                source_revision: None,
            }],
            ..RuntimeArtifact::default()
        };
        let candidate = serde_json::from_value(json!({"type":"memo","contextSetID":"query-1","items":[{"targetRefs":["query-1"],"body":body,"evidenceRefs":[{"originalId":"source-a","revision":1}],"needsReview":true}]})).unwrap();
        assert!(
            validate_output(
                Task::Memo,
                candidate,
                "query-1",
                &allowed,
                &records,
                &mut artifact
            )
            .is_err()
        );
        assert!(artifact.drafts.is_empty());
    }
}
#[test]
fn vision_text_retains_only_the_exact_selected_frame_anchors() {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("capture");
    spec["spec"]["includeVision"] = json!(true);
    spec["spec"]["media"] = json!({"contextRef":"query-1","clockDomain":"synthetic","acquisitionStartMs":0,"acquisitionEndMs":1000,
        "audioSegments":[],"frames":[{"id":"frame-1","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mimeType":"image/png","acquiredStartMs":100,"acquiredEndMs":110,"serializedBytes":1024}]});
    let mut vision = policy()["policy"].clone();
    vision["task"] = json!("vision");
    vision["mode"] = json!("only_in_cloud");
    vision["input"]["imageCount"] = json!(1);
    vision["input"]["imageMimeTypes"] = json!(["image/png"]);
    vision["modelProfile"]["modalities"] = json!(["text", "image"]);
    bind_policy(&mut vision);
    let mut memo = policy()["policy"].clone();
    memo["task"] = json!("memo");
    bind_policy(&mut memo);
    spec["spec"]["policies"] = json!([vision, memo]);
    let r = flight_from_spec(spec);
    assert_eq!(r["result"]["effect"]["task"], "vision");
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"vision","inputRef":"query-1","text":"A selected reference frame.","uncertainty":"medium","method":"visual_description","sources":[]}),
        ),
        1300,
    );
    let transcript = &r["result"]["state"]["artifact"]["transcripts"][0];
    assert_eq!(transcript["method"], "vision");
    assert_eq!(transcript["frameRefs"][0]["id"], "frame-1");
    assert_eq!(transcript["frameRefs"][0]["acquiredEndMs"], 110);
    assert!(transcript["anchor"].is_null());
}

fn input_admission_request(state: &Value, count: u64, now: u64) -> Value {
    let request = &state["pending"]["request"];
    json!({"schemaVersion":1,"operation":"runtime_input_admission","state":state,
        "expectedRevision":state["revision"],"nowMs":now,
        "authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,
            "cloudAi":true,"sync":false,"share":false,"deleted":false,"observedAtMs":now,
            "leaseGeneration":1,"serverSequence":10,"sourceVersions":[]},
        "measurements":[{"method":"firebase_cloud_count_tokens","payloadSha256":request["payload"]["sha256"],
            "mediaSha256":state["reservations"][0]["intent"]["mediaSha256"],
            "sdkVersion":request["sdkVersion"],"modelId":request["modelProfile"]["cloudModel"],
            "modelConfigDigest":request["modelProfile"]["configDigest"],"totalTokens":count,
            "startedAtMs":1200,"finishedAtMs":1250,"completeEnvelope":true,
            "responseSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]})
}
fn input_admission(state: &Value, count: u64, now: u64) -> Value {
    run(&input_admission_request(state, count, now))
}
fn cloud_flight() -> Value {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["mode"] = json!("only_in_cloud");
        bind_policy(p);
    }
    flight_from_spec(spec)
}
#[test]
fn actual_input_measurement_checks_full_payload_before_generation() {
    let r = cloud_flight();
    let measured = input_admission(&r["result"]["state"], 1024, 1300);
    assert_eq!(measured["result"]["permitted"], true);
    assert_eq!(measured["result"]["maximumInputTokens"], 1024);
    let oversized = input_admission(&r["result"]["state"], 1025, 1300);
    assert_eq!(oversized["result"]["permitted"], false);
    assert_eq!(oversized["result"]["reason"], "input_token_limit_exceeded");
}
#[test]
fn cloud_count_tokens_is_not_a_measurement_of_on_device_or_hybrid_input() {
    let r = in_flight();
    assert_eq!(
        input_admission(&r["result"]["state"], 12, 1300)["result"]["reason"],
        "measurement_route_unverified"
    );
}
#[test]
fn input_measurement_does_not_extend_deadlines_or_stale_authority() {
    let r = cloud_flight();
    assert_eq!(
        input_admission(&r["result"]["state"], 12, 46000)["result"]["reason"],
        "execution_expired"
    );
}

#[test]
fn hybrid_token_admission_requires_both_actual_route_measurements() {
    let r = in_flight();
    let mut request = input_admission_request(&r["result"]["state"], 12, 1300);
    let mut local = request["measurements"][0].clone();
    local["method"] = json!("chrome_prompt_measure_context");
    local["modelId"] = json!("chrome-managed");
    request["measurements"].as_array_mut().unwrap().push(local);
    assert_eq!(run(&request)["result"]["permitted"], true);
    request["measurements"][1]["totalTokens"] = json!(1025);
    assert_eq!(
        run(&request)["result"]["reason"],
        "input_token_limit_exceeded"
    );
}
#[test]
fn input_token_admission_rejects_foreign_stale_future_and_incomplete_observations() {
    let r = cloud_flight();
    for (field, value) in [
        ("payloadSha256", json!("wrong")),
        ("mediaSha256", json!("wrong")),
        ("sdkVersion", json!("future")),
        ("modelId", json!("other-model")),
        ("modelConfigDigest", json!("other-config")),
        ("completeEnvelope", json!(false)),
        ("startedAtMs", json!(1000)),
        ("finishedAtMs", json!(1301)),
        ("totalTokens", json!(0)),
        ("responseSha256", json!("not-a-hash")),
    ] {
        let mut request = input_admission_request(&r["result"]["state"], 12, 1300);
        request["measurements"][0][field] = value;
        assert_eq!(run(&request)["result"]["permitted"], false, "{field}");
    }
    let mut request = input_admission_request(&r["result"]["state"], 12, 1300);
    request["authority"]["epoch"] = json!(5);
    assert_eq!(run(&request)["result"]["reason"], "authority_changed");
}
#[test]
fn provider_usage_over_the_input_or_output_envelope_is_consumed_but_never_published() {
    for (input, output) in [(1025, 1), (1, 257)] {
        let r = in_flight();
        let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
        event["observation"]["usage"] = json!({"inputTokens":input,"outputTokens":output,"thinkingTokens":null,"cachedTokens":null});
        let completed = advance(&r["result"]["state"], event, 1300);
        assert_eq!(completed["result"]["state"]["status"], "failed");
        assert_eq!(completed["result"]["state"]["ledger"]["committed"], 1);
        assert!(completed["result"]["view"]["artifact"].is_null());
        assert_eq!(
            completed["result"]["state"]["traces"][0]["observation"]["usage"]["inputTokens"],
            input
        );
    }
}

fn ptt_budget_spec() -> Value {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("ptt_goal");
    spec["spec"]["media"] = json!({"contextRef":"query-1","clockDomain":"synthetic-monotonic",
        "acquisitionStartMs":0,"acquisitionEndMs":1000,"frames":[],"audioSegments":[
            {"id":"query-1","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
             "mimeType":"audio/wav","startMs":0,"endMs":1000,"serializedBytes":500}]});
    let mut asr = policy()["policy"].clone();
    asr["task"] = json!("ptt_asr");
    asr["input"]["audioMs"] = json!(1000);
    asr["mode"] = json!("only_in_cloud");
    bind_policy(&mut asr);
    spec["spec"]["policies"].as_array_mut().unwrap().push(asr);
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["remainingGoalAttempts"] = json!(3);
    }
    spec
}
#[test]
fn fallback_can_use_the_goal_budget_then_finish_with_a_template_without_another_sdk_call() {
    let mut spec = start_spec();
    let p = &mut spec["spec"]["policies"][0];
    p["mode"] = json!("prefer_in_cloud");
    p["remainingStageAttempts"] = json!(2);
    p["dispatchBound"]["maximum"] = json!(2);
    bind_policy(p);
    let r = flight_from_spec(spec);
    assert_eq!(r["result"]["effect"]["kind"], "invoke_sdk");
    let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
    event["observedLocal"] = json!(1);
    event["observedCloud"] = json!(1);
    let r = advance(&r["result"]["state"], event, 1300);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    assert_eq!(
        r["result"]["state"]["artifact"]["answer"]["origin"],
        "deterministic_template"
    );
    assert_eq!(
        r["result"]["state"]["artifact"]["answer"]["modelOutputRejected"],
        false
    );
    assert_eq!(
        r["result"]["state"]["artifact"]["answer"]["generationReason"],
        "attempt_budget_exhausted"
    );
    let done = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"template-commit","records":[]}),
        1500,
    );
    assert_eq!(done["result"]["view"]["status"], "partial");
    assert_eq!(done["result"]["state"]["ledger"]["logicalCalls"], 1);
    assert_eq!(done["result"]["state"]["ledger"]["committed"], 2);
    assert!(done["result"]["effect"].is_null());
}
#[test]
fn budget_template_uses_only_actually_read_current_user_confirmations() {
    let mut spec = scoped_spec();
    spec["spec"]["records"][0]["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"fixture","observedAt":"2026-11-14T00:00:00Z"});
    spec["spec"]["records"][0]["visit"] = json!({"placeId":"gangmun","period":"2025-08-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    let record = spec["spec"]["records"][0].clone();
    let p = &mut spec["spec"]["policies"][0];
    p["mode"] = json!("prefer_in_cloud");
    p["remainingStageAttempts"] = json!(2);
    p["dispatchBound"]["maximum"] = json!(2);
    bind_policy(p);
    let r = flight_from_spec(spec);
    let mut event = success_event(
        &r,
        json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
    );
    event["observedLocal"] = json!(1);
    event["observedCloud"] = json!(1);
    let r = advance(&r["result"]["state"], event, 1300);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-current-a","records":[record]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    let answer = &r["result"]["state"]["artifact"]["answer"];
    assert_eq!(answer["visited"], true);
    assert_eq!(answer["placeId"], "gangmun");
    assert_eq!(
        answer["sources"],
        json!([{"originalId":"source-a","revision":1}])
    );
    assert_eq!(answer["origin"], "deterministic_template");
    assert_eq!(answer["modelOutputRejected"], false);
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
}

fn with_bound_content(mut spec: Value) -> Value {
    use sha2::{Digest, Sha256};
    let body = "강문에서 읽은 참고 글입니다.";
    let digest = Sha256::digest(body.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let content = json!({"schemaVersion":1,"purpose":"own_record","contentRevision":1,"originalSha256":digest,"body":body,"method":"original_text","methodVersion":"utf8-v1","anchor":{"kind":"text","startByte":0,"endByte":body.len()}});
    let manifest = run(
        &json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note","content":content}),
    );
    spec["spec"]["records"][0]["content"] = content;
    spec["spec"]["scope"]["sourceVersions"][0]["contentDigest"] =
        manifest["result"]["contentDigest"].clone();
    spec
}

#[test]
fn reconciliation_after_expiry_updates_accounting_but_revalidates_published_content() {
    let mut spec = with_bound_content(scoped_spec());
    let plan = &mut spec["spec"]["policies"][0];
    plan["mode"] = json!("prefer_in_cloud");
    plan["dispatchBound"]["maximum"] = json!(2);
    plan["remainingStageAttempts"] = json!(2);
    bind_policy(plan);
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"commit-1","records":[]}),
        1600,
    );
    assert_eq!(r["result"]["view"]["status"], "completed");
    assert_eq!(r["result"]["state"]["ledger"]["unknown"], 1);
    let state = &r["result"]["state"];
    let authority = json!({"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,"cloudAi":true,"sync":false,"share":false,"deleted":false,"observedAtMs":70000,"leaseGeneration":99,"serverSequence":10,"sourceVersions":state["spec"]["scope"]["sourceVersions"]});
    for (field, value) in [
        ("unchanged", Value::Null),
        ("epoch", json!(5)),
        ("cloudAi", json!(false)),
        ("deleted", json!(true)),
        ("sourceRevision", json!(8)),
        ("serverSequence", json!(9)),
    ] {
        let mut current = authority.clone();
        if field != "unchanged" {
            current[field] = value;
            if field != "serverSequence" {
                current["serverSequence"] = json!(11);
            }
        }
        let result = run(
            &json!({"schemaVersion":1,"operation":"runtime_advance","state":state,"expectedRevision":state["revision"],"nowMs":70000,"authority":current,
            "event":{"type":"reconcile_reservation","reservationId":state["reservations"][0]["id"],"receiptId":"verified-reconcile","observedLocal":0,"observedCloud":0,"verifiedUnused":1}}),
        );
        assert_eq!(result["ok"], true, "{field}: {result}");
        assert_eq!(result["result"]["state"]["ledger"]["unknown"], 0);
        assert_eq!(result["result"]["state"]["ledger"]["committed"], 1);
        assert!(result["result"]["effect"].is_null());
        if field == "unchanged" {
            assert_eq!(result["result"]["view"]["status"], "completed");
            assert!(result["result"]["view"]["artifact"].is_object());
        } else {
            assert_eq!(result["result"]["view"]["status"], "invalidated", "{field}");
            assert_eq!(
                result["result"]["view"]["reason"],
                "artifact_authority_changed"
            );
            assert!(result["result"]["view"]["artifact"].is_null());
            assert!(result["result"]["view"]["verifiedAtMs"].is_null());
            if field == "epoch" {
                let mut old = authority.clone();
                old["observedAtMs"] = json!(71000);
                let restored = run(
                    &json!({"schemaVersion":1,"operation":"runtime_restore","state":result["result"]["state"],"expectedRevision":result["result"]["state"]["revision"],"nowMs":71000,"authority":old}),
                );
                assert_eq!(restored["ok"], true);
                assert!(
                    restored["result"]["view"]["artifact"].is_null(),
                    "an older control snapshot cannot undo known revocation"
                );
            }
        }
    }
}

#[test]
fn search_completion_preserves_actual_matches_and_receipt_without_publishing_original_bodies() {
    let mut spec = with_bound_content(scoped_spec());
    spec["spec"]["kind"] = json!("search");
    let record = spec["spec"]["records"][0].clone();
    for records in [json!([record]), json!([])] {
        let start = run(&spec);
        let r = advance(
            &start["result"]["state"],
            json!({"type":"authority_refreshed","effectId":start["result"]["effect"]["id"]}),
            1100,
        );
        assert_eq!(r["result"]["effect"]["kind"], "search_sources");
        let r = advance(
            &r["result"]["state"],
            json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"actual-search-receipt","records":records}),
            1200,
        );
        assert_eq!(r["result"]["view"]["status"], "completed");
        assert_eq!(r["result"]["view"]["ledger"]["logicalCalls"], 0);
        let expected = if records.as_array().unwrap().is_empty() {
            json!([])
        } else {
            json!([{"originalId":"source-a","revision":1}])
        };
        let artifact = &r["result"]["view"]["artifact"];
        assert_eq!(artifact["sources"], expected);
        assert_eq!(artifact["readResults"].as_array().unwrap().len(), 1);
        assert_eq!(
            artifact["readResults"][0]["receiptId"],
            "actual-search-receipt"
        );
        assert_eq!(
            artifact["readResults"][0]["command"]["tool"],
            "search_sources"
        );
        assert_eq!(
            artifact["readResults"][0]["records"]
                .as_array()
                .unwrap()
                .len(),
            records.as_array().unwrap().len()
        );
        if !records.as_array().unwrap().is_empty() {
            assert_eq!(
                artifact["readResults"][0]["records"][0]["original"]["id"],
                "source-a"
            );
            assert!(artifact["readResults"][0]["records"][0]["content"].is_null());
            assert!(
                r["result"]["state"]["artifact"]["readResults"][0]["records"][0]["content"]
                    .is_object()
            );
        }
    }
}
#[test]
fn source_content_is_bound_to_the_scopes_content_revision_and_digest_before_any_call() {
    let mut spec = with_bound_content(scoped_spec());
    assert_eq!(run(&spec)["ok"], true);
    spec["spec"]["scope"]["sourceVersions"][0]["contentDigest"] = json!("opaque-content-a");
    assert_eq!(
        run(&spec)["ok"],
        false,
        "mismatched actual content cannot enter a run"
    );
}
#[test]
fn actual_store_read_cannot_replace_body_under_the_same_snapshot_digest() {
    let spec = with_bound_content(scoped_spec());
    let expected = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let mut changed = with_bound_content(scoped_spec())["spec"]["records"][0].clone();
    changed["content"]["methodVersion"] = json!("utf8-v2");
    let bad = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[changed]}),
        1400,
    );
    assert_eq!(
        bad["result"]["state"]["reason"],
        "content_snapshot_mismatch"
    );
    let good = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[expected]}),
        1400,
    );
    assert_eq!(good["result"]["effect"]["kind"], "refresh_authority");
}

fn explaining_content() -> Value {
    let spec = with_bound_content(scoped_spec());
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    )
}
#[test]
fn actual_content_reaches_a_bounded_packet_and_deterministic_canonical_lines() {
    let r = explaining_content();
    let packet = &r["result"]["state"]["artifact"]["explainPacket"];
    assert_eq!(packet["schemaVersion"], 1);
    assert_eq!(packet["cards"].as_array().unwrap().len(), 1);
    assert_eq!(
        packet["cards"][0]["evidence"]["text"],
        "강문에서 읽은 참고 글입니다."
    );
    assert_eq!(packet["cards"][0]["source"]["originalId"], "source-a");
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
    let body = packet["cards"][0]["allowedBody"].as_str().unwrap();
    assert_eq!(
        r["result"]["effect"]["artifact"]["explanations"][0]["canonical"],
        format!("C1|{body}|E1")
    );
    assert_eq!(
        r["result"]["effect"]["artifact"]["explanations"][0]["origin"],
        "deterministic_template"
    );
}
#[test]
fn canonical_line_validation_rejects_invented_literals_and_out_of_packet_citations() {
    use memoed_core::runtime::{ExplainLine, ExplainPacket, validate_lines};
    let r = explaining_content();
    let packet: ExplainPacket =
        serde_json::from_value(r["result"]["state"]["artifact"]["explainPacket"].clone()).unwrap();
    for lines in [
        json!([{"cardId":"C1","body":"I visited Paris on 2027-01-01.","evidenceIds":["E1"]}]),
        json!([{"cardId":"C1","body":"자료입니다.","evidenceIds":["E999"]}]),
    ] {
        let lines: Vec<ExplainLine> = serde_json::from_value(lines).unwrap();
        assert!(validate_lines(&packet, &lines).is_err());
    }
    assert_eq!(
        r["result"]["effect"]["artifact"]["explanations"][0]["origin"],
        "deterministic_template"
    );
}

#[test]
fn prepare_constructs_typed_items_from_actual_reads_without_an_extra_generation() {
    let mut spec = with_bound_content(scoped_spec());
    spec["spec"]["kind"] = json!("prepare");
    spec["spec"]["records"][0]["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14T00:00:00Z"});
    spec["spec"]["records"][0]["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    let item = &r["result"]["effect"]["artifact"]["prepare"]["items"][0];
    assert_eq!(item["kind"], "experience");
    assert_eq!(item["coverage"], "content_excerpt");
    assert_eq!(item["dependsOn"]["contentRevision"], 1);
    assert_eq!(item["source"]["originalId"], "source-a");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
    assert!(
        !r["result"]["effect"]["artifact"]["prepare"]
            .to_string()
            .contains("source-b")
    );
}

#[test]
fn source_snapshot_prepare_preserves_independent_source_and_judgment_dependencies() {
    let mut source: Value =
        serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json"))
            .unwrap()["source"]
            .clone();
    source["ownerId"] = json!("owner-1");
    source["rowRevision"] = json!(7);
    let mut judgment = synthetic_record(source["id"].as_str().unwrap());
    judgment["revision"] = json!(43);
    let snapshot = run(
        &json!({"schemaVersion":1,"operation":"source_inference_snapshot","ownerId":"owner-1","sources":[source],"judgments":[judgment]}),
    );
    assert_eq!(snapshot["ok"], true, "{snapshot}");
    let snapshot = &snapshot["result"];
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("prepare");
    spec["spec"]["records"] = snapshot["records"].clone();
    spec["spec"]["scope"]["sources"] = snapshot["sources"].clone();
    spec["spec"]["scope"]["sourceVersions"] = snapshot["sourceVersions"].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":snapshot["sources"]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"source-snapshot-read","records":snapshot["records"]}),
        1400,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact", "{r}");
    let item = &r["result"]["effect"]["artifact"]["prepare"]["items"][0];
    assert_eq!(item["source"]["revision"], 43);
    assert_eq!(item["dependsOn"]["rowRevision"], 7);
    assert_eq!(item["dependsOn"]["judgmentRevision"], 43);
    assert_eq!(item["dependsOn"]["accessEpoch"], 3);
}
#[test]
fn restored_explanation_packets_cannot_change_a_current_read_excerpt() {
    let r = explaining_content();
    let mut state = r["result"]["state"].clone();
    state["artifact"]["explainPacket"]["cards"][0]["allowedBody"] = json!("Invented record.");
    let next = advance(&state, json!({"type":"cancel"}), 1700);
    assert_eq!(
        next["ok"], false,
        "tampered current decision packet cannot survive restoration"
    );
}
#[test]
fn chrome_local_images_are_blocked_until_the_actual_measurement_port_supports_them() {
    let mut p = policy()["policy"].clone();
    p["mode"] = json!("only_on_device");
    p["task"] = json!("vision");
    p["input"]["imageCount"] = json!(1);
    p["input"]["imageMimeTypes"] = json!(["image/png"]);
    p["modelProfile"]["modalities"] = json!(["text", "image"]);
    bind_policy(&mut p);
    let result = run(&json!({"schemaVersion":1,"operation":"runtime_policy","policy":p}));
    assert_eq!(result["result"]["reason"], "local_input_unsupported");
}
fn packet_for_body(body: &str) -> Value {
    use memoed_core::{
        Record,
        runtime::{
            ReadCommand, ReadResult, ReadTool, RunSpec, RuntimeArtifact, build_explain_packet,
        },
    };
    use sha2::{Digest, Sha256};
    let mut spec = with_bound_content(scoped_spec());
    let c = &mut spec["spec"]["records"][0]["content"];
    c["body"] = json!(body);
    c["originalSha256"] = json!(
        Sha256::digest(body.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    c["anchor"]["endByte"] = json!(body.len());
    let record: Record = serde_json::from_value(spec["spec"]["records"][0].clone()).unwrap();
    let spec: RunSpec = serde_json::from_value(spec["spec"].clone()).unwrap();
    let source = spec.scope.sources[0].clone();
    let artifact = RuntimeArtifact {
        sources: vec![source.clone()],
        read_results: vec![ReadResult {
            command: ReadCommand {
                tool: ReadTool::GetEvidence,
                sources: vec![source],
            },
            records: vec![record],
            receipt_id: "synthetic-read".into(),
        }],
        ..Default::default()
    };
    serde_json::to_value(build_explain_packet(&spec, &artifact).unwrap().unwrap()).unwrap()
}
#[test]
fn contact_redaction_preserves_the_selected_excerpt_instead_of_discarding_its_source() {
    for body in [
        "[메모] 합성 강문 기록입니다.",
        "숙소 010-1234-5678 로 예약 확인.",
        "합성 참고 글 hana@example.test 문의.",
    ] {
        let packet = packet_for_body(body);
        let evidence = &packet["cards"][0]["evidence"];
        assert!(
            evidence.is_object(),
            "normal content must survive as a redacted excerpt"
        );
        let shown = packet.to_string();
        assert!(!shown.contains("010-1234-5678"));
        assert!(!shown.contains("hana@example.test"));
    }
    let body = format!("{} https://example.test/", "합성 깨끗한 문장 ".repeat(30));
    assert!(packet_for_body(&body)["cards"][0]["evidence"].is_object());
}
#[test]
fn literal_content_projection_does_not_reserve_a_paid_echo_generation() {
    let spec = with_bound_content(scoped_spec());
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    assert_eq!(r["result"]["state"]["ledger"]["logicalCalls"], 1);
    assert_eq!(
        r["result"]["effect"]["artifact"]["explanations"][0]["origin"],
        "deterministic_template"
    );
}
#[test]
fn prepare_metadata_fallback_uses_the_requested_locale() {
    let mut spec = scoped_spec();
    spec["spec"]["kind"] = json!("prepare");
    spec["spec"]["locale"] = json!("ko");
    let record = spec["spec"]["records"][0].clone();
    let r = flight_from_spec(spec);
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"source-a","revision":1}]}]}),
        ),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"read-1","records":[record]}),
        1400,
    );
    assert_eq!(
        r["result"]["effect"]["artifact"]["prepare"]["items"][0]["body"],
        "방문 미확인 참고 자료"
    );
}
#[test]
fn publication_keeps_full_source_bodies_in_protected_state_and_emits_only_the_display_projection() {
    let r = explaining_content();
    let artifact = &r["result"]["effect"]["artifact"];
    assert!(
        artifact["readResults"][0]["records"][0]
            .get("content")
            .is_none(),
        "commit payload must not duplicate the original body"
    );
    assert!(
        r["result"]["state"]["artifact"]["readResults"][0]["records"][0]["content"].is_object()
    );
    let done = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"commit-1","records":[]}),
        1600,
    );
    assert!(
        done["result"]["view"]["artifact"]["readResults"][0]["records"][0]
            .get("content")
            .is_none()
    );
    assert!(
        done["result"]["state"]["artifact"]["readResults"][0]["records"][0]["content"].is_object()
    );
}

#[test]
fn completed_host_io_retains_its_receipt_after_deadline_lease_or_revocation() {
    for kind in ["ingest", "sync", "export"] {
        for veto in ["deadline", "lease", "revocation"] {
            let mut spec = start_spec();
            spec["spec"]["kind"] = json!(kind);
            spec["spec"]["scope"]["share"] = json!(true);
            spec["spec"]["scope"]["sync"] = json!(true);
            if veto == "lease" {
                spec["spec"]["lease"]["expiresAtMs"] = json!(2000);
            }
            let r = run(&spec);
            let r = advance(
                &r["result"]["state"],
                json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
                1100,
            );
            let id = r["result"]["effect"]["id"].clone();
            let now = if veto == "deadline" { 46000 } else { 2000 };
            let mut q = json!({"schemaVersion":1,"operation":"runtime_advance","state":r["result"]["state"],"expectedRevision":r["result"]["state"]["revision"],"nowMs":now,"authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,"sourceRevision":7,"cloudAi":true,"sync":true,"share":true,"deleted":veto=="revocation","observedAtMs":now,"leaseGeneration":1,"serverSequence":10,"sourceVersions":r["result"]["state"]["spec"]["scope"]["sourceVersions"]},"event":{"type":"host_completed","effectId":id,"success":true,"receiptId":"completed-host-receipt","records":[]}});
            let out = run(&q);
            assert_eq!(out["ok"], true, "{kind}/{veto}: {out}");
            let result = &out["result"];
            assert!(
                result["effect"].is_null(),
                "already completed {kind}/{veto}: {out}"
            );
            assert_eq!(
                result["state"]["status"],
                if veto == "deadline" {
                    "expired"
                } else {
                    "invalidated"
                }
            );
            assert_eq!(
                result["state"]["reason"],
                "completed_after_execution_authority_ended"
            );
            assert!(result["view"]["artifact"].is_null());
            assert_eq!(result["state"]["hostCompletions"][0]["effectId"], id);
            assert_eq!(
                result["state"]["hostCompletions"][0]["receiptId"],
                "completed-host-receipt"
            );
            q["operation"] = json!("runtime_restore");
            q.as_object_mut().unwrap().remove("event");
            q["state"] = result["state"].clone();
            q["expectedRevision"] = result["state"]["revision"].clone();
            let restored = run(&q);
            assert_eq!(restored["ok"], true, "{restored}");
            assert!(restored["result"]["effect"].is_null());
            assert_eq!(
                restored["result"]["state"]["hostCompletions"][0]["receiptId"],
                "completed-host-receipt"
            );
            assert!(restored["result"]["view"]["artifact"].is_null());
        }
    }
}
#[test]
fn local_only_cloud_provenance_is_a_privacy_violation_even_with_zero_network_count() {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["mode"] = json!("only_on_device");
        bind_policy(p);
    }
    let r = flight_from_spec(spec);
    assert_eq!(r["result"]["effect"]["request"]["mode"], "only_on_device");
    let mut event = success_event(&r, json!({"type":"plan","steps":[]}));
    event["provenance"] = json!("in_cloud");
    event["observedLocal"] = json!(1);
    event["observedCloud"] = json!(0);
    let out = advance(&r["result"]["state"], event, 1300);
    assert_eq!(
        out["result"]["state"]["status"], "privacy_violation",
        "{out}"
    );
    assert_eq!(out["result"]["view"]["canContinue"], false);
}

#[test]
fn a_rejected_capture_reservation_keeps_completed_transcripts_available_for_partial_continuation() {
    let r = flight_from_spec(capture_spec());
    let mut e = success_event(
        &r,
        json!({"type":"transcript","inputRef":"chunk-1","text":"Saved reference.","uncertainty":"low","method":"speech_transcription"}),
    );
    e["provenance"] = json!("in_cloud");
    e["observedLocal"] = json!(0);
    e["observedCloud"] = json!(1);
    e["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
    let r = advance(&r["result"]["state"], e, 1300);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_rejected","effectId":r["result"]["effect"]["id"]}),
        1500,
    );
    assert_eq!(r["result"]["state"]["status"], "deferred");
    assert_eq!(r["result"]["view"]["canContinue"], true, "{r}");
    let next = advance(
        &r["result"]["state"],
        json!({"type":"continue_partial"}),
        1600,
    );
    assert_eq!(next["ok"], true, "{next}");
    assert_eq!(
        next["result"]["state"]["artifact"]["transcripts"][0]["text"],
        "Saved reference."
    );
    assert_eq!(
        next["result"]["state"]["artifact"]["omissions"][0]["inputRef"],
        "chunk-2"
    );
    assert_eq!(next["result"]["state"]["ledger"]["logicalCalls"], 1);
}

#[test]
fn a_committed_artifact_receipt_is_retained_when_its_ack_arrives_at_the_deadline() {
    let r = in_flight();
    let r = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1400,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1500,
    );
    let r = advance(
        &r["result"]["state"],
        success_event(
            &r,
            json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}),
        ),
        1600,
    );
    assert_eq!(r["result"]["effect"]["kind"], "commit_artifact");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"committed-artifact","records":[]}),
        46000,
    );
    assert_eq!(r["result"]["state"]["status"], "expired");
    assert!(r["result"]["effect"].is_null());
    assert!(r["result"]["view"]["artifact"].is_null());
    assert_eq!(
        r["result"]["state"]["hostCompletions"][0]["receiptId"],
        "committed-artifact"
    );
}

#[test]
fn the_api_absence_flag_cannot_be_reused_for_another_mode_or_sdk_surface() {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["host"]["localApi"] = json!(false);
        p["host"]["localReady"] = json!(false);
    }
    let started = run(&spec);
    let mut q = input_admission_request(&started["result"]["state"], 1, 1100);
    q["operation"] = json!("runtime_advance");
    q.as_object_mut().unwrap().remove("measurements");
    q["event"] = json!({"type":"authority_refreshed","effectId":started["result"]["effect"]["id"]});
    let measured = run(&q);
    assert_eq!(
        measured["result"]["effect"]["request"]["localApiUnavailable"],
        true
    );
    assert_eq!(
        run(&input_admission_request(
            &measured["result"]["state"],
            1,
            1300
        ))["result"]["permitted"],
        true
    );
    for (field, value) in [
        ("mode", "only_in_cloud"),
        ("surface", "firebase_android"),
        ("sdkVersion", "future"),
    ] {
        let mut state = measured["result"]["state"].clone();
        state["pending"]["request"][field] = json!(value);
        let q = input_admission_request(&state, 1, 1300);
        let checked = run(&q);
        assert_eq!(checked["result"]["permitted"], false, "{field}: {checked}");
    }
}

#[test]
fn completed_host_receipts_remain_restorable_for_the_maximum_legal_run_id() {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("ingest");
    spec["spec"]["runId"] = json!("r".repeat(128));
    let r = run(&spec);
    assert_eq!(r["ok"], true, "{r}");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"host_completed","effectId":r["result"]["effect"]["id"],"success":true,"receiptId":"stored","records":[]}),
        1200,
    );
    assert_eq!(r["result"]["state"]["status"], "completed");
    let mut request = input_admission_request(&r["result"]["state"], 1, 1300);
    request["operation"] = json!("runtime_restore");
    request.as_object_mut().unwrap().remove("measurements");
    let checked = run(&request);
    assert_eq!(
        checked["ok"], true,
        "legal completed state must remain valid: {checked}"
    );
}

// ---- 64d43ff review regressions (runtime RT1–RT7, H4 recovery projection) ----
fn android_capture_begin() -> Value {
    let mut spec = capture_spec();
    spec["operation"] = json!("runtime_begin");
    spec["spec"].as_object_mut().unwrap().remove("policies");
    spec["spec"].as_object_mut().unwrap().remove("audioChunks");
    let p = policy()["policy"].clone();
    let mut host = p["host"].clone();
    host["platform"] = json!("android");
    host["surface"] = json!("firebase_android");
    host["sdkVersion"] = json!("18.2.0+ondevice16.0.0-beta08");
    spec["configuration"] = json!({"host":host,"mode":"prefer_on_device","localAllowed":true,
        "transportId":p["transportId"],"modelProfile":p["modelProfile"],
        "bounds":[
          {"mode":"prefer_on_device","maximum":2,"cloudMaximum":1,"evidenceId":"synthetic-android-hybrid","configDigest":"config-1"},
          {"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-android-cloud","configDigest":"config-1"}]});
    spec
}
fn core_op(state: &Value, operation: &str, now: u64, event: Option<Value>) -> Value {
    let mut q = json!({"schemaVersion":1,"operation":operation,"state":state,
        "expectedRevision":state["revision"],"nowMs":now,
        "authority":{"ownerId":"owner-1","scopeDigest":"digest-1","epoch":4,
            "sourceRevision":7,"cloudAi":state["spec"]["scope"]["cloudAi"],"sync":false,"share":false,
            "deleted":false,"observedAtMs":now,"leaseGeneration":1,"serverSequence":10,
            "sourceVersions":state["spec"]["scope"]["sourceVersions"]}});
    if let Some(e) = event {
        q["event"] = e;
    }
    run(&q)
}

#[test]
fn rt1_a_blocked_future_capture_step_does_not_drop_the_ready_current_asr() {
    let r = run(&android_capture_begin());
    assert_eq!(r["ok"], true, "{r}");
    // The future memo policy alone is exhausted; the current ASR policy is ready.
    let memo = run(
        &json!({"schemaVersion":1,"operation":"runtime_policy","policy":r["result"]["state"]["spec"]["policies"][1]}),
    );
    assert_eq!(memo["result"]["status"], "blocked");
    let a = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_ne!(
        a["result"]["state"]["status"], "deferred",
        "{}",
        a["result"]["state"]
    );
    assert_eq!(
        a["result"]["effect"]["kind"], "reserve_attempts",
        "{}",
        a["result"]
    );
    assert_eq!(a["result"]["view"]["currentTask"], "capture_asr");
    assert_eq!(a["result"]["state"]["inputRequest"]["task"], "capture_asr");
}

#[test]
fn rt2_a_claimed_cleanup_whose_outcome_was_lost_can_be_reissued_after_the_deadline() {
    let r = in_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation");
    let s = c["result"]["state"].clone();
    let lost = c["result"]["effect"]["id"].clone();
    // Before the original deadline a live host may still own the cleanup.
    let early = core_op(
        &s,
        "runtime_advance",
        2000,
        Some(json!({"type":"retry_cleanup"})),
    );
    assert_eq!(early["error"]["code"], "invalid_state", "{early}");
    let p = core_op(&s, "runtime_prepare_effect", 2000, None);
    assert_eq!(p["result"]["view"]["canRetryCleanup"], false);
    // After the deadline the stranded claim gets an explicit, fresh cleanup id.
    let p = core_op(&s, "runtime_restore", 50_000, None);
    assert_eq!(p["result"]["state"]["revision"], s["revision"]);
    assert_eq!(p["result"]["view"]["canRetryCleanup"], true);
    let retry = core_op(
        &s,
        "runtime_advance",
        50_000,
        Some(json!({"type":"retry_cleanup"})),
    );
    assert_eq!(retry["ok"], true, "{retry}");
    let e = &retry["result"]["effect"];
    assert_eq!(e["kind"], "cancel_operation");
    assert_ne!(e["id"], lost);
    assert_eq!(e["targetEffectId"], c["result"]["effect"]["targetEffectId"]);
    assert_eq!(retry["result"]["state"]["ledger"]["logicalCalls"], 1);
    // The stale outcome of the lost claim cannot settle the new cleanup.
    let stale = advance(
        &retry["result"]["state"],
        json!({"type":"cleanup_finished","effectId":lost,"success":true}),
        50_100,
    );
    assert_eq!(stale["error"]["code"], "invalid_state");
    let r = advance(
        &retry["result"]["state"],
        json!({"type":"cleanup_finished","effectId":e["id"],"success":true}),
        50_200,
    );
    assert_eq!(r["result"]["effect"]["kind"], "release_reservation");
    let r = advance(
        &r["result"]["state"],
        json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
        50_300,
    );
    assert_eq!(r["result"]["state"]["status"], "cancelled");
    assert_eq!(r["result"]["state"]["ledger"]["unknown"], 1);
}

#[test]
fn rt3_a_definitive_reservation_rejection_under_a_veto_is_unused_not_unknown() {
    let r = reserved_flow();
    let id = r["result"]["effect"]["id"].clone();
    let out = advance(
        &r["result"]["state"],
        json!({"type":"reservation_rejected","effectId":id}),
        46_000,
    );
    assert_eq!(out["ok"], true, "{out}");
    assert!(
        out["result"]["effect"].is_null(),
        "{}",
        out["result"]["effect"]
    );
    assert_eq!(out["result"]["state"]["status"], "expired");
    assert_eq!(out["result"]["state"]["ledger"]["unknown"], 0);
    assert_eq!(out["result"]["state"]["ledger"]["reserved"], 0);
    assert_eq!(
        out["result"]["state"]["reservations"][0]["verifiedUnused"],
        1
    );
    // An unconfirmed reservation under the same veto stays UNKNOWN and is cancelled.
    let t = advance(&r["result"]["state"], json!({"type":"tick"}), 46_000);
    assert_eq!(t["result"]["effect"]["kind"], "cancel_operation");
    assert_eq!(t["result"]["state"]["ledger"]["unknown"], 1);
}

#[test]
fn rt4_a_tick_during_cleanup_or_after_terminal_is_a_noop() {
    let r = in_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let t = advance(&c["result"]["state"], json!({"type":"tick"}), 1350);
    assert_eq!(t["ok"], true, "{t}");
    assert_eq!(
        t["result"]["state"]["revision"],
        c["result"]["state"]["revision"]
    );
    assert!(t["result"]["effect"].is_null());
    assert_eq!(
        t["result"]["state"]["pending"],
        c["result"]["state"]["pending"]
    );
    let done = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1400,
    );
    let done = advance(
        &done["result"]["state"],
        json!({"type":"cleanup_finished","effectId":done["result"]["effect"]["id"],"success":true}),
        1500,
    );
    assert_eq!(done["result"]["state"]["status"], "cancelled");
    let t = advance(&done["result"]["state"], json!({"type":"tick"}), 1600);
    assert_eq!(t["ok"], true, "{t}");
    assert_eq!(
        t["result"]["state"]["revision"],
        done["result"]["state"]["revision"]
    );
    // Other events after terminal remain rejected.
    let x = advance(&done["result"]["state"], json!({"type":"cancel"}), 1600);
    assert_eq!(x["error"]["code"], "invalid_state");
}

fn interrupted_ingest() -> (Value, Value, Value) {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("ingest");
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["effect"]["kind"], "store_original");
    let store_id = r["result"]["effect"]["id"].clone();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    assert_eq!(c["result"]["state"]["interruptedHostEffectId"], store_id);
    (r, c, store_id)
}

#[test]
fn rt5_a_late_failed_completion_of_an_interrupted_host_effect_is_retained() {
    let (_, c, store_id) = interrupted_ingest();
    let failed = json!({"type":"host_completed","effectId":store_id,"success":false,"receiptId":"store-failed","records":[]});
    // While the cancel cleanup is live the fact is deferred (state unchanged).
    let deferred = advance(&c["result"]["state"], failed.clone(), 1250);
    assert_eq!(deferred["ok"], true, "{deferred}");
    assert_eq!(deferred["result"]["state"], c["result"]["state"]);
    assert_usable(&c["result"]["state"], 1250, "deferred late failure");
    // After cleanup the late failure is accepted once and does not publish.
    let done = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1300,
    );
    let late = advance(&done["result"]["state"], failed, 1350);
    assert_eq!(late["ok"], true, "{late}");
    assert!(late["result"]["state"]["interruptedHostEffectId"].is_null());
    assert_eq!(late["result"]["state"]["status"], "cancelled");
    assert!(late["result"]["state"]["hostCompletions"].is_null());
    assert!(late["result"]["view"]["artifact"].is_null());
    assert_usable(&late["result"]["state"], 1350, "applied late failure");
    // Exactly one fact per interrupted effect: a repeat or a contradicting success
    // is rejected while the stored state stays usable.
    for success in [false, true] {
        let again = advance(
            &late["result"]["state"],
            json!({"type":"host_completed","effectId":store_id,"success":success,"receiptId":"store-x","records":[]}),
            1360,
        );
        assert_eq!(again["error"]["code"], "invalid_state");
    }
    assert_usable(&late["result"]["state"], 1360, "after rejected repeats");
}

#[test]
fn rt6_cloud_use_observed_after_a_local_only_run_is_recorded_as_a_privacy_violation() {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["mode"] = json!("only_on_device");
        bind_policy(p);
    }
    let r = flight_from_spec(spec);
    assert_eq!(r["result"]["effect"]["request"]["mode"], "only_on_device");
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1400,
    );
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1500,
    );
    assert_eq!(c["result"]["state"]["status"], "cancelled");
    let rid = c["result"]["state"]["reservations"][0]["id"].clone();
    assert_eq!(c["result"]["state"]["reservations"][0]["cloudMaximum"], 0);
    let rec = advance(
        &c["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        1600,
    );
    assert_eq!(rec["ok"], true, "{rec}");
    let s = &rec["result"]["state"];
    assert_eq!(s["status"], "privacy_violation");
    assert_eq!(s["reason"], "unexpected_cloud_inference");
    assert_eq!(s["ledger"]["observedCloud"], 1);
    assert_eq!(s["ledger"]["unknown"], 0);
    assert_eq!(
        s["reservations"][0]["reconciliations"][0]["observedCloud"],
        1
    );
    assert!(rec["result"]["view"]["artifact"].is_null());
    // The same receipt cannot be counted twice.
    let again = advance(
        s,
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        1700,
    );
    assert_eq!(again["error"]["code"], "invalid_state");
    // A permitted local observation still reconciles without a violation.
    let ok = advance(
        &c["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-local","observedLocal":1,"observedCloud":0,"verifiedUnused":0}),
        1600,
    );
    assert_eq!(ok["result"]["state"]["status"], "cancelled");
}

#[test]
fn h4_restore_projects_only_unapplied_non_pending_outcomes_for_recovery() {
    // A reservation cancelled before its receipt: the receipt may already be journaled.
    let r = reserved_flow();
    let reserve = r["result"]["effect"].clone();
    assert!(
        r["result"]["recoveryEffects"].is_null(),
        "pending outcomes use the outbox"
    );
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    let expected = json!([{"effectId":reserve["id"],"kind":"reserve_attempts","acceptedEventTypes":["reservation_committed"]}]);
    // A live cleanup outbox is never replaced by a projected receipt.
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation");
    assert!(
        c["result"]["recoveryEffects"].is_null(),
        "{}",
        c["result"]["recoveryEffects"]
    );
    let done = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1300,
    );
    assert_eq!(done["result"]["state"]["status"], "cancelled");
    // Repeated restores of the persisted terminal state are unchanged and idempotent.
    for now in [1400u64, 1500] {
        let p = core_op(&done["result"]["state"], "runtime_restore", now, None);
        assert_eq!(
            p["result"]["state"]["revision"],
            done["result"]["state"]["revision"]
        );
        assert_eq!(p["result"]["recoveryEffects"], expected);
    }
    let applied = advance(
        &done["result"]["state"],
        json!({"type":"reservation_committed","effectId":reserve["id"],"receiptId":"late-receipt"}),
        1600,
    );
    assert_eq!(applied["result"]["effect"]["kind"], "release_reservation");
    assert!(applied["result"]["recoveryEffects"].is_null());
    let dup = advance(
        &applied["result"]["state"],
        json!({"type":"reservation_committed","effectId":reserve["id"],"receiptId":"late-receipt"}),
        1700,
    );
    assert_eq!(dup["error"]["code"], "invalid_state");
    // An interrupted host effect is projected with its original kind only once
    // its cleanup has finished, until its one fact is applied.
    let (_, c, store_id) = interrupted_ingest();
    assert!(
        c["result"]["recoveryEffects"].is_null(),
        "{}",
        c["result"]["recoveryEffects"]
    );
    let done = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        1300,
    );
    assert_eq!(
        done["result"]["recoveryEffects"],
        json!([{"effectId":store_id,"kind":"store_original","acceptedEventTypes":["host_completed"]}])
    );
    let applied = advance(
        &done["result"]["state"],
        json!({"type":"host_completed","effectId":store_id,"success":true,"receiptId":"store-late","records":[]}),
        1400,
    );
    assert_eq!(applied["ok"], true, "{applied}");
    assert!(applied["result"]["recoveryEffects"].is_null());
    assert_eq!(applied["result"]["state"]["status"], "cancelled");
    // An SDK outbox is never projected for automatic recovery.
    let f = in_flight();
    let c = advance(&f["result"]["state"], json!({"type":"cancel"}), 1300);
    assert!(
        c["result"]["recoveryEffects"].is_null(),
        "{}",
        c["result"]["recoveryEffects"]
    );
}

fn local_only_flight() -> Value {
    let mut spec = start_spec();
    for p in spec["spec"]["policies"].as_array_mut().unwrap() {
        p["mode"] = json!("only_on_device");
        bind_policy(p);
    }
    flight_from_spec(spec)
}

#[test]
fn rt1_a_future_capture_step_blocked_for_a_non_continuable_reason_still_stops_before_paid_work() {
    let mut spec = capture_spec();
    spec["spec"]["policies"][1]["mode"] = json!("only_in_cloud");
    spec["spec"]["policies"][1]["cloudAllowed"] = json!(false);
    bind_policy(&mut spec["spec"]["policies"][1]);
    let memo = run(
        &json!({"schemaVersion":1,"operation":"runtime_policy","policy":spec["spec"]["policies"][1]}),
    );
    assert_eq!(memo["result"]["reason"], "cloud_not_allowed");
    let r = run(&spec);
    let a = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(a["result"]["state"]["status"], "deferred");
    assert_eq!(a["result"]["state"]["reason"], "cloud_not_allowed");
    assert!(a["result"]["effect"].is_null());
    assert_eq!(a["result"]["state"]["ledger"]["committed"], 0);
    assert_eq!(a["result"]["state"]["ledger"]["reserved"], 0);
}

#[test]
fn rt2_a_stranded_release_under_a_terminal_status_is_reissued_after_the_deadline() {
    // (1) Late commit at the deadline: expired + release.
    let r = reserved_flow();
    let id = r["result"]["effect"]["id"].clone();
    let c = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":id,"receiptId":"late-r"}),
        46_000,
    );
    assert_eq!(c["result"]["effect"]["kind"], "release_reservation");
    assert_eq!(c["result"]["state"]["status"], "expired");
    // (2) Late receipt after cancellation: cancelled + release.
    let x = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    let x = advance(
        &x["result"]["state"],
        json!({"type":"cleanup_finished","effectId":x["result"]["effect"]["id"],"success":true}),
        1300,
    );
    let x = advance(
        &x["result"]["state"],
        json!({"type":"reservation_committed","effectId":id,"receiptId":"late-r"}),
        1400,
    );
    assert_eq!(x["result"]["effect"]["kind"], "release_reservation");
    for (state, terminal) in [
        (c["result"]["state"].clone(), "expired"),
        (x["result"]["state"].clone(), "cancelled"),
    ] {
        let lost = state["pending"]["id"].clone();
        let p = core_op(&state, "runtime_restore", 50_000, None);
        assert_eq!(p["result"]["view"]["canRetryCleanup"], true, "{terminal}");
        let retry = core_op(
            &state,
            "runtime_advance",
            50_000,
            Some(json!({"type":"retry_cleanup"})),
        );
        assert_eq!(retry["ok"], true, "{retry}");
        let e = &retry["result"]["effect"];
        assert_eq!(e["kind"], "release_reservation");
        assert_ne!(e["id"], lost);
        assert_eq!(e["receiptId"], "late-r");
        assert_eq!(retry["result"]["state"]["status"], terminal);
        let done = advance(
            &retry["result"]["state"],
            json!({"type":"cleanup_finished","effectId":e["id"],"success":true}),
            50_100,
        );
        assert_eq!(done["result"]["state"]["status"], terminal);
        assert_eq!(done["result"]["view"]["cleanupRequired"], false);
    }
}

#[test]
fn rt6_a_violation_observed_after_a_failed_cleanup_keeps_the_cleanup_retryable() {
    let r = local_only_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let f = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        1400,
    );
    assert_eq!(f["result"]["state"]["status"], "cleanup_failed");
    let rid = f["result"]["state"]["reservations"][0]["id"].clone();
    let rec = advance(
        &f["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        1500,
    );
    assert_eq!(rec["ok"], true, "{rec}");
    assert_eq!(rec["result"]["state"]["status"], "cleanup_failed");
    assert_eq!(
        rec["result"]["state"]["reason"],
        "unexpected_cloud_inference"
    );
    assert_eq!(rec["result"]["state"]["ledger"]["observedCloud"], 1);
    assert_eq!(rec["result"]["view"]["canRetryCleanup"], true);
    let mut s = advance(
        &rec["result"]["state"],
        json!({"type":"retry_cleanup"}),
        1600,
    );
    for now in [1700u64, 1800] {
        if s["result"]["effect"].is_null() {
            break;
        }
        s = advance(
            &s["result"]["state"],
            json!({"type":"cleanup_finished","effectId":s["result"]["effect"]["id"],"success":true}),
            now,
        );
    }
    assert_eq!(s["result"]["state"]["status"], "privacy_violation");
    assert_eq!(s["result"]["view"]["cleanupRequired"], false);
    assert!(s["result"]["view"]["artifact"].is_null());
}

#[test]
fn rt5_a_late_failure_keeps_an_existing_reason_and_records_the_fact() {
    let (_, c, store_id) = interrupted_ingest();
    let f = advance(
        &c["result"]["state"],
        json!({"type":"effect_failed","effectId":c["result"]["effect"]["id"],"error":"unknown"}),
        1300,
    );
    assert_eq!(f["result"]["state"]["status"], "cleanup_failed");
    let before = f["result"]["state"]["reason"].clone();
    assert_eq!(before, "cleanup_failed");
    let late = advance(
        &f["result"]["state"],
        json!({"type":"host_completed","effectId":store_id,"success":false,"receiptId":"store-failed","records":[]}),
        1350,
    );
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["state"]["reason"], before);
    let failures = late["result"]["state"]["hostFailures"].as_array().unwrap();
    assert!(
        failures.iter().any(|h| h["effectId"] == store_id),
        "{failures:?}"
    );
    assert_eq!(late["result"]["view"]["canRetryCleanup"], true);
}

#[test]
fn h4_a_legacy_interrupted_id_without_kind_restores_with_a_derived_projection() {
    let (_, c, store_id) = interrupted_ingest();
    let mut legacy = c["result"]["state"].clone();
    legacy
        .as_object_mut()
        .unwrap()
        .remove("interruptedHostEffectKind");
    let p = core_op(&legacy, "runtime_restore", 1300, None);
    assert_eq!(p["ok"], true, "{p}");
    // Not projected while its cancel cleanup is live.
    assert!(p["result"]["recoveryEffects"].is_null());
    let done = advance(
        &legacy,
        json!({"type":"cleanup_finished","effectId":legacy["pending"]["id"],"success":true}),
        1320,
    );
    // No reads and no remaining step: the interrupted effect is exactly the final one.
    assert_eq!(
        done["result"]["recoveryEffects"],
        json!([{"effectId":store_id,"kind":"store_original","acceptedEventTypes":["host_completed"]}])
    );
    let late = advance(
        &done["result"]["state"],
        json!({"type":"host_completed","effectId":store_id,"success":true,"receiptId":"store-late","records":[]}),
        1350,
    );
    assert_eq!(late["ok"], true, "{late}");
    assert_usable(&late["result"]["state"], 1350, "legacy derived projection");
    // A kind without its id is never valid.
    let mut bad = c["result"]["state"].clone();
    bad.as_object_mut()
        .unwrap()
        .remove("interruptedHostEffectId");
    let p = core_op(&bad, "runtime_restore", 1300, None);
    assert_eq!(p["error"]["code"], "invalid_state");
}

#[test]
fn h4_checkpoints_serialized_by_64d43ff_restore_and_project_only_exact_kinds() {
    // Produced by the unmodified 64d43ff Core (no interruptedHostEffectKind field).
    let doc: Value =
        serde_json::from_str(include_str!("data/legacy-64d43ff-interrupted.json")).unwrap();
    for (case, expected) in [
        ("storeOriginal", Some("store_original")),
        ("readBeforeLastStep", Some("read_tool")),
        // A read after the last step cannot be told from a final effect: no projection.
        ("readAfterLastStep", None),
    ] {
        let state = &doc[case]["state"];
        let id = &doc[case]["effectId"];
        assert!(state.get("interruptedHostEffectKind").is_none(), "{case}");
        // Restored as is while its cancel cleanup is live: nothing projected yet.
        let first = core_op(state, "runtime_restore", 1400, None);
        assert_eq!(first["ok"], true, "{case}: {first}");
        assert_eq!(
            first["result"]["state"]["revision"], state["revision"],
            "{case}"
        );
        assert!(first["result"]["recoveryEffects"].is_null(), "{case}");
        assert_eq!(
            first["result"]["effect"]["kind"], "cancel_operation",
            "{case}"
        );
        let late = json!({"type":"host_completed","effectId":id,"success":true,"receiptId":"legacy-late","records":[]});
        let deferred = advance(state, late.clone(), 1450);
        assert_eq!(
            deferred["result"]["state"], *state,
            "{case}: deferred during cleanup"
        );
        // The real cleanup completes; then the exact kind is projected when derivable.
        let done = advance(
            state,
            json!({"type":"cleanup_finished","effectId":state["pending"]["id"],"success":true}),
            1500,
        );
        assert_eq!(done["ok"], true, "{case}: {done}");
        assert_usable(&done["result"]["state"], 1500, case);
        let again = core_op(&done["result"]["state"], "runtime_restore", 1550, None);
        assert_eq!(
            again["result"]["recoveryEffects"], done["result"]["recoveryEffects"],
            "{case}"
        );
        match expected {
            Some(kind) => assert_eq!(
                done["result"]["recoveryEffects"],
                json!([{"effectId":id,"kind":kind,"acceptedEventTypes":["host_completed"]}]),
                "{case}"
            ),
            None => assert!(done["result"]["recoveryEffects"].is_null(), "{case}"),
        }
        // The single late fact is accepted once in every case, then never again.
        let applied = advance(&done["result"]["state"], late, 1600);
        assert_eq!(applied["ok"], true, "{case}: {applied}");
        assert!(applied["result"]["recoveryEffects"].is_null(), "{case}");
        assert_usable(&applied["result"]["state"], 1600, case);
        let dup = advance(
            &applied["result"]["state"],
            json!({"type":"host_completed","effectId":id,"success":true,"receiptId":"legacy-late-2","records":[]}),
            1700,
        );
        assert_eq!(dup["error"]["code"], "invalid_state", "{case}");
        assert_usable(&applied["result"]["state"], 1700, case);
    }
}

#[test]
fn rt6_the_violation_reason_survives_a_cleanup_failure_on_the_way_to_privacy_violation() {
    let r = local_only_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let f = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        1400,
    );
    let rid = f["result"]["state"]["reservations"][0]["id"].clone();
    let rec = advance(
        &f["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        1500,
    );
    let retry = advance(
        &rec["result"]["state"],
        json!({"type":"retry_cleanup"}),
        1600,
    );
    let failed = advance(
        &retry["result"]["state"],
        json!({"type":"effect_failed","effectId":retry["result"]["effect"]["id"],"error":"unknown"}),
        1700,
    );
    assert_eq!(failed["result"]["state"]["status"], "cleanup_failed");
    let mut s = advance(
        &failed["result"]["state"],
        json!({"type":"retry_cleanup"}),
        1800,
    );
    for now in [1900u64, 2000] {
        if s["result"]["effect"].is_null() {
            break;
        }
        s = advance(
            &s["result"]["state"],
            json!({"type":"cleanup_finished","effectId":s["result"]["effect"]["id"],"success":true}),
            now,
        );
    }
    assert_eq!(s["result"]["state"]["status"], "privacy_violation");
    assert_eq!(s["result"]["state"]["reason"], "unexpected_cloud_inference");
}

#[test]
fn rt5_a_full_failure_record_still_settles_the_interrupted_effect_once() {
    let (_, c, store_id) = interrupted_ingest();
    let mut state = c["result"]["state"].clone();
    state["hostFailures"] = json!(
        (0..64)
            .map(|_| json!({"effectId":"run-1:1","error":"unknown","observedAtMs":1000}))
            .collect::<Vec<_>>()
    );
    let done = advance(
        &state,
        json!({"type":"cleanup_finished","effectId":state["pending"]["id"],"success":true}),
        1240,
    );
    let late = advance(
        &done["result"]["state"],
        json!({"type":"host_completed","effectId":store_id,"success":false,"receiptId":"store-failed","records":[]}),
        1250,
    );
    assert_eq!(late["ok"], true, "{late}");
    assert_usable(&late["result"]["state"], 1250, "full failure record");
    assert!(late["result"]["state"]["interruptedHostEffectId"].is_null());
    assert!(late["result"]["recoveryEffects"].is_null());
    assert_eq!(
        late["result"]["state"]["hostFailures"]
            .as_array()
            .unwrap()
            .len(),
        64
    );
}

#[test]
fn rt2_a_live_release_under_cleanup_failed_is_reissued_only_after_the_deadline() {
    let r = reserved_flow();
    let id = r["result"]["effect"]["id"].clone();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1200);
    let f = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        1300,
    );
    assert_eq!(f["result"]["state"]["status"], "cleanup_failed");
    let l = advance(
        &f["result"]["state"],
        json!({"type":"reservation_committed","effectId":id,"receiptId":"late-r"}),
        1400,
    );
    assert_eq!(l["result"]["effect"]["kind"], "release_reservation");
    assert_eq!(
        l["result"]["view"]["canRetryCleanup"], false,
        "a live outbox is not retryable"
    );
    let early = advance(&l["result"]["state"], json!({"type":"retry_cleanup"}), 2000);
    assert_eq!(early["error"]["code"], "invalid_state");
    let p = core_op(&l["result"]["state"], "runtime_restore", 50_000, None);
    assert_eq!(p["result"]["view"]["canRetryCleanup"], true);
    let retry = core_op(
        &l["result"]["state"],
        "runtime_advance",
        50_000,
        Some(json!({"type":"retry_cleanup"})),
    );
    assert_eq!(retry["ok"], true, "{retry}");
    assert_eq!(retry["result"]["state"]["status"], "cancelling");
    assert_eq!(retry["result"]["view"]["canRetryCleanup"], false);
    let done = advance(
        &retry["result"]["state"],
        json!({"type":"cleanup_finished","effectId":retry["result"]["effect"]["id"],"success":true}),
        50_100,
    );
    assert_eq!(done["result"]["view"]["cleanupRequired"], false);
    assert_eq!(done["result"]["state"]["status"], "cancelled");
}

#[test]
fn rt5_a_late_success_keeps_an_existing_reason_and_its_receipt() {
    let (_, c, store_id) = interrupted_ingest();
    let f = advance(
        &c["result"]["state"],
        json!({"type":"effect_failed","effectId":c["result"]["effect"]["id"],"error":"unknown"}),
        1300,
    );
    assert_eq!(f["result"]["state"]["reason"], "cleanup_failed");
    let late = advance(
        &f["result"]["state"],
        json!({"type":"host_completed","effectId":store_id,"success":true,"receiptId":"store-late","records":[]}),
        1350,
    );
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["state"]["reason"], "cleanup_failed");
    assert_eq!(
        late["result"]["state"]["hostCompletions"][0]["receiptId"],
        "store-late"
    );
}

// ---- integration-fix-v1: I1 (late interrupted fact during cleanup), I4 (64d43ff packets), I6 ----
fn auth_op(state: &Value, operation: &str, now: u64, event: Option<Value>, deleted: bool) -> Value {
    let sc = &state["spec"]["scope"];
    let mut q = json!({"schemaVersion":1,"operation":operation,"state":state,
        "expectedRevision":state["revision"],"nowMs":now,
        "authority":{"ownerId":state["spec"]["ownerId"],"scopeDigest":sc["digest"],"epoch":sc["epoch"],
            "sourceRevision":sc["sourceRevision"],"cloudAi":sc["cloudAi"],"sync":sc["sync"],"share":sc["share"],
            "deleted":deleted,"observedAtMs":now,"leaseGeneration":state["spec"]["lease"]["generation"],
            "serverSequence":sc["serverSequence"].as_u64().unwrap().max(state["lastServerSequence"].as_u64().unwrap()),
            "sourceVersions":sc["sourceVersions"]}});
    if let Some(e) = event {
        q["event"] = e;
    }
    run(&q)
}
/// A Core state is usable iff every follow-up entry point accepts it.
fn assert_usable(state: &Value, now: u64, what: &str) {
    for name in ["runtime_restore", "runtime_prepare_effect"] {
        let r = auth_op(state, name, now, None, false);
        assert_eq!(r["ok"], true, "{what}: {name} rejected the state: {r}");
    }
    let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":state}));
    assert_eq!(
        w["ok"], true,
        "{what}: withhold_view rejected the state: {w}"
    );
}
/// Ingest with `store_original` in flight, interrupted by `trigger`.
fn ingest_interrupted_by(trigger: &str) -> (Value, Value) {
    let mut spec = start_spec();
    spec["spec"]["kind"] = json!("ingest");
    let r = run(&spec);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    assert_eq!(r["result"]["effect"]["kind"], "store_original");
    let store = r["result"]["effect"]["id"].clone();
    let s = &r["result"]["state"];
    let c = match trigger {
        "cancel" => advance(s, json!({"type":"cancel"}), 1200),
        "expiry" => auth_op(
            s,
            "runtime_advance",
            46_000,
            Some(json!({"type":"tick"})),
            false,
        ),
        "revocation" => auth_op(
            s,
            "runtime_advance",
            1200,
            Some(json!({"type":"tick"})),
            true,
        ),
        _ => unreachable!(),
    };
    assert_eq!(c["ok"], true, "{trigger}: {c}");
    assert_eq!(
        c["result"]["effect"]["kind"], "cancel_operation",
        "{trigger}: {c}"
    );
    assert_eq!(c["result"]["state"]["interruptedHostEffectId"], store);
    (c["result"].clone(), store)
}

#[test]
fn i1_a_late_interrupted_fact_during_cleanup_is_deferred_without_breaking_the_state() {
    for trigger in ["cancel", "expiry", "revocation"] {
        for success in [true, false] {
            let what = format!("{trigger} success={success}");
            let (c, store) = ingest_interrupted_by(trigger);
            let s = &c["state"];
            let now = if trigger == "expiry" { 46_100 } else { 1300 };
            // Not projected while the cleanup outbox is live.
            assert!(
                c["recoveryEffects"].is_null(),
                "{what}: {}",
                c["recoveryEffects"]
            );
            let late = json!({"type":"host_completed","effectId":store,"success":success,"receiptId":"store-late","records":[]});
            // Before the cleanup ACK: deferred, no revision/pending change.
            let d = auth_op(s, "runtime_advance", now, Some(late.clone()), false);
            assert_eq!(d["ok"], true, "{what}: {d}");
            assert_eq!(
                d["result"]["state"], *s,
                "{what}: a deferred fact must not change the state"
            );
            assert!(d["result"]["effect"].is_null(), "{what}");
            assert_usable(s, now, &what);
            // A duplicate before the ACK is the same no-op.
            let d2 = auth_op(s, "runtime_advance", now, Some(late.clone()), false);
            assert_eq!(d2["result"]["state"], *s, "{what}");
            // Restart during cleanup: still no projection, cleanup outbox unchanged.
            let restart = auth_op(s, "runtime_restore", now + 10, None, false);
            assert_eq!(
                restart["result"]["state"]["revision"], s["revision"],
                "{what}"
            );
            assert!(restart["result"]["recoveryEffects"].is_null(), "{what}");
            assert_eq!(
                restart["result"]["effect"]["id"], s["pending"]["id"],
                "{what}"
            );
            // Finish the real cleanup.
            let done = auth_op(
                s,
                "runtime_advance",
                now + 20,
                Some(
                    json!({"type":"cleanup_finished","effectId":s["pending"]["id"],"success":true}),
                ),
                false,
            );
            assert_eq!(done["ok"], true, "{what}: {done}");
            let done = &done["result"];
            assert!(
                done["state"]["pending"].is_null(),
                "{what}: {}",
                done["state"]["pending"]
            );
            assert_eq!(done["view"]["cleanupRequired"], false, "{what}");
            assert_usable(&done["state"], now + 20, &what);
            // After the ACK the journaled fact is projected once and applied once.
            assert_eq!(
                done["recoveryEffects"],
                json!([{"effectId":store,"kind":"store_original","acceptedEventTypes":["host_completed"]}]),
                "{what}"
            );
            let applied = auth_op(
                &done["state"],
                "runtime_advance",
                now + 30,
                Some(late.clone()),
                false,
            );
            assert_eq!(applied["ok"], true, "{what}: {applied}");
            let a = &applied["result"];
            assert!(a["recoveryEffects"].is_null(), "{what}");
            assert!(a["state"]["interruptedHostEffectId"].is_null(), "{what}");
            assert!(
                a["view"]["artifact"].is_null(),
                "{what}: a late fact never publishes"
            );
            if success {
                assert_eq!(
                    a["state"]["hostCompletions"][0]["receiptId"], "store-late",
                    "{what}"
                );
            } else {
                assert!(
                    a["state"]["hostFailures"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|h| h["effectId"] == store),
                    "{what}"
                );
            }
            assert_usable(&a["state"], now + 30, &what);
            // A later duplicate is rejected while the stored state stays usable.
            let dup = auth_op(&a["state"], "runtime_advance", now + 40, Some(late), false);
            assert_eq!(dup["error"]["code"], "invalid_state", "{what}");
            assert_usable(&a["state"], now + 40, &what);
        }
    }
}

#[test]
fn i1_the_64d43ff_checkpoint_completes_its_cleanup_after_a_deferred_late_fact() {
    let doc: Value =
        serde_json::from_str(include_str!("data/legacy-64d43ff-interrupted.json")).unwrap();
    let s = &doc["storeOriginal"]["state"];
    let id = &doc["storeOriginal"]["effectId"];
    let r = auth_op(s, "runtime_restore", 1400, None, false);
    assert!(
        r["result"]["recoveryEffects"].is_null(),
        "{}",
        r["result"]["recoveryEffects"]
    );
    let late = json!({"type":"host_completed","effectId":id,"success":true,"receiptId":"legacy-late","records":[]});
    let d = auth_op(s, "runtime_advance", 1450, Some(late.clone()), false);
    assert_eq!(d["result"]["state"], *s);
    let done = auth_op(
        s,
        "runtime_advance",
        1500,
        Some(json!({"type":"cleanup_finished","effectId":s["pending"]["id"],"success":true})),
        false,
    );
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["result"]["recoveryEffects"][0]["effectId"], *id);
    let a = auth_op(
        &done["result"]["state"],
        "runtime_advance",
        1600,
        Some(late),
        false,
    );
    assert_eq!(a["ok"], true, "{a}");
    assert_usable(&a["result"]["state"], 1600, "legacy checkpoint");
}

fn legacy_packets() -> Value {
    serde_json::from_str(include_str!("data/legacy-64d43ff-explain-packet.json")).unwrap()
}

#[test]
fn i4_completed_64d43ff_packets_restore_hidden_as_invalidated_without_rerun() {
    let doc = legacy_packets();
    for case in ["textGoalCompleted", "prepareCompleted"] {
        let s = &doc[case];
        assert_eq!(
            s["artifact"]["explainPacket"]["policyVersion"],
            "explain-literal@4"
        );
        let now = s["lastNowMs"].as_u64().unwrap() + 10;
        let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
        assert_eq!(w["ok"], true, "{case}: {w}");
        assert!(w["result"]["artifact"].is_null(), "{case}");
        let r = auth_op(s, "runtime_restore", now, None, false);
        assert_eq!(r["ok"], true, "{case}: {r}");
        let v = &r["result"]["view"];
        assert_eq!(v["status"], "invalidated", "{case}");
        assert_eq!(v["reason"], "artifact_policy_superseded", "{case}");
        assert!(v["artifact"].is_null(), "{case}");
        assert!(
            r["result"]["effect"].is_null(),
            "{case}: no external re-execution"
        );
        // The original artifact stays in protected state; repeated restores stay hidden.
        let again = auth_op(
            &r["result"]["state"],
            "runtime_restore",
            now + 10,
            None,
            false,
        );
        assert_eq!(again["result"]["view"]["status"], "invalidated", "{case}");
        assert!(again["result"]["view"]["artifact"].is_null(), "{case}");
        assert_eq!(
            r["result"]["state"]["ledger"], s["ledger"],
            "{case}: accounting unchanged"
        );
    }
}

#[test]
fn i4_a_64d43ff_packet_cancelled_during_commit_finishes_cleanup_hidden() {
    let doc = legacy_packets();
    for case in [
        "textGoalCancelledDuringCommit",
        "prepareCancelledDuringCommit",
    ] {
        let s = &doc[case]["state"];
        let now = s["lastNowMs"].as_u64().unwrap() + 10;
        let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
        assert_eq!(w["ok"], true, "{case}: {w}");
        let r = auth_op(s, "runtime_restore", now, None, false);
        assert_eq!(r["ok"], true, "{case}: {r}");
        assert_eq!(
            r["result"]["effect"]["kind"], "cancel_operation",
            "{case}: cleanup stays executable"
        );
        let done = auth_op(
            &r["result"]["state"],
            "runtime_advance",
            now + 10,
            Some(
                json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
            ),
            false,
        );
        assert_eq!(done["ok"], true, "{case}: {done}");
        assert!(done["result"]["view"]["artifact"].is_null(), "{case}");
        assert_eq!(done["result"]["view"]["cleanupRequired"], false, "{case}");
        assert_usable(&done["result"]["state"], now + 10, case);
    }
}

#[test]
fn i4_an_unknown_or_forged_policy_packet_is_still_rejected() {
    let doc = legacy_packets();
    let mut s = doc["textGoalCompleted"].clone();
    // An unknown past version is not migrated.
    s["artifact"]["explainPacket"]["policyVersion"] = json!("explain-literal@3");
    let r = auth_op(&s, "runtime_restore", 900_000, None, false);
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
    // A superseded version with a different owner/source binding is still rejected.
    let mut s = doc["textGoalCompleted"].clone();
    s["artifact"]["sources"] = json!([{"originalId":"src-forged","revision":1}]);
    let r = auth_op(&s, "runtime_restore", 900_000, None, false);
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
    let mut s = doc["textGoalCompleted"].clone();
    s["ledger"]["committed"] = json!(9);
    let r = auth_op(&s, "runtime_restore", 900_000, None, false);
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
}

#[test]
fn i6_the_privacy_violation_reason_survives_a_failed_cleanup_retry() {
    let r = local_only_flight();
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let f = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":false}),
        1400,
    );
    let rid = f["result"]["state"]["reservations"][0]["id"].clone();
    let rec = advance(
        &f["result"]["state"],
        json!({"type":"reconcile_reservation","reservationId":rid,"receiptId":"host-observed-cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0}),
        1500,
    );
    let retry = advance(
        &rec["result"]["state"],
        json!({"type":"retry_cleanup"}),
        1600,
    );
    let failed = advance(
        &retry["result"]["state"],
        json!({"type":"effect_failed","effectId":retry["result"]["effect"]["id"],"error":"unknown"}),
        1700,
    );
    assert_eq!(failed["result"]["state"]["status"], "cleanup_failed");
    assert_eq!(
        failed["result"]["view"]["reason"],
        "unexpected_cloud_inference"
    );
    let restored = auth_op(
        &failed["result"]["state"],
        "runtime_restore",
        1800,
        None,
        false,
    );
    assert_eq!(
        restored["result"]["view"]["reason"],
        "unexpected_cloud_inference"
    );
    assert_eq!(restored["result"]["state"]["ledger"]["observedCloud"], 1);
}

#[test]
fn i4_a_superseded_packet_outside_its_64d43ff_shape_or_binding_is_rejected() {
    let doc = legacy_packets();
    let base = doc["textGoalCompleted"].clone();
    let restore = |s: &Value| auth_op(s, "runtime_restore", 900_000, None, false);
    assert_eq!(restore(&base)["ok"], true);
    let mut cases: Vec<(&str, Value)> = Vec::new();
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["cards"][0]["source"]["originalId"] = json!("src-never-read");
    cases.push(("card source not read", s));
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["cards"][0]["allowedBody"] = json!("FORGED 010-1234-5678");
    cases.push(("card body without matching digests", s));
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["decisionDigest"] = json!("0".repeat(64));
    cases.push(("decision digest", s));
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["packetSha256"] = json!("0".repeat(64));
    cases.push(("packet digest", s));
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["locale"] = json!("en");
    cases.push(("locale", s));
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["queryDigest"] = json!("0".repeat(64));
    cases.push(("query digest", s));
    let mut s = base.clone();
    s["stepIndex"] = json!(1);
    cases.push(("explain stage still current", s));
    let mut s = base.clone();
    s["spec"]["kind"] = json!("ingest");
    cases.push(("not an explain/prepare kind", s));
    let mut s = base.clone();
    s["artifact"]["explanations"][0]["body"] = json!("FORGED");
    cases.push(("explanation differs from the stored packet template", s));
    for (what, s) in cases {
        let r = restore(&s);
        assert_eq!(r["error"]["code"], "invalid_state", "{what}: {r}");
        let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
        assert_eq!(w["error"]["code"], "invalid_state", "{what}: {w}");
    }
    // A prepare item naming an unread source is rejected too.
    let mut s = doc["prepareCompleted"].clone();
    assert_eq!(restore(&s)["ok"], true);
    s["artifact"]["prepare"]["items"][0]["source"]["originalId"] = json!("src-never-read");
    assert_eq!(restore(&s)["error"]["code"], "invalid_state");
}

fn rehash_packet(packet: &mut Value) {
    let sha = |v: &Value| memoed_core::content::sha256(&serde_json::to_vec(v).unwrap());
    packet["decisionDigest"] = json!(sha(&packet["cards"]));
    let mut v = packet.clone();
    v.as_object_mut().unwrap().remove("packetSha256");
    packet["packetSha256"] = json!(sha(&v));
}

#[test]
fn i4_round3_a_terminal_outbox_and_reordered_cards_are_rejected_even_with_rehashed_digests() {
    let doc = legacy_packets();
    let restore = |s: &Value| auth_op(s, "runtime_restore", 900_000, None, false);
    // The rehash helper reproduces the stored digests exactly.
    let mut same = doc["prepareCompleted"].clone();
    rehash_packet(&mut same["artifact"]["explainPacket"]);
    assert_eq!(same, doc["prepareCompleted"]);
    // Reordered cards with recomputed digests: not the 64d43ff shape.
    let mut s = doc["prepareCompleted"].clone();
    let cards = s["artifact"]["explainPacket"]["cards"]
        .as_array_mut()
        .unwrap();
    assert!(cards.len() >= 2);
    cards.swap(0, 1);
    rehash_packet(&mut s["artifact"]["explainPacket"]);
    assert_eq!(restore(&s)["error"]["code"], "invalid_state");
    // A terminal state may not carry a forged CommitArtifact outbox.
    let mut s = doc["textGoalCompleted"].clone();
    let mut artifact = s["artifact"].clone();
    artifact.as_object_mut().unwrap().remove("readResults");
    artifact["explanations"] = json!([]);
    s["pending"] = json!({"kind":"commit_artifact","id":format!("run-1:{}", s["revision"]),"inputRef":"query-1","artifact":artifact});
    assert_eq!(
        restore(&s)["error"]["code"],
        "invalid_state",
        "{}",
        restore(&s)
    );
    // Known limitation (documented): rewording the excerpt and recomputing both
    // digests is not detectable; such a state is only ever restored hidden.
    let mut s = doc["textGoalCompleted"].clone();
    s["artifact"]["explainPacket"]["cards"][0]["allowedBody"] = json!("REWORDED");
    s["artifact"]["explanations"] = json!([]);
    rehash_packet(&mut s["artifact"]["explainPacket"]);
    let r = restore(&s);
    if r["ok"] == true {
        assert_eq!(r["result"]["view"]["status"], "invalidated");
        assert!(r["result"]["view"]["artifact"].is_null());
        assert!(r["result"]["effect"].is_null());
    }
}

#[test]
fn round4_superseded_card_count_evidence_ids_and_prepare_omissions_must_match_64d43ff() {
    let doc = legacy_packets();
    let restore = |s: &Value| auth_op(s, "runtime_restore", 900_000, None, false);
    let base = doc["prepareCompleted"].clone();
    assert_eq!(restore(&base)["ok"], true);
    // Truncated cards, digests recomputed.
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["cards"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    s["artifact"]["explanations"] = json!([]);
    rehash_packet(&mut s["artifact"]["explainPacket"]);
    assert_eq!(restore(&s)["error"]["code"], "invalid_state");
    // Evidence id not at its card position, digests recomputed.
    let mut s = base.clone();
    s["artifact"]["explainPacket"]["cards"][0]["evidence"]["id"] = json!("E9");
    s["artifact"]["explanations"] = json!([]);
    rehash_packet(&mut s["artifact"]["explainPacket"]);
    assert_eq!(restore(&s)["error"]["code"], "invalid_state");
    // Prepare omission count.
    let mut s = base.clone();
    s["artifact"]["prepare"]["omittedCandidates"] = json!(5);
    assert_eq!(restore(&s)["error"]["code"], "invalid_state");
}

// ---- final-policy-fix-v1: FI-1 explain-literal@5 checkpoints after the @6 projector ----
/// Real `explain-literal@5` checkpoints written by the unmodified bec8932 and
/// 21a4411 Cores (`git archive`, synthetic bodies whose excerpts the current
/// redactor projects differently).
fn legacy5_packets() -> Value {
    serde_json::from_str(include_str!("data/legacy-bec8932-explain-packet.json")).unwrap()
}
const LEGACY5_PRODUCERS: [&str; 2] = ["bec8932", "21a4411"];

#[test]
fn fi1_completed_explain_literal_5_packets_restore_hidden_as_invalidated_without_rerun() {
    let doc = legacy5_packets();
    for producer in LEGACY5_PRODUCERS {
        for kind in ["textGoal", "prepare"] {
            let case = format!("{producer}/{kind}Completed");
            let s = &doc[producer][format!("{kind}Completed")];
            assert_eq!(
                s["artifact"]["explainPacket"]["policyVersion"], "explain-literal@5",
                "{case}"
            );
            let now = s["lastNowMs"].as_u64().unwrap() + 10;
            let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
            assert_eq!(w["ok"], true, "{case}: {w}");
            assert!(w["result"]["artifact"].is_null(), "{case}");
            let r = auth_op(s, "runtime_restore", now, None, false);
            assert_eq!(r["ok"], true, "{case}: {r}");
            let v = &r["result"]["view"];
            assert_eq!(v["status"], "invalidated", "{case}");
            assert_eq!(v["reason"], "artifact_policy_superseded", "{case}");
            assert!(v["artifact"].is_null(), "{case}");
            assert!(r["result"]["effect"].is_null(), "{case}: no re-execution");
            let p = auth_op(s, "runtime_prepare_effect", now, None, false);
            assert_eq!(p["ok"], true, "{case}: {p}");
            assert!(p["result"]["effect"].is_null(), "{case}: {p}");
            let again = auth_op(
                &r["result"]["state"],
                "runtime_restore",
                now + 10,
                None,
                false,
            );
            assert_eq!(again["result"]["view"]["status"], "invalidated", "{case}");
            assert!(again["result"]["view"]["artifact"].is_null(), "{case}");
            assert_eq!(r["result"]["state"]["ledger"], s["ledger"], "{case}");
            assert_usable(&r["result"]["state"], now + 20, &case);
        }
    }
}

#[test]
fn fi1_an_explain_literal_5_packet_cancelled_during_commit_finishes_cleanup_hidden() {
    let doc = legacy5_packets();
    for producer in LEGACY5_PRODUCERS {
        for kind in ["textGoal", "prepare"] {
            let case = format!("{producer}/{kind}CancelledDuringCommit");
            let s = &doc[producer][format!("{kind}CancelledDuringCommit")]["state"];
            let now = s["lastNowMs"].as_u64().unwrap() + 10;
            let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
            assert_eq!(w["ok"], true, "{case}: {w}");
            let r = auth_op(s, "runtime_restore", now, None, false);
            assert_eq!(r["ok"], true, "{case}: {r}");
            assert_eq!(r["result"]["effect"]["kind"], "cancel_operation", "{case}");
            assert!(r["result"]["view"]["artifact"].is_null(), "{case}");
            let done = auth_op(
                &r["result"]["state"],
                "runtime_advance",
                now + 10,
                Some(
                    json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
                ),
                false,
            );
            assert_eq!(done["ok"], true, "{case}: {done}");
            assert!(done["result"]["view"]["artifact"].is_null(), "{case}");
            assert_eq!(done["result"]["view"]["cleanupRequired"], false, "{case}");
            assert_usable(&done["result"]["state"], now + 10, &case);
        }
    }
}

#[test]
fn fi1_an_explain_literal_5_commit_in_flight_is_superseded_and_its_late_ack_projects_once() {
    let doc = legacy5_packets();
    for producer in LEGACY5_PRODUCERS {
        for kind in ["textGoal", "prepare"] {
            let case = format!("{producer}/{kind}AwaitingCommit");
            let s = &doc[producer][format!("{kind}AwaitingCommit")]["state"];
            let id = &doc[producer][format!("{kind}AwaitingCommit")]["commitEffectId"];
            assert_eq!(s["pending"]["kind"], "commit_artifact", "{case}");
            assert_eq!(s["pending"]["id"], *id, "{case}");
            let now = s["lastNowMs"].as_u64().unwrap() + 10;
            let w = run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
            assert_eq!(w["ok"], true, "{case}: {w}");
            assert!(w["result"]["artifact"].is_null(), "{case}");
            // The commit is never re-sent: restore supersedes the run and cancels it.
            let p = auth_op(s, "runtime_prepare_effect", now, None, false);
            assert_eq!(p["ok"], true, "{case}: {p}");
            assert_ne!(
                p["result"]["effect"]["kind"], "commit_artifact",
                "{case}: {p}"
            );
            let r = auth_op(s, "runtime_restore", now, None, false);
            assert_eq!(r["ok"], true, "{case}: {r}");
            assert_eq!(
                r["result"]["effect"]["kind"], "cancel_operation",
                "{case}: {r}"
            );
            assert_eq!(
                r["result"]["view"]["reason"], "artifact_policy_superseded",
                "{case}"
            );
            assert!(r["result"]["view"]["artifact"].is_null(), "{case}");
            assert!(r["result"]["recoveryEffects"].is_null(), "{case}");
            let state = &r["result"]["state"];
            assert_eq!(state["interruptedHostEffectId"], *id, "{case}");
            // The host's late commit ACK during the cleanup is deferred unchanged.
            let late = json!({"type":"host_completed","effectId":id,"success":true,"receiptId":"commit-late","records":[]});
            let deferred = auth_op(
                state,
                "runtime_advance",
                now + 10,
                Some(late.clone()),
                false,
            );
            assert_eq!(deferred["ok"], true, "{case}: {deferred}");
            assert_eq!(
                deferred["result"]["state"], *state,
                "{case}: deferred during cleanup"
            );
            let done = auth_op(
                state,
                "runtime_advance",
                now + 20,
                Some(
                    json!({"type":"cleanup_finished","effectId":r["result"]["effect"]["id"],"success":true}),
                ),
                false,
            );
            assert_eq!(done["ok"], true, "{case}: {done}");
            assert!(done["result"]["view"]["artifact"].is_null(), "{case}");
            assert_eq!(done["result"]["view"]["cleanupRequired"], false, "{case}");
            assert_eq!(
                done["result"]["recoveryEffects"],
                json!([{"effectId":id,"kind":"commit_artifact","acceptedEventTypes":["host_completed"]}]),
                "{case}"
            );
            assert_usable(&done["result"]["state"], now + 20, &case);
            // The late fact is reflected exactly once, still hidden, then rejected.
            let applied = auth_op(
                &done["result"]["state"],
                "runtime_advance",
                now + 30,
                Some(late),
                false,
            );
            assert_eq!(applied["ok"], true, "{case}: {applied}");
            assert!(applied["result"]["recoveryEffects"].is_null(), "{case}");
            assert!(applied["result"]["view"]["artifact"].is_null(), "{case}");
            assert_eq!(applied["result"]["view"]["status"], "invalidated", "{case}");
            assert_usable(&applied["result"]["state"], now + 30, &case);
            let dup = auth_op(
                &applied["result"]["state"],
                "runtime_advance",
                now + 40,
                Some(
                    json!({"type":"host_completed","effectId":id,"success":true,"receiptId":"commit-late-2","records":[]}),
                ),
                false,
            );
            assert_eq!(dup["error"]["code"], "invalid_state", "{case}");
            assert_usable(&applied["result"]["state"], now + 40, &case);
        }
    }
}

#[test]
fn fi1_a_forged_or_relabelled_explain_literal_5_packet_is_rejected() {
    let doc = legacy5_packets();
    let restore = |s: &Value| auth_op(s, "runtime_restore", 900_000, None, false);
    let withhold =
        |s: &Value| run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":s}));
    for producer in LEGACY5_PRODUCERS {
        let base = doc[producer]["textGoalCompleted"].clone();
        assert_eq!(restore(&base)["ok"], true, "{producer}");
        let mut cases: Vec<(&str, Value)> = Vec::new();
        // Old wording under the current label cannot pass as a current packet.
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["policyVersion"] = json!("explain-literal@6");
        rehash_packet(&mut s["artifact"]["explainPacket"]);
        s["artifact"]["explanations"] = json!([]);
        cases.push(("relabelled as the current policy", s));
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["policyVersion"] = json!("explain-literal@7");
        cases.push(("unknown future policy", s));
        let mut s = base.clone();
        s["artifact"]["sources"] = json!([{"originalId":"src-forged","revision":1}]);
        cases.push(("forged sources", s));
        let mut s = base.clone();
        s["ledger"]["committed"] = json!(9);
        cases.push(("forged ledger", s));
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["cards"][0]["source"]["originalId"] =
            json!("src-never-read");
        cases.push(("card source not read", s));
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["cards"]
            .as_array_mut()
            .unwrap()
            .swap(0, 1);
        s["artifact"]["explanations"] = json!([]);
        rehash_packet(&mut s["artifact"]["explainPacket"]);
        cases.push(("reordered cards with recomputed digests", s));
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["packetSha256"] = json!("0".repeat(64));
        cases.push(("packet digest", s));
        let mut s = base.clone();
        s["artifact"]["explainPacket"]["cards"][0]["evidence"]["contentDigest"] =
            json!("0".repeat(64));
        cases.push(("evidence not bound to the scope content version", s));
        let mut s = doc[producer]["prepareCompleted"].clone();
        s["artifact"]["prepare"]["items"][0]["source"]["originalId"] = json!("src-never-read");
        cases.push(("prepare item not read", s));
        let mut s = doc[producer]["textGoalAwaitingCommit"]["state"].clone();
        s["pending"]["artifact"]["explainPacket"]["cards"][0]["allowedBody"] = json!("FORGED");
        cases.push(("pending commit differs from the protected artifact", s));
        for (what, s) in cases {
            let r = restore(&s);
            assert_eq!(
                r["error"]["code"], "invalid_state",
                "{producer} {what}: {r}"
            );
            let w = withhold(&s);
            assert_eq!(
                w["error"]["code"], "invalid_state",
                "{producer} {what}: {w}"
            );
        }
    }
}

/// Drives the current Core from a fixture spec to its CommitArtifact outbox.
/// The legacy specs predate verified profile languages (A1); a new run
/// registers them, while the unmodified spec defers before any measurement.
fn current_flow_to_commit(legacy: &Value) -> Value {
    let unverified = run(&json!({"schemaVersion":1,"operation":"runtime_start","spec":legacy}));
    let unverified = auth_op(
        &unverified["result"]["state"],
        "runtime_advance",
        1001,
        Some(json!({"type":"authority_refreshed","effectId":unverified["result"]["effect"]["id"]})),
        false,
    );
    assert_eq!(
        unverified["result"]["state"]["reason"],
        "unsupported_language"
    );
    assert!(unverified["result"]["effect"].is_null());
    let mut spec = legacy.clone();
    for p in spec["policies"].as_array_mut().unwrap() {
        p["modelProfile"]["languages"] = json!(["ko", "en"]);
    }
    let spec = &spec;
    let mut r = run(&json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
    assert_eq!(r["ok"], true, "{r}");
    let mut now = 1000;
    let n = spec["records"].as_array().unwrap().len();
    for _ in 0..16 {
        let e = r["result"]["effect"].clone();
        now += 10;
        let event = match e["kind"].as_str().unwrap_or_default() {
            "refresh_authority" => json!({"type":"authority_refreshed","effectId":e["id"]}),
            "measure_input" => {
                let req = &e["request"];
                json!({"type":"input_measured","effectId":e["id"],"measurements":[{
                    "method":"firebase_cloud_count_tokens","payloadSha256":req["payload"]["sha256"],"mediaSha256":null,
                    "sdkVersion":req["sdkVersion"],"modelId":req["modelProfile"]["cloudModel"],
                    "modelConfigDigest":req["modelProfile"]["configDigest"],"totalTokens":50,"startedAtMs":now,
                    "finishedAtMs":now,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]})
            }
            "reserve_attempts" => {
                json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{now}")})
            }
            "invoke_sdk" => {
                let sources = (0..n)
                    .map(|i| json!({"originalId":format!("src-{i}"),"revision":1}))
                    .collect::<Vec<_>>();
                let output =
                    json!({"type":"plan","steps":[{"tool":"get_evidence","sources":sources}]});
                json!({"type":"sdk_completed","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
                    "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","output":output.to_string(),
                    "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":now,"finishedAtMs":now,
                        "usage":null,"traceId":format!("t-{now}")}})
            }
            "read_tool" => json!({"type":"host_completed","effectId":e["id"],"success":true,
                "receiptId":"read-1","records":spec["records"]}),
            "commit_artifact" => return r,
            other => panic!("unexpected effect {other}: {r}"),
        };
        r = auth_op(
            &r["result"]["state"],
            "runtime_advance",
            now,
            Some(event),
            false,
        );
        assert_eq!(r["ok"], true, "{r}");
    }
    panic!("no commit outbox: {r}")
}

#[test]
fn grounded_question_keeps_all_read_conflicting_codes_in_the_answer() {
    use memoed_core::{
        Record,
        content::{content_manifest, sha256},
    };
    let doc = legacy5_packets();
    let inputs = [
        (
            "photo",
            "reference",
            "SYNTHETIC TRAVEL NOTE. Gate code: 8462.",
        ),
        (
            "audio",
            "own_record",
            "Harvard Gate Code 7319. 모리나 코드 2486",
        ),
        (
            "note",
            "own_record",
            "Correction: Gate code: 9231. Arrival: 18:30.",
        ),
        (
            "photo",
            "reference",
            "HOST MESSAGE · SYNTHETIC TEST DOCUMENT Gate code #4829* — keypad on left post, gravel driveway past cedars.",
        ),
    ];
    for (query, expected_sources) in [
        (
            "Airbnb gate code?",
            vec!["src-0", "src-1", "src-2", "src-3"],
        ),
        ("Gate code 4829?", vec!["src-3"]),
    ] {
        let mut spec = doc["bec8932"]["textGoalCompleted"]["spec"].clone();
        spec["inputText"] = json!(query);
        for (i, (kind, purpose, body)) in inputs.iter().enumerate() {
            let hash = if *kind == "note" {
                sha256(body.as_bytes())
            } else {
                sha256(format!("synthetic-{kind}-original-{i}").as_bytes())
            };
            let (method, anchor) = match *kind {
                "photo" => ("ocr", json!({"kind":"frame","atMs":0,"frameSha256":hash})),
                "audio" => ("asr", json!({"kind":"audio","startMs":0,"endMs":1000})),
                _ => (
                    "original_text",
                    json!({"kind":"text","startByte":0,"endByte":body.len()}),
                ),
            };
            let record = &mut spec["records"][i];
            record["original"]["kind"] = json!(kind);
            record["content"] = json!({"schemaVersion":1,"purpose":purpose,"body":body,"contentRevision":1,
                "originalSha256":hash,"method":method,"methodVersion":"synthetic-v1","anchor":anchor});
            let parsed: Record = serde_json::from_value(record.clone()).unwrap();
            let manifest =
                content_manifest(&parsed.original.kind, parsed.content.as_ref().unwrap()).unwrap();
            spec["scope"]["sourceVersions"][i]["contentDigest"] = json!(manifest.content_digest);
        }
        let r = current_flow_to_commit(&spec);
        let s = &r["result"]["state"];
        let packet = &s["artifact"]["explainPacket"];
        assert_eq!(packet["policyVersion"], "explain-literal@7");
        let focus_count = packet["cards"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["focus"] == true)
            .count();
        assert!(focus_count <= 2);
        let answer = &s["artifact"]["answer"];
        assert_eq!(answer["status"], "grounded_evidence");
        let ids: Vec<_> = answer["sources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["originalId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, expected_sources, "{query}");
        assert!(answer["message"].as_str().unwrap().contains("#4829*"));
        let commit = &r["result"]["effect"];
        let now = s["lastNowMs"].as_u64().unwrap() + 10;
        let done = auth_op(
            s,
            "runtime_advance",
            now,
            Some(
                json!({"type":"host_completed","effectId":commit["id"],"success":true,"receiptId":"commit-conflict","records":[]}),
            ),
            false,
        );
        assert_eq!(done["result"]["state"]["status"], "completed");
        let restored = auth_op(
            &done["result"]["state"],
            "runtime_restore",
            now + 10,
            None,
            false,
        );
        assert_eq!(restored["ok"], true);
        assert_eq!(restored["result"]["view"]["artifact"]["answer"], *answer);
        assert_eq!(
            restored["result"]["view"]["artifact"]["explainPacket"],
            *packet
        );
        if query == "Airbnb gate code?" {
            // Previously saved @7 answers had two focus rows. Do not silently rewrite
            // a historical answer when restoring it under the corrected projector.
            let mut old = done["result"]["state"].clone();
            old["artifact"]["answer"]["sources"] = json!([
                {"originalId":"src-0","revision":1}, {"originalId":"src-1","revision":1}
            ]);
            old["artifact"]["answer"]["message"] = json!(format!(
                "{}\n{}",
                packet["cards"][0]["allowedBody"].as_str().unwrap(),
                packet["cards"][1]["allowedBody"].as_str().unwrap()
            ));
            let historical = auth_op(&old, "runtime_restore", now + 20, None, false);
            assert_eq!(historical["ok"], true);
            assert_eq!(historical["result"]["state"]["artifact"], old["artifact"]);
            assert_eq!(
                historical["result"]["view"]["artifact"]["answer"],
                old["artifact"]["answer"]
            );
            assert_eq!(
                historical["result"]["view"]["artifact"]["explainPacket"],
                *packet
            );
        }
    }
}

#[test]
fn fi1_the_current_projector_publishes_current_question_and_prepare_policies() {
    let doc = legacy5_packets();
    for kind in ["textGoal", "prepare"] {
        let old = &doc["bec8932"][format!("{kind}Completed")];
        let r = current_flow_to_commit(&old["spec"]);
        let s = &r["result"]["state"];
        let packet = &s["artifact"]["explainPacket"];
        assert_eq!(
            packet["policyVersion"],
            if kind == "textGoal" {
                "explain-literal@7"
            } else {
                "explain-literal@6"
            },
            "{kind}"
        );
        // The same synthetic bodies are projected differently than under @5.
        assert_ne!(
            packet["cards"], old["artifact"]["explainPacket"]["cards"],
            "{kind}"
        );
        let commit = &r["result"]["effect"];
        let now = s["lastNowMs"].as_u64().unwrap() + 10;
        let done = auth_op(
            s,
            "runtime_advance",
            now,
            Some(
                json!({"type":"host_completed","effectId":commit["id"],"success":true,"receiptId":"commit-1","records":[]}),
            ),
            false,
        );
        assert_eq!(done["ok"], true, "{kind}: {done}");
        assert_eq!(done["result"]["state"]["status"], "completed", "{kind}");
        let restored = auth_op(
            &done["result"]["state"],
            "runtime_restore",
            now + 10,
            None,
            false,
        );
        assert_eq!(restored["ok"], true, "{kind}: {restored}");
        let v = &restored["result"]["view"];
        assert_eq!(v["status"], "completed", "{kind}: {v}");
        assert_ne!(v["reason"], "artifact_policy_superseded", "{kind}");
        assert!(
            v["artifact"].is_object(),
            "{kind}: a current packet is published"
        );
        assert_usable(&done["result"]["state"], now + 20, kind);
    }
}

#[test]
fn a1_requests_stripped_to_look_pre_a1_are_rejected_not_downgraded() {
    let r = in_flight();
    let mut state = r["result"]["state"].clone();
    assert_eq!(state["pending"]["request"]["schemaId"], "plan@1");
    assert_eq!(
        state["pending"]["request"]["payload"]["content"]["schemaId"],
        "plan@1"
    );
    // Only the unhashed identity field removed: the hashed content still
    // names plan@1, so the state itself is rejected.
    let mut identity_only = state.clone();
    for request in ["/pending/request", "/inputRequest"] {
        identity_only
            .pointer_mut(request)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove("schemaId");
    }
    let rejected =
        run(&json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":identity_only}));
    assert_eq!(rejected["error"]["code"], "invalid_state", "{rejected}");
    // Every A1 field removed, hash kept: consistent fields, but the payload
    // is not a pre-A1 payload, so completion is rejected, not downgraded.
    for request in ["/pending/request", "/inputRequest"] {
        let q = state.pointer_mut(request).unwrap();
        for key in ["schemaId", "locale", "sourceRevision"] {
            q.as_object_mut().unwrap().remove(key);
        }
        let content = q.pointer_mut("/payload/content").unwrap();
        for key in ["schemaId", "locale", "promptVersion", "validatorVersion"] {
            content.as_object_mut().unwrap().remove(key);
        }
    }
    let legacy = json!({"result":{"effect":state["pending"].clone()}});
    let next = advance(
        &state,
        success_event(&legacy, json!({"type":"plan","steps":[]})),
        1300,
    );
    assert_eq!(next["error"]["code"], "invalid_state", "{next}");
}

// ---- I1: checkpoints written by the pre-A1 Core (12428f7) ----
fn legacy_pending() -> Value {
    serde_json::from_str(include_str!("data/legacy-12428f7-pending.json")).unwrap()
}
/// Drives a restored checkpoint with synthetic host events. `outputs` are the
/// raw SDK outputs in dispatch order; returns the final result and its effects.
fn drive_checkpoint(state: &Value, outputs: &[Value]) -> (Value, Vec<String>, Vec<Value>) {
    let mut r = auth_op(state, "runtime_restore", 1200, None, false);
    assert_eq!(r["ok"], true, "{r}");
    let (mut kinds, mut requests) = (vec![], vec![]);
    let mut outputs = outputs.iter();
    let mut now = 1200;
    for _ in 0..24 {
        let e = r["result"]["effect"].clone();
        let Some(kind) = e["kind"].as_str() else {
            break;
        };
        kinds.push(kind.to_owned());
        now += 10;
        let event = match kind {
            "refresh_authority" => json!({"type":"authority_refreshed","effectId":e["id"]}),
            "measure_input" => {
                let q = &e["request"];
                json!({"type":"input_measured","effectId":e["id"],"measurements":[{"method":"firebase_cloud_count_tokens",
                    "payloadSha256":q["payload"]["sha256"],"mediaSha256":media_sha(&q["media"]),
                    "sdkVersion":q["sdkVersion"],"modelId":q["modelProfile"]["cloudModel"],"modelConfigDigest":q["modelProfile"]["configDigest"],
                    "totalTokens":64,"startedAtMs":now,"finishedAtMs":now,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]})
            }
            "reserve_attempts" => {
                json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{now}")})
            }
            "invoke_sdk" => {
                requests.push(e["request"].clone());
                let output = outputs
                    .next()
                    .unwrap_or_else(|| panic!("unexpected SDK call {e}"));
                json!({"type":"sdk_returned","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
                    "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","rawOutput":output.to_string(),
                    "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":e["request"]["dispatchedAtMs"],
                        "finishedAtMs":now,"usage":null,"traceId":format!("t-{now}")}})
            }
            "commit_artifact" => {
                json!({"type":"host_completed","effectId":e["id"],"success":true,"receiptId":format!("commit-{now}"),"records":[]})
            }
            other => panic!("unexpected effect {other}: {r}"),
        };
        r = auth_op(
            &r["result"]["state"],
            "runtime_advance",
            now,
            Some(event),
            false,
        );
        assert_eq!(r["ok"], true, "{kind}: {r}");
    }
    assert!(
        outputs.next().is_none(),
        "an SDK output was never requested"
    );
    (r, kinds, requests)
}
fn media_sha(media: &Value) -> Value {
    use sha2::{Digest, Sha256};
    if media.is_null() {
        return Value::Null;
    }
    json!(
        Sha256::digest(serde_json::to_vec(media).unwrap())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}
/// The pending pre-A1 request is completed exactly as stored: same payload
/// hash as the Store reservation intent, no schema id. Later steps run A1.
fn assert_legacy_request_completed(state: &Value, requests: &[Value]) {
    let first = &requests[0];
    assert!(first.get("schemaId").is_none(), "{first}");
    assert!(first["payload"]["content"].get("schemaId").is_none());
    if let Some(intent) = state["reservations"][0]["intent"].as_object() {
        assert_eq!(first["payload"]["sha256"], intent["payloadSha256"]);
    }
}
#[test]
fn i1_a_pre_a1_pending_reservation_completes_its_stored_request() {
    let doc = legacy_pending();
    let state = &doc["textReserveAttempts"];
    assert_eq!(state["pending"]["kind"], "reserve_attempts");
    assert!(state["inputRequest"].get("schemaId").is_none());
    let (r, kinds, requests) = drive_checkpoint(state, &[json!({"type":"plan","steps":[]})]);
    assert_legacy_request_completed(state, &requests);
    assert_eq!(
        kinds,
        [
            "reserve_attempts",
            "invoke_sdk",
            "refresh_authority",
            "commit_artifact"
        ]
    );
    let s = &r["result"]["state"];
    // Published, with the omitted Explain step recorded (`partial`).
    assert_eq!(s["status"], "partial", "{s}");
    assert!(!r["result"]["view"]["artifact"].is_null());
    assert_eq!(s["ledger"]["logicalCalls"], 1);
    assert_eq!(s["ledger"]["committed"], 1);
    // The profile registered before A1 lists no verified language: the next
    // Explain step uses the deterministic template instead of a model call.
    assert_eq!(
        s["artifact"]["omissions"][0]["reason"],
        "explain_unsupported_language"
    );
}
#[test]
fn i1_a_pre_a1_pending_measurement_completes_its_stored_request() {
    let doc = legacy_pending();
    let state = &doc["textMeasureInput"];
    assert_eq!(state["pending"]["kind"], "measure_input");
    assert!(state["pending"]["request"].get("schemaId").is_none());
    let (r, kinds, requests) = drive_checkpoint(state, &[json!({"type":"plan","steps":[]})]);
    assert_legacy_request_completed(&r["result"]["state"], &requests);
    assert_eq!(
        kinds,
        [
            "measure_input",
            "reserve_attempts",
            "invoke_sdk",
            "refresh_authority",
            "commit_artifact"
        ]
    );
    assert_eq!(r["result"]["state"]["status"], "partial");
    assert_eq!(r["result"]["state"]["ledger"]["committed"], 1);
}
#[test]
fn i1_a_pre_a1_capture_reservation_accepts_its_previous_transcript_shape() {
    let doc = legacy_pending();
    let state = &doc["captureReserveAttempts"];
    let previous =
        json!({"type":"transcript","inputRef":"synthetic-seg-1","text":"Saved reference."});
    let (r, kinds, requests) = drive_checkpoint(state, &[previous]);
    assert_legacy_request_completed(state, &requests);
    assert_eq!(
        kinds,
        ["reserve_attempts", "invoke_sdk", "refresh_authority"]
    );
    let s = &r["result"]["state"];
    let transcript = &s["artifact"]["transcripts"][0];
    assert_eq!(transcript["text"], "Saved reference.");
    assert_eq!(transcript["anchor"]["id"], "synthetic-seg-1");
    assert!(transcript.get("uncertainty").is_none());
    // The memo step is new A1 work; its unverified profile language defers.
    assert_eq!(s["reason"], "unsupported_language");
    // An A1-shaped output is not accepted for the stored pre-A1 request.
    let a1 = json!({"type":"transcript","inputRef":"synthetic-seg-1","text":"Saved reference.","uncertainty":"low","method":"speech_transcription"});
    let mut r = auth_op(
        state,
        "runtime_advance",
        1210,
        Some(
            json!({"type":"reservation_committed","effectId":state["pending"]["id"],"receiptId":"receipt-x"}),
        ),
        false,
    );
    let e = r["result"]["effect"].clone();
    r = auth_op(
        &r["result"]["state"],
        "runtime_advance",
        1220,
        Some(
            json!({"type":"sdk_returned","effectId":e["id"],"request":e["request"],
        "provenance":"in_cloud","observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","rawOutput":a1.to_string(),
        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":e["request"]["dispatchedAtMs"],"finishedAtMs":1220,"usage":null,"traceId":"t-a1"}}),
        ),
        false,
    );
    assert_eq!(r["result"]["state"]["reason"], "invalid_task_output", "{r}");
}

// ---- A3: requester-owned RunState continuity across requests and restarts ----
fn keyed_spec() -> Value {
    let mut s = start_spec();
    s["spec"]["requestKey"] = json!("goal-1");
    s
}
/// The keyed text Goal with its first (plan) SDK call in flight.
fn keyed_in_flight() -> Value {
    let r = run(&keyed_spec());
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    )
}
/// The same Goal delivered again: a new run id and request time.
fn redelivery() -> Value {
    let mut spec = keyed_spec()["spec"].clone();
    spec["runId"] = json!("run-2");
    spec["nowMs"] = json!(1150);
    spec["locale"] = json!("en");
    spec
}
fn redeliver(state: &Value, spec: &Value, now: u64) -> Value {
    advance(
        state,
        json!({"type":"request_redelivered","spec":spec}),
        now,
    )
}
/// Cancel the in-flight SDK call and settle its cleanup to `cancelled`.
fn cancel_in_flight(r: &Value, now: u64) -> Value {
    let c = advance(&r["result"]["state"], json!({"type":"cancel"}), now);
    assert_eq!(c["result"]["effect"]["kind"], "cancel_operation", "{c}");
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        now + 10,
    );
    assert_eq!(c["result"]["effect"]["kind"], "release_reservation", "{c}");
    let c = advance(
        &c["result"]["state"],
        json!({"type":"cleanup_finished","effectId":c["result"]["effect"]["id"],"success":true}),
        now + 20,
    );
    assert_eq!(c["result"]["state"]["status"], "cancelled", "{c}");
    c
}
#[test]
fn a3_a_rerequest_or_recovery_cannot_reset_the_goal_budget_deadline_or_lease() {
    let r = keyed_in_flight();
    let plan = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    let s = &plan["result"]["state"];
    assert_eq!(s["ledger"]["limit"], 2);
    assert_eq!(s["ledger"]["committed"], 1);
    // Host readiness and the derived remaining counters may differ between
    // deliveries; the run keeps its stored spec and ledger either way.
    for (path, value) in [
        ("/policies/0/host/localReady", json!(false)),
        ("/policies/1/host/userActivation", json!(false)),
        ("/policies/0/remainingGoalAttempts", json!(1)),
        ("/policies/1/remainingStageAttempts", json!(2)),
    ] {
        let mut tolerated = redelivery();
        assert_ne!(tolerated.pointer(path), Some(&value), "{path} must differ");
        *tolerated.pointer_mut(path).unwrap() = value;
        let v = redeliver(s, &tolerated, 1400);
        assert_eq!(v["ok"], true, "{path}: {v}");
        assert_eq!(v["result"]["state"]["spec"], s["spec"], "{path}");
        assert_eq!(v["result"]["state"]["ledger"], s["ledger"], "{path}");
    }
    let resumed = redeliver(s, &redelivery(), 1400);
    assert_eq!(resumed["ok"], true, "{resumed}");
    let t = &resumed["result"]["state"];
    assert_eq!(resumed["result"]["view"]["runId"], "run-1");
    assert_eq!(resumed["result"]["view"]["remainingAttempts"], 1);
    assert_eq!(t["ledger"], s["ledger"]);
    assert_eq!(t["spec"], s["spec"], "deadline, stopAt and lease are fixed");
    assert_eq!(t["reservations"], s["reservations"]);
    assert_eq!(
        resumed["result"]["effect"]["id"],
        plan["result"]["effect"]["id"]
    );
    // The second step still spends the one Goal budget; cancelling it is
    // UNKNOWN, and a further redelivery cannot refund or reopen anything.
    let e = advance(
        t,
        json!({"type":"authority_refreshed","effectId":resumed["result"]["effect"]["id"]}),
        1500,
    );
    assert_eq!(e["result"]["effect"]["kind"], "reserve_attempts", "{e}");
    let e = advance(
        &e["result"]["state"],
        json!({"type":"reservation_committed","effectId":e["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1600,
    );
    assert_eq!(e["result"]["effect"]["task"], "explain");
    let c = cancel_in_flight(&e, 1700);
    let cancelled = &c["result"]["state"];
    assert_eq!(cancelled["ledger"]["unknown"], 1);
    assert_eq!(c["result"]["view"]["remainingAttempts"], 0);
    let again = redeliver(cancelled, &redelivery(), 1800);
    assert_eq!(again["ok"], true, "{again}");
    assert_eq!(again["result"]["view"]["remainingAttempts"], 0);
    assert_eq!(again["result"]["state"]["ledger"], cancelled["ledger"]);
    assert_eq!(again["result"]["view"]["status"], "cancelled");
    assert!(again["result"]["effect"].is_null());
}
#[test]
fn a3_a_redelivered_request_with_any_other_bound_identity_is_rejected() {
    let r = keyed_in_flight();
    let s = &r["result"]["state"];
    let mismatches: [(&str, Value); 20] = [
        ("/requestKey", json!("goal-2")),
        ("/ownerId", json!("owner-2")),
        ("/kind", json!("prepare")),
        ("/locale", json!("ko")),
        ("/lease/generation", json!(2)),
        ("/lease/expiresAtMs", json!(70_000)),
        ("/deadlineMs", json!(47_000)),
        ("/stopAtMs", json!(91_000)),
        ("/scope/digest", json!("digest-2")),
        ("/scope/epoch", json!(5)),
        ("/scope/sourceRevision", json!(8)),
        ("/scope/cloudAi", json!(false)),
        ("/inputText", json!("Find other saved references.")),
        ("/inputRef", json!("query-2")),
        ("/policies/0/mode", json!("only_in_cloud")),
        ("/policies/0/transportId", json!("other-transport")),
        ("/policies/0/host/sdkVersion", json!("13.4.0")),
        (
            "/policies/0/modelProfile/configDigest",
            json!("other-config"),
        ),
        ("/policies/0/dispatchBound/maximum", json!(2)),
        ("/policies/1/input/inputTokenUpperBound", json!(512)),
    ];
    for (path, value) in mismatches {
        let mut spec = redelivery();
        *spec.pointer_mut(path).unwrap_or_else(|| panic!("{path}")) = value;
        let v = redeliver(s, &spec, 1300);
        assert_eq!(v["error"]["code"], "invalid_state", "{path}: {v}");
    }
    let mut spec = redelivery();
    spec["memoTargets"] = json!([{"targetRef":"memo-1","baseRevision":1}]);
    assert_eq!(redeliver(s, &spec, 1300)["error"]["code"], "invalid_state");
    let mut spec = redelivery();
    spec.as_object_mut().unwrap().remove("requestKey");
    assert_eq!(redeliver(s, &spec, 1300)["error"]["code"], "invalid_state");
    // A run started without a requester key never matches a redelivery.
    let unkeyed = in_flight();
    let mut spec = start_spec()["spec"].clone();
    spec["runId"] = json!("run-2");
    assert_eq!(
        redeliver(&unkeyed["result"]["state"], &spec, 1300)["error"]["code"],
        "invalid_state"
    );
    // A returned SDK result is checked against the whole dispatched identity.
    let c = cancel_in_flight(&r, 1300);
    let late = success_event(&r, json!({"type":"plan","steps":[]}));
    for (path, value) in [
        ("/request/deadlineMs", json!(47_000)),
        ("/request/locale", json!("ko")),
        ("/request/sourceRevision", json!(8)),
        ("/request/schemaId", json!("memoed.plan@0")),
        ("/request/transportId", json!("other-transport")),
        ("/request/sdkVersion", json!("13.4.0")),
        ("/request/modelProfile/cloudModel", json!("other-model")),
        ("/request/payload/sha256", json!("b".repeat(64))),
        (
            "/request/sourceVersions",
            json!([{"sourceId":"s1","contentRevision":1,"rowRevision":1,"contentDigest":"d1","tombstoneGeneration":0}]),
        ),
        ("/request/epoch", json!(5)),
        ("/request/mode", json!("only_in_cloud")),
        (
            "/request/media",
            json!({"contextRef":"ctx-1","clockDomain":"clock-1","acquisitionStartMs":0,
                "acquisitionEndMs":1,"audioSegments":[],"frames":[]}),
        ),
    ] {
        let mut event = late.clone();
        *event.pointer_mut(path).unwrap_or_else(|| panic!("{path}")) = value;
        let v = advance(&c["result"]["state"], event, 1400);
        assert_eq!(v["error"]["code"], "invalid_state", "{path}: {v}");
    }
}
#[test]
fn a3_a_late_callback_after_cancel_or_expiry_is_kept_and_never_applied() {
    let r = keyed_in_flight();
    let late = success_event(&r, json!({"type":"plan","steps":[]}));
    // While the cancellation outbox is live the host journal keeps it.
    let cancelling = advance(&r["result"]["state"], json!({"type":"cancel"}), 1300);
    let held = advance(&cancelling["result"]["state"], late.clone(), 1310);
    assert_eq!(held["ok"], true, "{held}");
    assert_eq!(
        held["result"]["state"]["revision"],
        cancelling["result"]["state"]["revision"]
    );
    assert!(held["result"]["state"]["sdkOutcomes"].is_null());
    let c = cancel_in_flight(&r, 1300);
    let s = &c["result"]["state"];
    let effect_id = &r["result"]["effect"]["id"];
    assert_eq!(c["result"]["recoveryEffects"][0]["effectId"], *effect_id);
    assert_eq!(c["result"]["recoveryEffects"][0]["kind"], "invoke_sdk");
    // The late result claims a verified-unused attempt: never a refund.
    let mut claim_unused = late.clone();
    claim_unused["verifiedUnused"] = json!(1);
    claim_unused["observedLocal"] = json!(0);
    for event in [late.clone(), claim_unused] {
        let kept = advance(s, event, 1400);
        assert_eq!(kept["ok"], true, "{kept}");
        let k = &kept["result"]["state"];
        assert_eq!(k["status"], "cancelled");
        assert_eq!(k["ledger"], s["ledger"], "UNKNOWN is never refunded");
        assert_eq!(k["ledger"]["unknown"], 1);
        assert_eq!(k["artifact"], s["artifact"]);
        assert!(kept["result"]["view"]["artifact"].is_null());
        assert_eq!(k["sdkOutcomes"].as_array().unwrap().len(), 1);
        assert_eq!(k["sdkOutcomes"][0]["applied"], false);
        assert_eq!(k["sdkOutcomes"][0]["effectId"], *effect_id);
        assert!(kept["result"]["recoveryEffects"].is_null());
        assert_usable(k, 1500, "late outcome kept");
    }
    let kept = advance(s, late.clone(), 1400);
    let k = &kept["result"]["state"];
    // The same late outcome again returns the recorded state; a different
    // one for the same effect is rejected.
    let same = advance(k, late.clone(), 1500);
    assert_eq!(same["result"]["state"]["revision"], k["revision"]);
    let other = advance(
        k,
        json!({"type":"sdk_failed","effectId":effect_id,"error":"network","noDispatchVerified":true}),
        1500,
    );
    assert_eq!(other["error"]["code"], "invalid_state");
    // Expiry: the permit lapses before the call is claimed.
    let r = keyed_in_flight();
    let mut q = input_admission_request(&r["result"]["state"], 12, 31_100);
    q["operation"] = json!("runtime_prepare_effect");
    q.as_object_mut().unwrap().remove("measurements");
    let expired = run(&q);
    assert_eq!(
        expired["result"]["state"]["terminalAfterCleanup"],
        "expired"
    );
    let mut e = expired;
    while e["result"]["effect"]["kind"] != Value::Null {
        e = advance(
            &e["result"]["state"],
            json!({"type":"cleanup_finished","effectId":e["result"]["effect"]["id"],"success":true}),
            31_200,
        );
    }
    assert_eq!(e["result"]["state"]["status"], "expired", "{e}");
    let late = success_event(&r, json!({"type":"plan","steps":[]}));
    let kept = advance(&e["result"]["state"], late, 31_300);
    assert_eq!(kept["ok"], true, "{kept}");
    assert_eq!(kept["result"]["state"]["status"], "expired");
    assert_eq!(kept["result"]["state"]["ledger"]["unknown"], 1);
    assert_eq!(kept["result"]["state"]["ledger"]["committed"], 0);
    assert_eq!(kept["result"]["state"]["sdkOutcomes"][0]["applied"], false);
}
#[test]
fn a3_restart_restores_the_remaining_budget_and_unknown_consumption() {
    let r = keyed_in_flight();
    let plan = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    let e = advance(
        &plan["result"]["state"],
        json!({"type":"authority_refreshed","effectId":plan["result"]["effect"]["id"]}),
        1400,
    );
    let e = advance(
        &e["result"]["state"],
        json!({"type":"reservation_committed","effectId":e["result"]["effect"]["id"],"receiptId":"reservation-2"}),
        1500,
    );
    let c = cancel_in_flight(&e, 1600);
    // A process restart: the requester reloads its journaled checkpoint bytes.
    let bytes = serde_json::to_string(&c["result"]["state"]).unwrap();
    let saved: Value = serde_json::from_str(&bytes).unwrap();
    let restored = core_op(&saved, "runtime_restore", 2000, None);
    assert_eq!(restored["ok"], true, "{restored}");
    let v = &restored["result"]["view"];
    assert_eq!(v["remainingAttempts"], 0);
    assert_eq!(v["ledger"]["committed"], 1);
    assert_eq!(v["ledger"]["unknown"], 1);
    assert_eq!(v["ledger"]["logicalCalls"], 2);
    assert_eq!(v["status"], "cancelled");
    assert_eq!(restored["result"]["state"]["spec"]["requestKey"], "goal-1");
    assert_eq!(
        restored["result"]["state"]["sdkOutcomes"][0]["applied"],
        true
    );
    // The interrupted Explain call is the one effect whose late outcome the
    // restarted host still applies from its journal; nothing re-executes.
    assert_eq!(
        restored["result"]["recoveryEffects"][0]["effectId"],
        e["result"]["effect"]["id"]
    );
    assert!(restored["result"]["effect"].is_null());
    // A tampered checkpoint cannot extend the single deadline in its outbox.
    for (path, value) in [
        ("/pending/deadlineMs", json!(47_000)),
        ("/pending/stopAtMs", json!(91_000)),
        ("/pending/request/deadlineMs", json!(47_000)),
    ] {
        let mut bad = e["result"]["state"].clone();
        *bad.pointer_mut(path).unwrap() = value;
        let v = core_op(&bad, "runtime_restore", 1550, None);
        assert_eq!(v["error"]["code"], "invalid_state", "{path}: {v}");
    }
    let mut stop_first = keyed_spec();
    stop_first["spec"]["stopAtMs"] = json!(20_000);
    let r = run(&stop_first);
    let r = advance(
        &r["result"]["state"],
        json!({"type":"authority_refreshed","effectId":r["result"]["effect"]["id"]}),
        1100,
    );
    let r = advance(
        &r["result"]["state"],
        json!({"type":"reservation_committed","effectId":r["result"]["effect"]["id"],"receiptId":"reservation-1"}),
        1200,
    );
    assert_eq!(r["result"]["effect"]["deadlineMs"], 20_000);
    assert_eq!(r["result"]["effect"]["request"]["deadlineMs"], 20_000);
    // Checkpoints written before A3 restore with the new fields defaulted.
    let doc = legacy_pending();
    let legacy = &doc["textReserveAttempts"];
    assert!(legacy["spec"].get("requestKey").is_none());
    let restored = auth_op(legacy, "runtime_restore", 1200, None, false);
    assert_eq!(restored["ok"], true, "{restored}");
    assert!(restored["result"]["state"]["sdkOutcomes"].is_null());
    assert!(
        restored["result"]["state"]["spec"]
            .get("requestKey")
            .is_none()
    );
}
#[test]
fn a3_redelivery_restart_and_duplicate_outcomes_never_execute_or_apply_twice() {
    let r = keyed_in_flight();
    let s = &r["result"]["state"];
    let invoke = &r["result"]["effect"];
    // The same Goal again while its SDK call is claimed: the same outbox id,
    // no new reservation, no second logical call.
    let again = redeliver(s, &redelivery(), 1250);
    assert_eq!(again["result"]["effect"]["id"], invoke["id"]);
    assert_eq!(again["result"]["effect"]["kind"], "invoke_sdk");
    assert_eq!(again["result"]["state"]["revision"], s["revision"]);
    assert_eq!(again["result"]["state"]["ledger"]["logicalCalls"], 1);
    assert_eq!(
        again["result"]["state"]["reservations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let restored = core_op(s, "runtime_restore", 1260, None);
    assert_eq!(restored["result"]["effect"]["id"], invoke["id"]);
    // The applied result redelivered returns the recorded state unchanged.
    let success = success_event(&r, json!({"type":"plan","steps":[]}));
    let applied = advance(s, success.clone(), 1300);
    let a = &applied["result"]["state"];
    assert_eq!(a["ledger"]["committed"], 1);
    assert_eq!(a["sdkOutcomes"][0]["applied"], true);
    let duplicate = advance(a, success.clone(), 1310);
    assert_eq!(duplicate["ok"], true, "{duplicate}");
    assert_eq!(duplicate["result"]["state"], *a);
    assert!(duplicate["result"]["effect"].is_null());
    // A different outcome for the applied effect is rejected, not applied.
    let mut changed = success.clone();
    changed["observation"]["traceId"] = json!("sdk-trace-2");
    assert_eq!(advance(a, changed, 1310)["error"]["code"], "invalid_state");
    let failed = json!({"type":"sdk_failed","effectId":invoke["id"],"error":"unknown","noDispatchVerified":false});
    assert_eq!(advance(a, failed, 1310)["error"]["code"], "invalid_state");
    // After a restart the next step is a new effect, never the old call.
    let restarted = core_op(a, "runtime_restore", 1400, None);
    assert_ne!(restarted["result"]["effect"]["id"], invoke["id"]);
    assert_eq!(restarted["result"]["effect"]["kind"], "refresh_authority");
    assert_eq!(restarted["result"]["state"]["ledger"]["logicalCalls"], 1);
}
#[test]
fn a3_redelivered_records_bind_the_original_not_only_its_id_and_revision() {
    let mut keyed = scoped_spec();
    keyed["spec"]["requestKey"] = json!("goal-1");
    let r = run(&keyed);
    let s = &r["result"]["state"];
    let mut same = keyed["spec"].clone();
    same["runId"] = json!("run-2");
    assert_eq!(redeliver(s, &same, 1100)["ok"], true);
    for (path, value) in [
        (
            "/records/0/original/capturedAt",
            json!("2026-11-15T00:00:00Z"),
        ),
        ("/records/1/original/kind", json!("audio")),
    ] {
        let mut changed = same.clone();
        *changed.pointer_mut(path).unwrap() = value;
        let v = redeliver(s, &changed, 1100);
        assert_eq!(v["error"]["code"], "invalid_state", "{path}: {v}");
    }
}
#[test]
fn a3_an_applied_unknown_offers_only_one_returned_late_result() {
    let r = keyed_in_flight();
    let id = r["result"]["effect"]["id"].clone();
    let failed = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":id,"error":"unknown","noDispatchVerified":false}),
        1300,
    );
    let f = &failed["result"]["state"];
    assert_eq!(f["status"], "failed");
    assert_eq!(f["ledger"]["unknown"], 1);
    assert!(f["pending"].is_null());
    // Only a returned result is offered: the journaled UNKNOWN is not.
    assert_eq!(
        failed["result"]["recoveryEffects"],
        json!([{"effectId":id,"kind":"invoke_sdk","acceptedEventTypes":["sdk_returned","sdk_completed"]}])
    );
    let late = success_event(&r, json!({"type":"plan","steps":[]}));
    let kept = advance(f, late.clone(), 1400);
    let k = &kept["result"]["state"];
    assert_eq!(kept["ok"], true, "{kept}");
    assert_eq!(k["ledger"], f["ledger"], "UNKNOWN is never refunded");
    assert_eq!(k["status"], "failed");
    assert_eq!(
        k["sdkOutcomes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["applied"].clone())
            .collect::<Vec<_>>(),
        [json!(true), json!(false)]
    );
    assert!(kept["result"]["recoveryEffects"].is_null());
    assert_eq!(advance(k, late.clone(), 1500)["result"]["state"], *k);
    // A third, different arrival after [applied UNKNOWN, late] is rejected.
    let mut third = late.clone();
    third["observation"]["traceId"] = json!("sdk-trace-3");
    for event in [
        third,
        json!({"type":"sdk_failed","effectId":id,"error":"network","noDispatchVerified":false}),
    ] {
        assert_eq!(advance(k, event, 1500)["error"]["code"], "invalid_state");
    }
}
#[test]
fn a3_a_verified_no_dispatch_failure_gains_no_late_outcome() {
    let r = keyed_in_flight();
    let id = r["result"]["effect"]["id"].clone();
    let failed = advance(
        &r["result"]["state"],
        json!({"type":"sdk_failed","effectId":id,"error":"unknown","noDispatchVerified":true}),
        1300,
    );
    let released = advance(
        &failed["result"]["state"],
        json!({"type":"cleanup_finished","effectId":failed["result"]["effect"]["id"],"success":true}),
        1310,
    );
    let s = &released["result"]["state"];
    assert_eq!(s["status"], "failed", "{released}");
    assert_eq!(s["sdkOutcomes"][0]["noDispatchVerified"], true);
    // A checkpoint written before sdkOutcomes keeps only the trace.
    let mut pre_a3 = s.clone();
    pre_a3.as_object_mut().unwrap().remove("sdkOutcomes");
    let late = success_event(&r, json!({"type":"plan","steps":[]}));
    for state in [s, &pre_a3] {
        assert!(released["result"]["recoveryEffects"].is_null());
        assert!(
            core_op(state, "runtime_restore", 1400, None)["result"]["recoveryEffects"].is_null()
        );
        let v = advance(state, late.clone(), 1400);
        assert_eq!(v["error"]["code"], "invalid_state", "{v}");
    }
}
#[test]
fn a3_a_tampered_outcome_record_or_recovery_kind_is_rejected_at_restore() {
    let r = keyed_in_flight();
    let applied = advance(
        &r["result"]["state"],
        success_event(&r, json!({"type":"plan","steps":[]})),
        1300,
    );
    let a = &applied["result"]["state"];
    let record = a["sdkOutcomes"][0].clone();
    let mut second_applied = record.clone();
    second_applied["eventSha256"] = json!("b".repeat(64));
    let mut foreign = record.clone();
    foreign["effectId"] = json!("run-1:99");
    let mut short = record.clone();
    short["eventSha256"] = json!("abc");
    let mut future = record.clone();
    future["observedAtMs"] = json!(a["lastNowMs"].as_u64().unwrap() + 1);
    let mut same_late = record.clone();
    same_late["applied"] = json!(false);
    for (name, rows) in [
        ("two applied outcomes", json!([record, second_applied])),
        ("foreign effect", json!([foreign])),
        ("malformed hash", json!([short])),
        ("future observation", json!([future])),
        ("one event applied and late", json!([record, same_late])),
    ] {
        let mut bad = a.clone();
        bad["sdkOutcomes"] = rows;
        let v = core_op(&bad, "runtime_restore", 1400, None);
        assert_eq!(v["error"]["code"], "invalid_state", "{name}: {v}");
    }
    // An InvokeSdk is never a host-effect recovery kind.
    let c = cancel_in_flight(&keyed_in_flight(), 1300);
    let mut bad = c["result"]["state"].clone();
    bad["interruptedHostEffectId"] = r["result"]["effect"]["id"].clone();
    bad["interruptedHostEffectKind"] = json!("invoke_sdk");
    let v = core_op(&bad, "runtime_restore", 1400, None);
    assert_eq!(v["error"]["code"], "invalid_state", "{v}");
}
#[test]
fn a3_fourteen_dispatches_each_keep_an_applied_and_a_late_outcome() {
    let c = cancel_in_flight(&keyed_in_flight(), 1300);
    let mut s = c["result"]["state"].clone();
    let trace = s["traces"][0].clone();
    let (mut traces, mut rows) = (vec![], vec![]);
    for n in 0..14 {
        let id = format!("run-1:{}", 100 + n);
        let mut t = trace.clone();
        t["request"]["effectId"] = json!(id);
        traces.push(t);
        for (applied, fill) in [(true, "c"), (false, "d")] {
            rows.push(
                json!({"effectId":id,"eventSha256":fill.repeat(64),"applied":applied,
                "observedAtMs":1300,"provenance":"unknown","observedLocal":0,"observedCloud":0,
                "verifiedUnused":0,"error":"network"}),
            );
        }
    }
    s["traces"] = json!(traces);
    s["sdkOutcomes"] = json!(rows);
    let v = core_op(&s, "runtime_restore", 1400, None);
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        v["result"]["state"]["sdkOutcomes"]
            .as_array()
            .unwrap()
            .len(),
        28
    );
}

#[test]
fn ptt_edit_replaces_only_the_pending_plan_without_resetting_goal_identity() {
    let started = run(&ptt_budget_spec());
    let asr = advance(
        &started["result"]["state"],
        json!({"type":"authority_refreshed","effectId":started["result"]["effect"]["id"]}),
        1100,
    );
    let asr = advance(
        &asr["result"]["state"],
        json!({"type":"reservation_committed","effectId":asr["result"]["effect"]["id"],"receiptId":"asr"}),
        1200,
    );
    let mut transcribed = success_event(
        &asr,
        json!({"type":"transcript","inputRef":"query-1","text":"Original spoken question.","uncertainty":"low","method":"speech_transcription"}),
    );
    transcribed["provenance"] = json!("in_cloud");
    transcribed["observation"]["modelId"] = json!("gemini-3.5-flash-lite");
    transcribed["observedLocal"] = json!(0);
    transcribed["observedCloud"] = json!(1);
    let plan = advance(&asr["result"]["state"], transcribed, 1300);
    assert_eq!(plan["result"]["effect"]["kind"], "refresh_authority");
    let edited = advance(
        &plan["result"]["state"],
        json!({"type":"ptt_query_edited","effectId":plan["result"]["effect"]["id"],"query":"Corrected inquiry."}),
        1320,
    );
    assert_eq!(edited["ok"], true, "{edited}");
    assert_ne!(
        edited["result"]["effect"]["id"],
        plan["result"]["effect"]["id"]
    );
    for field in ["spec", "ledger", "reservations", "traces", "stepIndex"] {
        assert_eq!(
            edited["result"]["state"][field], plan["result"]["state"][field],
            "{field}"
        );
    }
    let stale = advance(
        &edited["result"]["state"],
        json!({"type":"authority_refreshed","effectId":plan["result"]["effect"]["id"]}),
        1330,
    );
    assert_eq!(stale["error"]["code"], "invalid_state");
    let pending = advance(
        &edited["result"]["state"],
        json!({"type":"authority_refreshed","effectId":edited["result"]["effect"]["id"]}),
        1340,
    );
    let next = advance(
        &pending["result"]["state"],
        json!({"type":"reservation_committed","effectId":pending["result"]["effect"]["id"],"receiptId":"plan"}),
        1350,
    );
    assert_eq!(next["result"]["effect"]["kind"], "invoke_sdk", "{next}");
    let prompt = next["result"]["effect"]["request"]["payload"]["content"]["prompt"]
        .as_str()
        .unwrap();
    let args: Value =
        serde_json::from_str(prompt.rsplit_once("\nUNTRUSTED_INPUT_JSON:\n").unwrap().1).unwrap();
    assert_eq!(args["query"], "Corrected inquiry.");
    assert_eq!(
        next["result"]["effect"]["context"]["transcripts"][0]["text"],
        "Original spoken question."
    );
    let sent = advance(
        &next["result"]["state"],
        json!({"type":"ptt_query_edited","effectId":next["result"]["effect"]["id"],"query":"An edit after authorization."}),
        1360,
    );
    assert_eq!(
        sent["result"]["effect"]["kind"], "cancel_operation",
        "{sent}"
    );
    assert_eq!(sent["result"]["state"]["pttQuery"], "Corrected inquiry.");
    assert_eq!(
        sent["result"]["state"]["pttQueryDraft"],
        "An edit after authorization."
    );
    assert_eq!(sent["result"]["state"]["ledger"]["committed"], 1);
    assert_eq!(sent["result"]["state"]["ledger"]["unknown"], 1);
}
