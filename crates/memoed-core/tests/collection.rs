use memoed_core::process_json;
use serde_json::{Value, json};
fn call(v: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&v).unwrap())).unwrap()
}
fn spec() -> Value {
    json!({"runId":"collect-1","ownerId":"synthetic-owner","clockDomain":"host-monotonic", "pressedAtMs":1000,"stopAtMs":200000,"scopeDigest":"capture-scope-1","permissionEpoch":1,"targets":["window-a"],"audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true})
}
fn authority(now: u64) -> Value {
    json!({"ownerId":"synthetic-owner","scopeDigest":"capture-scope-1","permissionEpoch":1,"targets":["window-a"],"audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true,"observedAtMs":now,"revoked":false})
}
fn begin() -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":spec()}),
    );
    assert_eq!(
        r["ok"], true,
        "collection_begin must be a common Core operation: {r}"
    );
    r["result"].clone()
}
fn send(s: &Value, now: u64, event: Value) -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":s["state"],"expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":"host-monotonic","authority":authority(now),"event":event}),
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
#[test]
fn hold_arming_never_collects_early_and_release_before_threshold_has_no_originals() {
    let start = begin();
    assert_eq!(start["view"]["phase"], "arming");
    assert_eq!(start["view"]["collecting"], false);
    assert_eq!(start["effects"], json!([]));
    let almost = send(&start, 1999, json!({"type":"tick"}));
    assert_eq!(almost["effects"], json!([]));
    let released = send(&almost, 1999, json!({"type":"release"}));
    assert_eq!(released["view"]["phase"], "dismissed");
    assert_eq!(released["effects"], json!([]));
}
#[test]
fn threshold_activation_uses_actual_observation_time_and_release_closes_gate() {
    let active = send(&begin(), 2100, json!({"type":"tick"}));
    assert_eq!(active["view"]["phase"], "active");
    assert_eq!(active["state"]["activeAtMs"], 2100);
    assert_eq!(active["effects"][0]["kind"], "start_acquisition");
    let released = send(&active, 2500, json!({"type":"release"}));
    assert_eq!(released["view"]["phase"], "acquisition_ended");
    assert_eq!(released["view"]["collecting"], false);
    assert_eq!(released["state"]["endedAtMs"], 2500);
    assert_eq!(released["effects"][0]["kind"], "stop_acquisition");
    let later = send(&released, 3000, json!({"type":"tick"}));
    assert_eq!(later["view"]["collecting"], false);
    assert_eq!(later["state"]["activeAtMs"], 2100);
}
fn active() -> Value {
    let a = send(&begin(), 2000, json!({"type":"tick"}));
    let id = a["effects"][0]["id"].clone();
    send(
        &a,
        2001,
        json!({"type":"command_completed","effectId":id,"success":true,"receiptId":"os-started"}),
    )
}
fn asset(id: &str, lower: u64, upper: u64) -> Value {
    json!({"assetId":id,"handle":format!("protected-{id}"),"sha256":"a".repeat(64),"bytes":1024,"mimeType":"image/png","timing":{"rawClockDomain":"os-frame-clock","rawTicks":"123456789","rawUnit":"ns","mappingId":"verified-map-1","mappedClockDomain":"host-monotonic","verified":true,"lowerMs":lower,"upperMs":upper}})
}
fn request_frame(s: &Value, now: u64) -> Value {
    send(
        s,
        now,
        json!({"type":"request_frame","targetId":"window-a"}),
    )
}
fn frame(s: &Value, now: u64, id: Value, a: Value) -> Value {
    send(
        s,
        now,
        json!({"type":"frame_received","effectId":id,"asset":a}),
    )
}
#[test]
fn late_frame_requires_whole_verified_acquisition_interval_inside_the_active_gate() {
    let requested = request_frame(&active(), 2200);
    let id = requested["effects"][0]["id"].clone();
    let closed = send(&requested, 2500, json!({"type":"release"}));
    let accepted = frame(&closed, 2800, id.clone(), asset("frame-a", 2300, 2499));
    assert_eq!(accepted["state"]["images"].as_array().unwrap().len(), 1);
    assert_eq!(
        accepted["state"]["images"][0]["asset"]["timing"]["rawTicks"],
        "123456789"
    );
    let saved_intent = send(
        &accepted,
        2900,
        json!({"type":"command_completed","effectId":accepted["effect"]["id"],"success":true,"receiptId":"drained-after-late-frame"}),
    );
    assert_eq!(
        saved_intent["effect"]["manifest"]["images"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let after = frame(&closed, 2800, id.clone(), asset("frame-b", 2499, 2500));
    assert_eq!(after["state"]["images"], json!([]));
    assert_eq!(
        after["state"]["omissions"][0]["reason"],
        "outside_acquisition_interval"
    );
    let mut uncertain = asset("frame-c", 2300, 2400);
    uncertain["timing"]["verified"] = json!(false);
    assert_eq!(
        frame(&closed, 2800, id, uncertain)["state"]["images"],
        json!([])
    );
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":closed["state"],"expectedRevision":closed["state"]["revision"],"nowMs":2600,"clockDomain":"host-monotonic","authority":authority(2600),"event":{"type":"request_frame","targetId":"window-a"}}),
    );
    assert_eq!(r["ok"], false, "release must forbid new requests");
}
#[test]
fn storage_caps_close_acquisition_without_reset_or_extra_ai_calls() {
    let mut s = active();
    for i in 0..20 {
        s = request_frame(&s, 2200 + i * 2);
        let id = s["effects"][0]["id"].clone();
        s = frame(
            &s,
            2201 + i * 2,
            id,
            asset(&format!("image-{i}"), 2200 + i * 2, 2200 + i * 2),
        );
    }
    assert_eq!(s["state"]["images"].as_array().unwrap().len(), 20);
    assert_eq!(s["view"]["collecting"], false);
    assert_eq!(s["state"]["reason"], "image_count_cap");
    assert_eq!(s["effects"][0]["kind"], "stop_acquisition");
    let mut bytes = active();
    for i in 0..2 {
        bytes = request_frame(&bytes, 2300 + i * 2);
        let id = bytes["effects"][0]["id"].clone();
        let mut a = asset(&format!("large-{i}"), 2300 + i * 2, 2300 + i * 2);
        a["bytes"] = json!(50 * 1024 * 1024);
        bytes = frame(&bytes, 2301 + i * 2, id, a);
    }
    assert_eq!(bytes["view"]["collecting"], false);
    assert_eq!(bytes["state"]["reason"], "image_bytes_cap");
    let timed = send(&active(), 122050, json!({"type":"tick"}));
    assert_eq!(timed["state"]["endedAtMs"], 122000);
    assert_eq!(timed["state"]["reason"], "duration_cap");
}
#[test]
fn stop_and_store_ack_are_distinct_and_a_store_failure_preserves_originals_for_explicit_retry() {
    let requested = request_frame(&active(), 2200);
    let id = requested["effects"][0]["id"].clone();
    let acquired = frame(&requested, 2400, id, asset("original-a", 2300, 2300));
    let closed = send(&acquired, 2500, json!({"type":"release"}));
    let stopped = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effects"][0]["id"],"success":true,"receiptId":"os-drained"}),
    );
    assert_eq!(stopped["view"]["phase"], "finalizing");
    assert_eq!(stopped["view"]["saved"], false);
    assert_eq!(stopped["effects"][0]["kind"], "store_context");
    let store = stopped["effects"][0].clone();
    assert_eq!(store["manifest"]["images"].as_array().unwrap().len(), 1);
    let failed = send(
        &stopped,
        2700,
        json!({"type":"command_completed","effectId":store["id"],"success":false,"receiptId":""}),
    );
    assert_eq!(failed["view"]["phase"], "save_failed");
    assert_eq!(failed["state"]["images"].as_array().unwrap().len(), 1);
    let retry = send(&failed, 2800, json!({"type":"retry_save"}));
    assert_eq!(
        retry["effects"][0]["manifestSha256"],
        store["manifestSha256"]
    );
    assert_eq!(
        retry["effects"][0]["idempotencyKey"],
        store["idempotencyKey"]
    );
    let saved = send(
        &retry,
        2900,
        json!({"type":"command_completed","effectId":retry["effects"][0]["id"],"success":true,"receiptId":"store-cas-1"}),
    );
    assert_eq!(saved["view"]["phase"], "saved");
    assert_eq!(saved["view"]["saved"], true);
    assert_eq!(saved["state"]["storeReceipt"], "store-cas-1");
}
#[test]
fn audio_boundary_chunks_and_clock_domain_mismatches_cannot_cross_the_gate() {
    let a = active();
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let closed = send(&a, 12000, json!({"type":"release"}));
    let mut good = asset("audio-a", 2001, 11999);
    good["mimeType"] = json!("audio/wav");
    let accepted = send(
        &closed,
        13000,
        json!({"type":"audio_received","startEffectId":start,"asset":good}),
    );
    assert_eq!(accepted["state"]["audio"].as_array().unwrap().len(), 1);
    let mut bad = asset("audio-b", 11000, 12001);
    bad["mimeType"] = json!("audio/wav");
    assert_eq!(
        send(
            &closed,
            13000,
            json!({"type":"audio_received","startEffectId":start,"asset":bad})
        )["state"]["audio"],
        json!([])
    );
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":2200,"clockDomain":"wall-clock","authority":authority(2200),"event":{"type":"tick"}}),
    );
    assert_eq!(r["ok"], false);
}
#[test]
fn crash_restore_never_restarts_acquisition_and_keeps_acquired_originals() {
    let a = request_frame(&active(), 2200);
    let id = a["effects"][0]["id"].clone();
    let a = frame(&a, 2400, id, asset("kept", 2300, 2300));
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":5000,"clockDomain":"host-monotonic","authority":authority(5000)}),
    );
    assert_eq!(r["ok"], true, "{r}");
    let result = &r["result"];
    assert_eq!(result["view"]["collecting"], false);
    assert_eq!(result["state"]["endedAtMs"], 2400);
    assert_eq!(result["state"]["images"].as_array().unwrap().len(), 1);
    assert_eq!(result["effects"][0]["kind"], "stop_acquisition");
    assert!(
        result["effects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["kind"] != "start_acquisition")
    );
}
#[test]
fn sealing_freezes_the_store_payload_even_if_an_unresolved_frame_arrives_later() {
    let a = request_frame(&active(), 2200);
    let frame_id = a["effects"][0]["id"].clone();
    let closed = send(&a, 2500, json!({"type":"release"}));
    let stop_id = closed["effects"][0]["id"].clone();
    let draining = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":stop_id,"success":true,"receiptId":"drained-with-missing-frame"}),
    );
    let sealed = send(&draining, 4600, json!({"type":"tick"}));
    let original = sealed["effects"][0].clone();
    let late = frame(
        &sealed,
        4650,
        frame_id,
        asset("too-late-for-seal", 2300, 2300),
    );
    assert_eq!(late["state"]["images"], json!([]));
    let failed = send(
        &late,
        4700,
        json!({"type":"command_completed","effectId":original["id"],"success":false,"receiptId":""}),
    );
    let retry = send(&failed, 4800, json!({"type":"retry_save"}));
    assert_eq!(
        retry["effects"][0]["manifest"], original["manifest"],
        "late OS results cannot mutate a Store intent already dispatched"
    );
    assert_eq!(
        retry["effects"][0]["idempotencyKey"],
        original["idempotencyKey"]
    );
}
#[test]
fn permission_and_input_loss_close_capture_but_preserve_existing_originals() {
    let a = request_frame(&active(), 2200);
    let id = a["effects"][0]["id"].clone();
    let a = frame(&a, 2300, id, asset("kept-before-revocation", 2250, 2250));
    let mut auth = authority(2400);
    auth["permissionEpoch"] = json!(2);
    let revoked = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":2400,"clockDomain":"host-monotonic","authority":auth,"event":{"type":"tick"}}),
    );
    assert_eq!(revoked["ok"], true);
    assert_eq!(revoked["result"]["view"]["collecting"], false);
    assert_eq!(
        revoked["result"]["state"]["images"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for reason in [
        "locked",
        "input_lost",
        "key_up_lost",
        "device_disconnected",
        "cancelled",
    ] {
        let closed = send(&a, 2400, json!({"type":"abort","reason":reason}));
        assert_eq!(closed["view"]["collecting"], false);
        assert_eq!(closed["state"]["reason"], reason);
    }
    let mut partial = spec();
    partial["audioAllowed"] = json!(false);
    let b = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":partial}),
    );
    let b = send(&b["result"], 2000, json!({"type":"tick"}));
    assert_eq!(b["effects"][0]["audio"], false);
    assert_eq!(
        b["view"]["missingInputs"],
        json!(["microphone_unavailable"])
    );
}
#[test]
fn malformed_restored_storage_cannot_overflow_the_core_or_smuggle_duplicate_originals() {
    let a = request_frame(&active(), 2200);
    let id = a["effects"][0]["id"].clone();
    let a = frame(&a, 2300, id, asset("kept", 2250, 2250));
    for mutation in ["overflow", "duplicate"] {
        let mut bad = a.clone();
        if mutation == "overflow" {
            bad["state"]["images"][0]["asset"]["bytes"] = json!(u64::MAX);
        } else {
            let item = bad["state"]["images"][0].clone();
            bad["state"]["images"].as_array_mut().unwrap().push(item);
        }
        let r = call(
            json!({"schemaVersion":1,"operation":"collection_restore","state":bad["state"],"expectedRevision":bad["state"]["revision"],"nowMs":3000,"clockDomain":"host-monotonic","authority":authority(3000)}),
        );
        assert_eq!(
            r["ok"], false,
            "{mutation} malformed state must fail closed"
        );
    }
}
fn input(
    s: &Value,
    now: u64,
    event_id: &str,
    gesture: &str,
    action: &str,
    routing: &str,
    (x, y): (i64, i64),
) -> Value {
    send(
        s,
        now,
        json!({"type":"input_observed","input":{"eventId":event_id,"gestureId":gesture,"action":action,"routing":routing,"targetId":"window-a","x":x,"y":y,"coordinateSpace":"display-1-logical-micropixels","timing":{"rawClockDomain":"os-event-clock","rawTicks":"98765","rawUnit":"ticks","mappingId":"verified-input-map","mappedClockDomain":"host-monotonic","verified":true,"lowerMs":now,"upperMs":now}}}),
    )
}
#[test]
fn gesture_routing_is_fixed_before_down_and_release_keeps_only_necessary_cleanup() {
    let down = input(
        &active(),
        2200,
        "event-1",
        "gesture-1",
        "down",
        "pass_through",
        (10, 20),
    );
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":down["state"],"expectedRevision":down["state"]["revision"],"nowMs":2250,"clockDomain":"host-monotonic","authority":authority(2250),"event":{"type":"set_region_mode","enabled":true}}),
    );
    assert_eq!(
        r["ok"], false,
        "cannot consume an up after passing the same down to the original app"
    );
    let released = send(&down, 2300, json!({"type":"release"}));
    assert_eq!(
        released["view"]["cleanupGesture"]["routing"],
        "pass_through"
    );
    let up = input(
        &released,
        2400,
        "event-2",
        "gesture-1",
        "up",
        "pass_through",
        (100, 200),
    );
    assert!(up["view"]["cleanupGesture"].is_null());
    assert_eq!(
        up["state"]["events"].as_array().unwrap().len(),
        1,
        "release must not append new event payloads"
    );
    let selected = send(
        &active(),
        2100,
        json!({"type":"set_region_mode","enabled":true}),
    );
    let down = input(
        &selected,
        2200,
        "event-a",
        "selection-1",
        "down",
        "region_selection",
        (100, 200),
    );
    let cancelled = send(&down, 2300, json!({"type":"release"}));
    assert_eq!(
        cancelled["view"]["cleanupGesture"]["routing"],
        "region_selection"
    );
    assert!(
        cancelled["effects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["kind"] != "capture_frame")
    );
}
#[test]
fn explicit_region_selection_emits_one_bounded_frame_request_and_no_business_success_claim() {
    let a = send(
        &active(),
        2100,
        json!({"type":"set_region_mode","enabled":true}),
    );
    let down = input(
        &a,
        2200,
        "e1",
        "region-1",
        "down",
        "region_selection",
        (100, 200),
    );
    let up = input(
        &down,
        2300,
        "e2",
        "region-1",
        "up",
        "region_selection",
        (500, 600),
    );
    assert_eq!(up["effects"].as_array().unwrap().len(), 1);
    assert_eq!(up["effects"][0]["kind"], "capture_frame");
    assert_eq!(
        up["effects"][0]["region"],
        json!({"x":100,"y":200,"width":400,"height":400,"coordinateSpace":"display-1-logical-micropixels"})
    );
    assert_eq!(up["view"]["inputRouting"], "pass_through");
    assert!(up["state"]["events"][1].get("businessOutcome").is_none());
}
#[test]
fn the_two_hundredth_stored_input_closes_the_gate_and_warns_before_the_limit() {
    let mut a = active();
    for i in 0..200 {
        a = input(
            &a,
            2200 + i,
            &format!("event-{i}"),
            &format!("gesture-{}", i / 2),
            if i % 2 == 0 { "down" } else { "up" },
            "pass_through",
            (i as i64, 0),
        );
        if i == 179 {
            assert_eq!(a["view"]["nearLimit"], true);
        }
    }
    assert_eq!(a["state"]["events"].as_array().unwrap().len(), 200);
    assert_eq!(a["view"]["collecting"], false);
    assert_eq!(a["state"]["reason"], "event_count_cap");
}
#[test]
fn a_cap_can_be_drained_and_saved_when_the_last_accepted_event_shares_its_millisecond_stamp() {
    let mut a = active();
    for i in 0..200 {
        a = input(
            &a,
            2200 + i,
            &format!("event-{i}"),
            &format!("gesture-{}", i / 2),
            if i % 2 == 0 { "down" } else { "up" },
            "pass_through",
            (i as i64, 0),
        );
    }
    let stopped = send(
        &a,
        2500,
        json!({"type":"command_completed","effectId":a["effects"][0]["id"],"success":true,"receiptId":"drained"}),
    );
    let saved = send(
        &stopped,
        2600,
        json!({"type":"command_completed","effectId":stopped["effects"][0]["id"],"success":true,"receiptId":"saved-at-event-cap"}),
    );
    assert_eq!(saved["view"]["phase"], "saved");
    assert_eq!(saved["state"]["events"].as_array().unwrap().len(), 200);
}
#[test]
fn many_failed_frames_exhaust_a_bounded_command_ledger_and_still_allow_stop_and_save() {
    let mut a = active();
    for i in 0..60 {
        a = request_frame(&a, 2200 + i * 2);
        let frame_id = a["effects"][0]["id"].clone();
        a = send(
            &a,
            2201 + i * 2,
            json!({"type":"command_completed","effectId":frame_id,"success":false,"receiptId":""}),
        );
    }
    assert_eq!(a["view"]["collecting"], false);
    assert_eq!(a["state"]["reason"], "command_count_cap");
    let stopped = send(
        &a,
        2500,
        json!({"type":"command_completed","effectId":a["effects"][0]["id"],"success":true,"receiptId":"drained"}),
    );
    assert_eq!(stopped["effects"][0]["kind"], "store_context");
}
#[test]
fn crash_after_store_dispatch_retains_exact_intent_and_requires_explicit_reconciliation_or_retry() {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let stop_id = closed["effects"][0]["id"].clone();
    let sealed = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":stop_id,"success":true,"receiptId":"drained"}),
    );
    let original = sealed["effects"][0].clone();
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":sealed["state"],"expectedRevision":sealed["state"]["revision"],"nowMs":4000,"clockDomain":"host-monotonic","authority":authority(4000)}),
    );
    assert_eq!(r["ok"], true);
    let recovered = &r["result"];
    assert_eq!(recovered["view"]["phase"], "save_failed");
    assert_eq!(recovered["effects"], json!([]));
    let retry = send(recovered, 4100, json!({"type":"retry_save"}));
    assert_eq!(
        retry["effects"][0]["manifestSha256"],
        original["manifestSha256"]
    );
    assert_eq!(
        retry["effects"][0]["idempotencyKey"],
        original["idempotencyKey"]
    );
}
#[test]
fn preparing_an_outbox_at_the_deadline_returns_only_stop_without_restarting_sensors() {
    let a = request_frame(&active(), 2200);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_prepare_effect","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":122000,"clockDomain":"host-monotonic","authority":authority(122000)}),
    );
    assert_eq!(r["ok"], true, "{r}");
    let result = &r["result"];
    assert_eq!(result["effect"]["kind"], "stop_acquisition");
    assert_eq!(result["state"]["pending"], result["effect"]);
    assert_eq!(result["view"]["collecting"], false);
}
#[test]
fn a_restored_pending_alias_or_store_intent_must_match_the_protected_core_outbox() {
    let a = send(&begin(), 2000, json!({"type":"tick"}));
    let mut bad = a.clone();
    bad["state"]["pending"]["id"] = json!("foreign:1");
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":bad["state"],"expectedRevision":bad["state"]["revision"],"nowMs":2100,"clockDomain":"host-monotonic","authority":authority(2100)}),
    );
    assert_eq!(
        r["ok"], false,
        "pending alias must not claim another outbox"
    );
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let mut sealed = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effects"][0]["id"],"success":true,"receiptId":"drained"}),
    );
    let commands = sealed["state"]["outbox"].as_array_mut().unwrap();
    let store = commands.last_mut().unwrap();
    store["effect"]["manifest"]["ownerId"] = json!("foreign-owner");
    sealed["state"]["pending"] = store["effect"].clone();
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":sealed["state"],"expectedRevision":sealed["state"]["revision"],"nowMs":3000,"clockDomain":"host-monotonic","authority":authority(3000)}),
    );
    assert_eq!(
        r["ok"], false,
        "a stored intent must retain Core's exact manifest binding"
    );
}
#[test]
fn a_saved_region_frame_retains_the_exact_selection_coordinate_anchor() {
    let a = send(
        &active(),
        2100,
        json!({"type":"set_region_mode","enabled":true}),
    );
    let down = input(
        &a,
        2200,
        "e1",
        "region-1",
        "down",
        "region_selection",
        (100, 200),
    );
    let request = input(
        &down,
        2300,
        "e2",
        "region-1",
        "up",
        "region_selection",
        (500, 600),
    );
    let selection = request["effect"]["region"].clone();
    let acquired = frame(
        &request,
        2400,
        request["effect"]["id"].clone(),
        asset("selected-frame", 2350, 2351),
    );
    let closed = send(&acquired, 2500, json!({"type":"release"}));
    let store = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effect"]["id"],"success":true,"receiptId":"drained"}),
    );
    assert_eq!(
        store["effect"]["manifest"]["images"][0]["selection"], selection,
        "saving only the crop bytes must not lose the original selection anchor"
    );
}
#[test]
fn rejected_frame_results_also_exhaust_the_command_budget_and_close_safely() {
    let mut a = active();
    for i in 0..60 {
        a = request_frame(&a, 2200 + i * 2);
        let id = a["effect"]["id"].clone();
        let mut bad = asset(&format!("uncertain-{i}"), 2200 + i * 2, 2200 + i * 2);
        bad["timing"]["verified"] = json!(false);
        a = frame(&a, 2201 + i * 2, id, bad);
    }
    assert_eq!(a["view"]["collecting"], false);
    assert_eq!(a["state"]["reason"], "command_count_cap");
}
#[test]
fn a_deadline_observed_on_a_new_capture_request_still_commits_the_closed_gate() {
    let a = active();
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":122000,"clockDomain":"host-monotonic","authority":authority(122000),"event":{"type":"request_frame","targetId":"window-a"}}),
    );
    assert_eq!(
        r["ok"], true,
        "privacy/deadline closure must not be discarded by an inadmissible simultaneous request: {r}"
    );
    assert_eq!(r["result"]["view"]["collecting"], false);
    assert_eq!(r["result"]["effect"]["kind"], "stop_acquisition");
}
#[test]
fn a_restored_os_command_cannot_escape_its_original_target_and_context() {
    let a = request_frame(&active(), 2200);
    for field in ["targetId", "contextId"] {
        let mut bad = a.clone();
        bad["state"]["pending"][field] = json!("foreign");
        let commands = bad["state"]["outbox"].as_array_mut().unwrap();
        commands.last_mut().unwrap()["effect"][field] = json!("foreign");
        let r = call(
            json!({"schemaVersion":1,"operation":"collection_prepare_effect","state":bad["state"],"expectedRevision":bad["state"]["revision"],"nowMs":2250,"clockDomain":"host-monotonic","authority":authority(2250)}),
        );
        assert_eq!(
            r["ok"], false,
            "{field} must be bound to the original collection spec"
        );
    }
}
#[test]
fn explicit_store_retries_have_a_visible_finite_budget_and_preserve_the_original() {
    let requested = request_frame(&active(), 2200);
    let acquired = frame(
        &requested,
        2400,
        requested["effect"]["id"].clone(),
        asset("kept-for-manual-recovery", 2300, 2300),
    );
    let closed = send(&acquired, 2500, json!({"type":"release"}));
    let mut a = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effect"]["id"],"success":true,"receiptId":"drained"}),
    );
    for i in 0..3 {
        a = send(
            &a,
            2700 + i * 2,
            json!({"type":"command_completed","effectId":a["effect"]["id"],"success":false,"receiptId":""}),
        );
        assert_eq!(a["view"]["canRetrySave"], i < 2);
        if i < 2 {
            a = send(&a, 2701 + i * 2, json!({"type":"retry_save"}));
        }
    }
    assert_eq!(a["view"]["reason"], "save_retry_budget_exhausted");
    assert_eq!(a["state"]["images"].as_array().unwrap().len(), 1);
    assert_eq!(a["effects"], json!([]));
}
#[test]
fn stop_retry_exhaustion_is_visible_and_restart_does_not_reset_its_budget() {
    let mut a = send(&active(), 2500, json!({"type":"release"}));
    for i in 0..5 {
        a = send(
            &a,
            2600 + i * 2,
            json!({"type":"command_completed","effectId":a["effect"]["id"],"success":false,"receiptId":""}),
        );
        assert_eq!(a["view"]["canRetryStop"], i < 4);
        if i < 4 {
            a = send(&a, 2601 + i * 2, json!({"type":"retry_stop"}));
        }
    }
    assert_eq!(a["view"]["reason"], "stop_retry_budget_exhausted");
    assert_eq!(a["view"]["cleanupRequired"], true);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":3000,"clockDomain":"host-monotonic","authority":authority(3000)}),
    );
    assert_eq!(r["ok"], true);
    assert_eq!(
        r["result"]["effect"],
        Value::Null,
        "restart must not reset the cleanup attempt budget"
    );
}
#[test]
fn acquisition_admission_and_cutoff_revisions_cannot_point_beyond_the_actual_state() {
    let requested = request_frame(&active(), 2200);
    let acquired = frame(
        &requested,
        2400,
        requested["effect"]["id"].clone(),
        asset("kept", 2300, 2300),
    );
    let mut bad = acquired.clone();
    bad["state"]["admissions"]["asset:kept"] = json!(999);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_prepare_effect","state":bad["state"],"expectedRevision":bad["state"]["revision"],"nowMs":2450,"clockDomain":"host-monotonic","authority":authority(2450)}),
    );
    assert_eq!(
        r["ok"], false,
        "an admission cannot precede its own future revision"
    );
    let mut bad = send(&acquired, 2500, json!({"type":"release"}));
    bad["state"]["endedAtRevision"] = json!(999);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":bad["state"],"expectedRevision":bad["state"]["revision"],"nowMs":2600,"clockDomain":"host-monotonic","authority":authority(2600)}),
    );
    assert_eq!(r["ok"], false);
}
#[test]
fn common_view_exposes_omissions_and_core_owned_timer_deadlines() {
    let start = begin();
    assert_eq!(start["view"]["wakeAtMs"], 2000);
    let a = active();
    assert_eq!(a["view"]["wakeAtMs"], 122000);
    let request = request_frame(&a, 2200);
    let failed = send(
        &request,
        2300,
        json!({"type":"command_completed","effectId":request["effect"]["id"],"success":false,"receiptId":""}),
    );
    assert_eq!(failed["view"]["partial"], true);
    assert_eq!(failed["view"]["omissions"][0]["reason"], "frame_failed");
    let closed = send(&failed, 2500, json!({"type":"release"}));
    assert!(closed["view"]["wakeAtMs"].is_null());
    let store = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effect"]["id"],"success":true,"receiptId":"drained"}),
    );
    assert!(
        store["view"]["omissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["reason"] == "audio_without_samples")
    );
    let saved = send(
        &store,
        2700,
        json!({"type":"command_completed","effectId":store["effect"]["id"],"success":true,"receiptId":"saved-partial"}),
    );
    assert_eq!(saved["view"]["saved"], true);
    assert_eq!(saved["view"]["partial"], true);
}
#[test]
fn collection_begin_checks_the_actual_host_clock_domain_instead_of_reusing_a_saved_label() {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":spec()}),
    );
    assert_eq!(r["ok"], true, "{r}");
    let wrong = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"another-origin","spec":spec()}),
    );
    assert_eq!(wrong["error"]["code"], "invalid_field");
}
#[test]
fn a_new_clock_epoch_closes_the_old_interval_and_keeps_original_times_for_stop_and_store() {
    let request = request_frame(&active(), 2200);
    let a = frame(
        &request,
        2400,
        request["effect"]["id"].clone(),
        asset("before-restart", 2300, 2300),
    );
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":10,"clockDomain":"next-process-clock","authority":authority(10)}),
    );
    assert_eq!(
        r["ok"], true,
        "a changed clock origin must support safe original recovery: {r}"
    );
    let recovered = &r["result"];
    assert_eq!(recovered["view"]["collecting"], false);
    assert_eq!(recovered["state"]["endedAtMs"], 2400);
    assert_eq!(recovered["state"]["spec"]["clockDomain"], "host-monotonic");
    assert_eq!(recovered["view"]["clockDomain"], "next-process-clock");
    let s = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":recovered["state"],"expectedRevision":recovered["state"]["revision"],"nowMs":11,"clockDomain":"next-process-clock","authority":authority(11),"event":{"type":"command_completed","effectId":recovered["effect"]["id"],"success":true,"receiptId":"old-sensors-stopped"}}),
    );
    assert_eq!(s["ok"], true, "{s}");
    let store = &s["result"];
    assert_eq!(store["effect"]["manifest"]["clockDomain"], "host-monotonic");
    assert_eq!(
        store["effect"]["manifest"]["images"][0]["asset"]["timing"],
        a["state"]["images"][0]["asset"]["timing"]
    );
    let saved = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":store["state"],"expectedRevision":store["state"]["revision"],"nowMs":12,"clockDomain":"next-process-clock","authority":authority(12),"event":{"type":"command_completed","effectId":store["effect"]["id"],"success":true,"receiptId":"saved-after-clock-change"}}),
    );
    assert_eq!(saved["ok"], true);
    assert_eq!(saved["result"]["view"]["saved"], true);
    let rollback = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":saved["result"]["state"],"expectedRevision":saved["result"]["state"]["revision"],"nowMs":11,"clockDomain":"next-process-clock","authority":authority(11),"event":{"type":"tick"}}),
    );
    assert_eq!(rollback["ok"], false);
}
#[test]
fn stopped_acquisition_drains_pending_frames_until_a_bounded_core_deadline() {
    let request = request_frame(&active(), 2200);
    let frame_id = request["effect"]["id"].clone();
    let closed = send(&request, 2500, json!({"type":"release"}));
    let drained = send(
        &closed,
        2600,
        json!({"type":"command_completed","effectId":closed["effect"]["id"],"success":true,"receiptId":"os-stopped"}),
    );
    assert_eq!(drained["view"]["phase"], "draining");
    assert_eq!(drained["effect"], Value::Null);
    assert_eq!(drained["view"]["wakeAtMs"], 4600);
    let late = frame(
        &drained,
        2800,
        frame_id,
        asset("late-but-in-window", 2300, 2300),
    );
    assert_eq!(late["effect"]["kind"], "store_context");
    assert_eq!(
        late["effect"]["manifest"]["images"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let timeout = send(&drained, 4600, json!({"type":"tick"}));
    assert_eq!(timeout["effect"]["kind"], "store_context");
    assert!(
        timeout["view"]["omissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["reason"] == "frame_outcome_unknown")
    );
}

#[test]
fn store_effect_provides_exact_utf8_bytes_independent_of_host_json_key_order() {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let id = closed["effect"]["id"].clone();
    let stored = send(
        &closed,
        2501,
        json!({"type":"command_completed","effectId":id,"success":true,"receiptId":"os-stop"}),
    );
    let effect = &stored["effect"];
    let text = effect["manifestJson"]
        .as_str()
        .expect("Core must supply exact bytes; hosts cannot recreate Rust field serialization");
    assert_eq!(
        serde_json::from_str::<Value>(text).unwrap(),
        effect["manifest"]
    );
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert_eq!(digest, effect["manifestSha256"]);
    let mut state = stored["state"].clone();
    state["pending"]["manifestJson"] = json!(format!("{text} "));
    // Change matching outbox too; even semantic JSON equivalence is insufficient.
    let commands = state["outbox"].as_array_mut().unwrap();
    for command in commands {
        if command["effect"]["id"] == effect["id"] {
            command["effect"]["manifestJson"] = json!(format!("{text} "));
        }
    }
    let rejected = call(
        json!({"schemaVersion":1,"operation":"collection_prepare_effect","state":state,"expectedRevision":stored["state"]["revision"],"nowMs":2502,"clockDomain":"host-monotonic","authority":authority(2502)}),
    );
    assert_eq!(
        rejected["ok"], false,
        "Forged exact bytes must not pass State validation: {rejected}"
    );
}
#[test]
fn an_admitted_uppercase_member_digest_still_resolves_to_its_lowercase_member() {
    let a = active();
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let closed = send(&a, 12000, json!({"type":"release"}));
    let mut wav = asset("audio-a", 2001, 11999);
    wav["mimeType"] = json!("audio/wav");
    wav["sha256"] = json!("AB".repeat(32));
    let accepted = send(
        &closed,
        13000,
        json!({"type":"audio_received","startEffectId":start,"asset":wav}),
    );
    assert_eq!(accepted["state"]["audio"].as_array().unwrap().len(), 1);
    let stopped = send(
        &accepted,
        13001,
        json!({"type":"command_completed","effectId":accepted["effects"][0]["id"],"success":true,"receiptId":"os-drained"}),
    );
    let store = &stopped["effects"][0];
    assert_eq!(store["kind"], "store_context", "{stopped}");
    let manifest = store["manifestJson"].as_str().unwrap();
    assert_eq!(store["manifest"]["audio"][0]["sha256"], "AB".repeat(32));
    let timing = &store["manifest"]["audio"][0]["timing"];
    let active_at = store["manifest"]["activeAtMs"].as_u64().unwrap();
    let (start_ms, end_ms) = (
        timing["lowerMs"].as_u64().unwrap() - active_at,
        timing["upperMs"].as_u64().unwrap() - active_at,
    );

    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(manifest.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let mut source: Value =
        serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json"))
            .unwrap()["source"]
            .clone();
    source["id"] = json!("collect-1");
    source["ownerId"] = json!("synthetic-owner");
    source["kind"] = json!("capture");
    source["origin"] = json!("own_capture");
    source["original"] = json!({"sha256":digest,"bytes":manifest.len(),"availability":"local","handle":format!("context-{digest}")});
    source["content"]["purpose"] = json!("own_record");
    source["content"]["method"] = json!("asr");
    source["content"]["methodVersion"] = json!("fixture-asr-v1");
    source["content"]["originalSha256"] = json!(digest);
    source["content"]["body"] = json!("합성 주차 발언");
    source["content"]["anchor"] = json!({"kind":"audio","startMs":start_ms,"endMs":end_ms});
    let search = call(json!({"schemaVersion":1,"operation":"source_search",
        "spec":{"ownerId":"synthetic-owner","sourceIds":["collect-1"],"query":"주차","limit":1,"includeSamples":true},
        "sources":[source]}));
    assert_eq!(search["result"]["status"], "matches", "{search}");
    let request = json!({"schemaVersion":1,"operation":"source_original_resolve","ownerId":"synthetic-owner",
        "expectedGeneration":3,"currentGeneration":3,"source":source,"card":search["result"]["cards"][0]});
    let resolved: Value = serde_json::from_slice(&memoed_core::process_original_bytes(
        request.to_string().as_bytes(),
        manifest.as_bytes(),
    ))
    .unwrap();
    assert_eq!(
        resolved["result"]["status"], "context_member_required",
        "{resolved}"
    );
    assert_eq!(resolved["result"]["sha256"], "ab".repeat(32));
    assert_eq!(resolved["result"]["handle"], "protected-audio-a");
    assert_eq!(resolved["result"]["pendingTarget"]["kind"], "context_audio");
}
fn active_limited(limit: u64) -> Value {
    let mut limited = spec();
    limited["memberBytesLimit"] = json!(limit);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":limited}),
    );
    assert_eq!(r["ok"], true, "{r}");
    let a = send(&r["result"], 2000, json!({"type":"tick"}));
    let id = a["effects"][0]["id"].clone();
    send(
        &a,
        2001,
        json!({"type":"command_completed","effectId":id,"success":true,"receiptId":"os-started"}),
    )
}
fn wav(id: &str, lower: u64, upper: u64) -> Value {
    let mut a = asset(id, lower, upper);
    a["mimeType"] = json!("audio/wav");
    a
}
fn last_omission(s: &Value) -> Value {
    s["state"]["omissions"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone()
}
#[test]
fn a_member_byte_limit_omits_the_image_that_would_exceed_it_and_still_saves_admitted_members() {
    let requested = request_frame(&active_limited(1536), 2200);
    let id = requested["effects"][0]["id"].clone();
    let admitted = frame(&requested, 2201, id, asset("frame-a", 2200, 2200));
    assert_eq!(admitted["view"]["collecting"], true);
    let requested = request_frame(&admitted, 2300);
    let id = requested["effects"][0]["id"].clone();
    let over = frame(&requested, 2301, id, asset("frame-b", 2300, 2300));
    assert_eq!(over["state"]["images"].as_array().unwrap().len(), 1);
    assert_eq!(over["state"]["images"][0]["asset"]["assetId"], "frame-a");
    assert_eq!(last_omission(&over)["inputId"], "frame-b");
    assert_eq!(last_omission(&over)["reason"], "member_storage_exceeded");
    assert_eq!(over["state"]["reason"], "member_bytes_cap");
    assert_eq!(over["view"]["collecting"], false);
    assert_eq!(over["effects"][0]["kind"], "stop_acquisition");
    let store = send(
        &over,
        2400,
        json!({"type":"command_completed","effectId":over["effect"]["id"],"success":true,"receiptId":"drained"}),
    );
    let manifest = &store["effect"]["manifest"];
    assert_eq!(store["effect"]["kind"], "store_context");
    assert_eq!(manifest["images"].as_array().unwrap().len(), 1);
    assert!(
        manifest["omissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["inputId"] == "frame-b" && o["reason"] == "member_storage_exceeded")
    );
}
#[test]
fn a_member_byte_limit_counts_audio_and_omits_the_chunk_that_would_exceed_it() {
    let a = active_limited(1536);
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let requested = request_frame(&a, 2200);
    let id = requested["effects"][0]["id"].clone();
    let image = frame(&requested, 2201, id, asset("frame-a", 2200, 2200));
    let over = send(
        &image,
        2300,
        json!({"type":"audio_received","startEffectId":start,"asset":wav("audio-a", 2001, 2299)}),
    );
    assert_eq!(over["state"]["audio"], json!([]));
    assert_eq!(last_omission(&over)["inputId"], "audio-a");
    assert_eq!(last_omission(&over)["reason"], "member_storage_exceeded");
    assert_eq!(over["state"]["reason"], "member_bytes_cap");
    assert_eq!(over["view"]["collecting"], false);

    // A member that exactly fills the limit is admitted and then closes the gate.
    let exact = send(
        &active_limited(1024),
        2300,
        json!({"type":"audio_received","startEffectId":start,"asset":wav("audio-a", 2001, 2299)}),
    );
    assert_eq!(exact["state"]["audio"].as_array().unwrap().len(), 1);
    assert_eq!(exact["state"]["omissions"], json!([]));
    assert_eq!(exact["state"]["reason"], "member_bytes_cap");
    assert_eq!(exact["view"]["collecting"], false);
}
#[test]
fn without_a_member_byte_limit_the_collection_state_and_admission_are_unchanged() {
    let a = active();
    assert!(a["state"]["spec"].get("memberBytesLimit").is_none());
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let requested = request_frame(&a, 2200);
    let id = requested["effects"][0]["id"].clone();
    let image = frame(&requested, 2201, id, asset("frame-a", 2200, 2200));
    let audio = send(
        &image,
        2300,
        json!({"type":"audio_received","startEffectId":start,"asset":wav("audio-a", 2001, 2299)}),
    );
    assert_eq!(audio["state"]["images"].as_array().unwrap().len(), 1);
    assert_eq!(audio["state"]["audio"].as_array().unwrap().len(), 1);
    assert_eq!(audio["state"]["omissions"], json!([]));
    assert_eq!(audio["view"]["collecting"], true);
    assert!(audio["state"]["spec"].get("memberBytesLimit").is_none());
    for invalid in [json!(0), json!(-1), json!("8388608")] {
        let mut s = spec();
        s["memberBytesLimit"] = invalid;
        let r = call(
            json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":s}),
        );
        assert_eq!(r["ok"], false, "{r}");
    }
    let limited = active_limited(8 * 1024 * 1024);
    assert_eq!(
        limited["state"]["spec"]["memberBytesLimit"],
        8 * 1024 * 1024
    );
}
fn advance_raw(state: &Value, now: u64, event: Value) -> Value {
    call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":state,"expectedRevision":state["revision"],"nowMs":now,"clockDomain":"host-monotonic","authority":authority(now),"event":event}),
    )
}
#[test]
fn a_member_byte_limit_is_bound_to_the_start_effect_for_the_rest_of_the_run() {
    let requested = request_frame(&active_limited(1536), 2200);
    let id = requested["effects"][0]["id"].clone();
    let admitted = frame(&requested, 2201, id, asset("frame-a", 2200, 2200));
    assert_eq!(
        admitted["state"]["outbox"][0]["effect"]["memberBytesLimit"],
        1536
    );
    let tick = json!({"type":"tick"});
    assert_eq!(
        advance_raw(&admitted["state"], 2300, tick.clone())["ok"],
        true
    );
    // Raising, lowering or removing the spec value mid-run is a different run.
    for changed in [json!(4096), json!(512), Value::Null] {
        let mut state = admitted["state"].clone();
        match changed.clone() {
            Value::Null => {
                state["spec"]
                    .as_object_mut()
                    .unwrap()
                    .remove("memberBytesLimit");
            }
            value => state["spec"]["memberBytesLimit"] = value,
        }
        let r = advance_raw(&state, 2300, tick.clone());
        assert_eq!(r["error"]["code"], "invalid_state", "{changed}: {r}");
    }
    // A restored state whose admitted members exceed its own bound limit is invalid too.
    let mut restored = admitted["state"].clone();
    restored["spec"]["memberBytesLimit"] = json!(512);
    restored["outbox"][0]["effect"]["memberBytesLimit"] = json!(512);
    let r = advance_raw(&restored, 2300, tick.clone());
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
    // Without the field the start effect keeps its existing shape.
    assert!(
        active()["state"]["outbox"][0]["effect"]
            .get("memberBytesLimit")
            .is_none()
    );
    let mut unbound = active()["state"].clone();
    unbound["spec"]["memberBytesLimit"] = json!(8 * 1024 * 1024);
    let r = advance_raw(&unbound, 2300, tick);
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
}
#[test]
fn a_member_byte_limit_above_the_revision_bound_is_rejected_and_warns_at_ninety_percent() {
    let mut s = spec();
    s["memberBytesLimit"] = json!(9_007_199_254_740_992u64);
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":s}),
    );
    assert_eq!(r["error"]["code"], "invalid_field", "{r}");
    assert_eq!(
        active_limited(9_007_199_254_740_991)["state"]["spec"]["memberBytesLimit"],
        9_007_199_254_740_991u64
    );
    // 1024 of 1100 bytes is at least 90%; 1024 of 2048 is not.
    for (limit, near) in [(1100, true), (2048, false)] {
        let requested = request_frame(&active_limited(limit), 2200);
        let id = requested["effects"][0]["id"].clone();
        let admitted = frame(&requested, 2201, id, asset("frame-a", 2200, 2200));
        assert_eq!(admitted["view"]["collecting"], true);
        assert_eq!(admitted["view"]["nearLimit"], near, "{limit}");
    }
    assert_eq!(request_frame(&active(), 2200)["view"]["nearLimit"], false);
}

// M3-01 capture contract: packages/capture/tests/cutoff-cases.json drives the
// Core, and every observed result is bound to packages/capture/contract.schema.json.
const CUTOFF_CASES: &str = include_str!("../../../packages/capture/tests/cutoff-cases.json");
const CAPTURE_SCHEMA: &str = include_str!("../../../packages/capture/contract.schema.json");
const REQUIREMENTS: &str = include_str!("../../../docs/execution/v5.5/requirements-map.json");

fn schema_enum(schema: &Value, def: &str) -> Vec<String> {
    schema["$defs"][def]["enum"]
        .as_array()
        .unwrap_or_else(|| panic!("schema enum {def}"))
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect()
}
fn schema_keys(schema: &Value, def: &str, field: &str) -> Vec<String> {
    let mut keys: Vec<String> = match &schema["$defs"][def][field] {
        Value::Object(m) => m.keys().cloned().collect(),
        Value::Array(a) => a.iter().map(|v| v.as_str().unwrap().to_owned()).collect(),
        other => panic!("schema {def}.{field}: {other}"),
    };
    keys.sort();
    keys
}
/// The object carries exactly the schema's properties, all of them required.
fn assert_shape(schema: &Value, def: &str, value: &Value, context: &str) {
    let mut keys: Vec<String> = value
        .as_object()
        .unwrap_or_else(|| panic!("{context}: {def} is not an object"))
        .keys()
        .cloned()
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        schema_keys(schema, def, "required"),
        "{context}: {def}"
    );
    assert_eq!(
        keys,
        schema_keys(schema, def, "properties"),
        "{context}: {def}"
    );
}
fn case_timing(file: &Value, v: &Value) -> Value {
    let mut t = file["baseTiming"].clone();
    t["lowerMs"] = v["lower"].clone();
    t["upperMs"] = v["upper"].clone();
    if let Some(verified) = v.get("verified") {
        t["verified"] = verified.clone();
    }
    t
}
fn outbox_id(state: &Value, kind: &str) -> Value {
    state["state"]["outbox"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|c| c["effect"]["kind"] == kind)
        .map(|c| c["effect"]["id"].clone())
        .unwrap_or(Value::Null)
}
/// Expands `$start`/`$effect`/`$frame` ids and `$image`/`$audio`/`$input` members.
fn expand_case_value(file: &Value, current: &Value, v: &Value) -> Value {
    match v {
        Value::String(s) if s == "$start" => outbox_id(current, "start_acquisition"),
        Value::String(s) if s == "$frame" => outbox_id(current, "capture_frame"),
        Value::String(s) if s == "$effect" => current["effect"]["id"].clone(),
        Value::Object(m) if m.contains_key("$image") || m.contains_key("$audio") => {
            let (a, mime) = m
                .get("$image")
                .map(|a| (a, "image/png"))
                .unwrap_or_else(|| (&m["$audio"], "audio/wav"));
            let id = a["id"].as_str().unwrap();
            json!({"assetId":id,"handle":format!("protected-{id}"),"sha256":"a".repeat(64),
                "bytes":a.get("bytes").cloned().unwrap_or(json!(1024)),"mimeType":mime,
                "timing":case_timing(file, a)})
        }
        Value::Object(m) if m.contains_key("$input") => {
            let i = &m["$input"];
            let or = |k: &str, d: Value| i.get(k).cloned().unwrap_or(d);
            let mut input = json!({"eventId":i["id"],"gestureId":i["gesture"],"action":i["action"],
                "routing":or("routing", json!("pass_through")),"targetId":or("target", json!("window-a")),
                "x":or("x", json!(10)),"y":or("y", json!(10)),
                "coordinateSpace":or("space", json!("window-a-px")),"timing":case_timing(file, i)});
            if let Some(Value::Object(extra)) = i.get("extra") {
                for (k, x) in extra {
                    input[k] = x.clone();
                }
            }
            input
        }
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| (k.clone(), expand_case_value(file, current, x)))
                .collect(),
        ),
        Value::Array(a) => Value::Array(
            a.iter()
                .map(|x| expand_case_value(file, current, x))
                .collect(),
        ),
        other => other.clone(),
    }
}
fn case_outcome(result: &Value) -> &'static str {
    match result["view"]["phase"].as_str().unwrap() {
        "saved" if result["view"]["partial"] == true => "partial",
        "saved" => "saved",
        "dismissed" => "dismissed",
        "save_failed" => "save_failed",
        "cleanup_failed" => "cleanup_failed",
        _ => "in_progress",
    }
}
/// Every value the Core produced must be representable by the contract schema.
fn bind_result_to_schema(schema: &Value, result: &Value, context: &str) {
    assert!(
        schema_enum(schema, "phase").contains(&result["view"]["phase"].as_str().unwrap().into()),
        "{context}: phase {}",
        result["view"]["phase"]
    );
    if let Some(reason) = result["state"]["reason"].as_str() {
        assert!(
            schema_enum(schema, "endReason").contains(&reason.into()),
            "{context}: end reason {reason}"
        );
    }
    let omission_reasons = schema_enum(schema, "omissionReason");
    for o in result["view"]["omissions"].as_array().unwrap() {
        assert_shape(schema, "omission", o, context);
        assert!(
            omission_reasons.contains(&o["reason"].as_str().unwrap().into()),
            "{context}: omission {o}"
        );
    }
    let kinds = schema["$defs"]["caseExpect"]["properties"]["effects"]["items"]["enum"].clone();
    for effect in result["effects"].as_array().unwrap() {
        assert!(
            kinds.as_array().unwrap().contains(&effect["kind"]),
            "{context}: effect {}",
            effect["kind"]
        );
        if effect["kind"] != "store_context" {
            continue;
        }
        let m = &effect["manifest"];
        assert_shape(schema, "contextManifest", m, context);
        assert!(
            schema_enum(schema, "endReason").contains(&m["endReason"].as_str().unwrap().into()),
            "{context}: manifest end reason"
        );
        for image in m["images"].as_array().unwrap() {
            assert_shape(schema, "capturedImage", image, context);
            assert_shape(schema, "asset", &image["asset"], context);
            assert_shape(schema, "timing", &image["asset"]["timing"], context);
        }
        for a in m["audio"].as_array().unwrap() {
            assert_shape(schema, "asset", a, context);
        }
        for e in m["events"].as_array().unwrap() {
            assert_shape(schema, "observedInput", e, context);
            assert!(
                e["action"] == "down" || e["action"] == "up",
                "{context}: a pointer move was stored"
            );
        }
    }
}
fn check_case_expect(expect: &Value, response: &Value, context: &str) {
    if expect["ok"] == false {
        assert_eq!(response["ok"], false, "{context}: {response}");
        assert_eq!(response["error"]["code"], expect["error"], "{context}");
        return;
    }
    assert_eq!(response["ok"], true, "{context}: {response}");
    let r = &response["result"];
    let reasons: Vec<Value> = r["view"]["omissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["reason"].clone())
        .collect();
    for (key, want) in expect.as_object().unwrap() {
        let got = match key.as_str() {
            "phase" | "collecting" | "partial" | "nearLimit" | "elapsedMs" | "holdRemainingMs"
            | "missingInputs" => r["view"][key].clone(),
            "outcome" => json!(case_outcome(r)),
            "reason" | "activeAtMs" | "endedAtMs" => r["state"][key].clone(),
            "effects" => json!(
                r["effects"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|e| e["kind"].clone())
                    .collect::<Vec<_>>()
            ),
            "images" | "audio" | "events" => json!(r["state"][key].as_array().unwrap().len()),
            "regions" => json!(
                r["state"]["images"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|i| i["selection"].clone())
                    .collect::<Vec<_>>()
            ),
            "omissions" => {
                for reason in want.as_array().unwrap() {
                    assert!(
                        reasons.contains(reason),
                        "{context}: missing {reason} in {reasons:?}"
                    );
                }
                continue;
            }
            "omissionCount" => {
                assert_eq!(&json!(reasons.len()), want, "{context}: omission count");
                assert!(reasons.len() <= 128, "{context}: ledger above 128");
                continue;
            }
            "noOmissions" => {
                for reason in want.as_array().unwrap() {
                    assert!(!reasons.contains(reason), "{context}: unexpected {reason}");
                }
                continue;
            }
            "manifest" => {
                let store = r["effects"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|e| e["kind"] == "store_context")
                    .unwrap_or_else(|| panic!("{context}: no store_context"));
                let m = &store["manifest"];
                for (field, value) in want.as_object().unwrap() {
                    let actual = match field.as_str() {
                        "images" | "audio" | "events" => json!(m[field].as_array().unwrap().len()),
                        _ => m[field].clone(),
                    };
                    assert_eq!(&actual, value, "{context}: manifest.{field}");
                }
                continue;
            }
            other => panic!("{context}: unknown expectation {other}"),
        };
        assert_eq!(&got, want, "{context}: {key}");
    }
}
fn run_cutoff_case(file: &Value, schema: &Value, case: &Value) {
    let id = case["id"].as_str().unwrap();
    let mut spec = file["baseSpec"].clone();
    if let Some(Value::Object(overrides)) = case.get("spec") {
        for (k, v) in overrides {
            spec[k] = v.clone();
        }
    }
    let begun = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":spec["clockDomain"],"spec":spec}),
    );
    assert_eq!(begun["ok"], true, "{id}: {begun}");
    let mut current = begun["result"].clone();
    bind_result_to_schema(schema, &current, id);
    for (n, step) in case["steps"].as_array().unwrap().iter().enumerate() {
        let context = format!("{id} step {n}");
        let at = step["at"].as_u64().unwrap();
        let mut authority = json!({"ownerId":spec["ownerId"],"scopeDigest":spec["scopeDigest"],
            "permissionEpoch":spec["permissionEpoch"],"targets":spec["targets"],
            "audioAllowed":spec["audioAllowed"],"imagesAllowed":spec["imagesAllowed"],
            "eventsAllowed":spec["eventsAllowed"],"observedAtMs":at,"revoked":false});
        if let Some(Value::Object(overrides)) = step.get("authority") {
            for (k, v) in overrides {
                authority[k] = v.clone();
            }
        }
        let operation = match step["op"].as_str().unwrap_or("advance") {
            "advance" => "collection_advance",
            "restore" => "collection_restore",
            "prepare" => "collection_prepare_effect",
            other => panic!("{context}: op {other}"),
        };
        let mut request = json!({"schemaVersion":1,"operation":operation,"state":current["state"],
            "expectedRevision":current["state"]["revision"],"nowMs":at,
            "clockDomain":current["state"]["clockDomain"],"authority":authority});
        if operation == "collection_advance" {
            request["event"] = expand_case_value(file, &current, &step["event"]);
        }
        let response = call(request);
        if let Some(expect) = step.get("expect") {
            check_case_expect(expect, &response, &context);
        } else {
            assert_eq!(response["ok"], true, "{context}: {response}");
        }
        if response["ok"] == true {
            current = response["result"].clone();
            bind_result_to_schema(schema, &current, &context);
        }
    }
}
fn cutoff_contract() -> (Value, Value) {
    (
        serde_json::from_str(CUTOFF_CASES).unwrap(),
        serde_json::from_str(CAPTURE_SCHEMA).unwrap(),
    )
}
#[test]
fn capture_contract_cutoff_cases_run_against_the_core() {
    let (file, schema) = cutoff_contract();
    let synthetic: Vec<&Value> = file["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["execution"] == "core_synthetic")
        .collect();
    assert!(!synthetic.is_empty());
    // Every case runs; the failure lists each case that did not hold.
    let failed: Vec<String> = synthetic
        .iter()
        .filter_map(|case| {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run_cutoff_case(&file, &schema, case)
            }))
            .err()
            .map(|e| {
                let message = e
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| e.downcast_ref::<&str>().map(|s| (*s).to_owned()))
                    .unwrap_or_default();
                format!("{}: {}", case["id"], message.lines().next().unwrap_or(""))
            })
        })
        .collect();
    assert!(
        failed.is_empty(),
        "{} of {} synthetic cases failed:\n{}",
        failed.len(),
        synthetic.len(),
        failed.join("\n")
    );
}
#[test]
fn capture_contract_denominator_and_owned_requirements_are_fully_mapped() {
    let (file, _) = cutoff_contract();
    let cases = file["cases"].as_array().unwrap();
    let mut ids: Vec<&str> = cases.iter().map(|c| c["id"].as_str().unwrap()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), cases.len(), "duplicate case id");
    for denominator in file["denominator"].as_array().unwrap() {
        assert!(
            cases.iter().any(|c| c["execution"] == "core_synthetic"
                && c["denominator"].as_array().unwrap().contains(denominator)),
            "{denominator} has no synthetic Core case"
        );
        // Real OS input is either NOT_RUN on a hackathon host or moved to GTM.
        assert!(
            cases.iter().any(|c| c["execution"] != "core_synthetic"
                && c["denominator"].as_array().unwrap().contains(denominator)),
            "{denominator} has no real-input disposition"
        );
    }
    let hosts = file["hosts"].as_array().unwrap();
    let deferred_hosts = file["gtmDeferredHosts"].as_array().unwrap();
    assert_eq!(
        hosts,
        &vec![
            json!("ios"),
            json!("android"),
            json!("chrome"),
            json!("chrome_extension")
        ]
    );
    assert_eq!(deferred_hosts, &vec![json!("macos"), json!("windows")]);
    for case in cases {
        let id = &case["id"];
        let execution = case["execution"].as_str().unwrap();
        let not_run = execution == "NOT_RUN";
        let deferred = execution == "GTM_DEFERRED";
        assert!(
            not_run || deferred || execution == "core_synthetic",
            "{id}: {execution}"
        );
        for key in ["hosts", "reason"] {
            assert_eq!(case.get(key).is_some(), not_run, "{id}: {key}");
        }
        assert_eq!(case.get("requires").is_some(), not_run || deferred, "{id}");
        assert_eq!(case.get("steps").is_none(), not_run || deferred, "{id}");
        if deferred {
            assert!(case.get("gtmDeferred").is_some(), "{id}: GTM reason");
        }
        if let Some(h) = case.get("hosts") {
            assert!(
                h.as_array().unwrap().iter().all(|x| hosts.contains(x)),
                "{id}: NOT_RUN only on hackathon hosts"
            );
        }
        if let Some(g) = case.get("gtmDeferred") {
            assert!(
                g["hosts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|x| deferred_hosts.contains(x))
                    && !g["reason"].as_str().unwrap().is_empty(),
                "{id}: GTM rows name only deferred hosts with a reason"
            );
        }
    }
    let map: Value = serde_json::from_str(REQUIREMENTS).unwrap();
    let mut owned: Vec<String> = map["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["ownerTask"] == "M3-01")
        .map(|r| r["id"].as_str().unwrap().to_owned())
        .collect();
    owned.sort();
    let mut referenced: Vec<String> = cases
        .iter()
        .flat_map(|c| c["requirements"].as_array().unwrap())
        .map(|r| r.as_str().unwrap().to_owned())
        .collect();
    referenced.sort();
    referenced.dedup();
    assert!(!owned.is_empty(), "requirements map assigns rows to M3-01");
    assert_eq!(referenced, owned, "cases must cover exactly the M3-01 rows");
}
#[test]
fn capture_schema_stop_reasons_are_the_core_abort_reasons() {
    let (_, schema) = cutoff_contract();
    let a = request_frame(&active(), 2200);
    for reason in schema_enum(&schema, "stopReason") {
        let closed = send(
            &a,
            2400,
            json!({"type":"abort","reason":reason,"observedAtMs":2300}),
        );
        assert_eq!(closed["view"]["collecting"], false, "{reason}");
        assert_eq!(closed["state"]["reason"], reason.as_str());
        assert_eq!(closed["state"]["endedAtMs"], 2300, "{reason}");
        assert!(schema_enum(&schema, "endReason").contains(&reason));
    }
    let unknown = call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":a["state"],"expectedRevision":a["state"]["revision"],"nowMs":2400,"clockDomain":"host-monotonic","authority":authority(2400),"event":{"type":"abort","reason":"paused_forever"}}),
    );
    assert_eq!(unknown["error"]["code"], "invalid_json");
    // The other direction: a Core reason missing from the schema fails here.
    let core = serde_variants::<memoed_core::collection::AcquisitionStop>();
    let mut documented = schema_enum(&schema, "stopReason");
    documented.sort();
    assert_eq!(
        core, documented,
        "schema stopReason must equal the Core variants"
    );
}
/// serde names every variant of a unit enum when it rejects an unknown one.
fn serde_variants<T: serde::de::DeserializeOwned>() -> Vec<String> {
    let error = serde_json::from_value::<T>(json!("not-a-variant"))
        .err()
        .expect("unknown variant must fail")
        .to_string();
    let expected = error
        .split_once("expected one of ")
        .unwrap_or_else(|| panic!("{error}"))
        .1;
    let mut variants: Vec<String> = expected
        .split(", ")
        .map(|v| {
            v.split(" at line")
                .next()
                .unwrap()
                .trim_matches('`')
                .to_owned()
        })
        .collect();
    variants.sort();
    variants
}
#[test]
fn capture_schema_reason_and_phase_enums_equal_the_core_catalogues() {
    let (_, schema) = cutoff_contract();
    let sorted = |v: &[&str]| {
        let mut v: Vec<String> = v.iter().map(|s| (*s).to_owned()).collect();
        v.sort();
        v
    };
    let mut end = schema_enum(&schema, "endReason");
    end.sort();
    assert_eq!(
        end,
        sorted(&memoed_core::collection::COLLECTION_END_REASONS)
    );
    let mut omission = schema_enum(&schema, "omissionReason");
    omission.sort();
    assert_eq!(
        omission,
        sorted(&memoed_core::collection::COLLECTION_OMISSION_REASONS)
    );
    let mut phase = schema_enum(&schema, "phase");
    phase.sort();
    assert_eq!(
        phase,
        serde_variants::<memoed_core::collection::CollectionPhase>()
    );
}

#[test]
fn an_observed_time_beyond_the_f64_range_is_invalid_json_and_the_stop_must_be_resent_without_it() {
    let a = active();
    let prefix = format!(
        r#"{{"schemaVersion":1,"operation":"collection_advance","state":{},"expectedRevision":{},"nowMs":2500,"clockDomain":"host-monotonic","authority":{},"event":"#,
        a["state"],
        a["state"]["revision"],
        authority(2500)
    );
    let raw = format!(r#"{prefix}{{"type":"release","observedAtMs":1e999}}}}"#);
    let refused: Value = serde_json::from_slice(&process_json(raw.as_bytes())).unwrap();
    assert_eq!(refused["error"]["code"], "invalid_json", "{refused}");
    // The documented host recovery: resend the same stop without the field.
    let resent = format!(r#"{prefix}{{"type":"release"}}}}"#);
    let closed: Value = serde_json::from_slice(&process_json(resent.as_bytes())).unwrap();
    assert_eq!(closed["result"]["state"]["reason"], "released", "{closed}");
    assert_eq!(closed["result"]["state"]["endedAtMs"], 2500);
    // The largest finite f64 is still a number: discarded, and the stop applies.
    let finite = format!(r#"{prefix}{{"type":"release","observedAtMs":1.7976931348623157e308}}}}"#);
    let discarded: Value = serde_json::from_slice(&process_json(finite.as_bytes())).unwrap();
    assert_eq!(
        discarded["result"]["state"]["endedAtMs"], 2500,
        "{discarded}"
    );
}
#[test]
fn a_restored_state_with_a_forged_or_missing_end_reason_fails_closed() {
    let restore = |state: &Value| {
        call(
            json!({"schemaVersion":1,"operation":"collection_restore","state":state,"expectedRevision":state["revision"],"nowMs":5000,"clockDomain":"host-monotonic","authority":authority(5000)}),
        )
    };
    let closed = send(&active(), 2500, json!({"type":"release"}));
    assert_eq!(restore(&closed["state"])["ok"], true);
    let mut forged = closed["state"].clone();
    forged["reason"] = json!("totally_made_up");
    assert_eq!(restore(&forged)["error"]["code"], "invalid_state");
    let mut missing = closed["state"].clone();
    missing["reason"] = Value::Null;
    assert_eq!(restore(&missing)["error"]["code"], "invalid_state");
    let mut open = active()["state"].clone();
    open["reason"] = json!("released");
    assert_eq!(restore(&open)["error"]["code"], "invalid_state");
    let mut dismissed = send(&begin(), 1500, json!({"type":"release"}))["state"].clone();
    assert_eq!(restore(&dismissed)["ok"], true);
    dismissed["reason"] = Value::Null;
    assert_eq!(restore(&dismissed)["error"]["code"], "invalid_state");
}
