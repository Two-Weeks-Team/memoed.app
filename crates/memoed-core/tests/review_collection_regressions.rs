//! Regressions for the independent review findings C1–C9 (synthetic data only).
//! ContextSet manifests keep every admitted image/audio/event and every
//! mandatory omission; Record tombstones keep no generated or user payload.
use memoed_core::{MAX_OUTPUT_BYTES, process_json};
use serde_json::{Value, json};

fn call(v: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&v).unwrap())).unwrap()
}
fn spec() -> Value {
    json!({"runId":"collect-1","ownerId":"synthetic-owner","clockDomain":"host-monotonic","pressedAtMs":1000,
        "stopAtMs":200000,"scopeDigest":"capture-scope-1","permissionEpoch":1,"targets":["window-a"],
        "audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true})
}
fn authority(now: u64) -> Value {
    json!({"ownerId":"synthetic-owner","scopeDigest":"capture-scope-1","permissionEpoch":1,"targets":["window-a"],
        "audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true,"observedAtMs":now,"revoked":false})
}
fn begin() -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":"host-monotonic","spec":spec()}),
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn try_send(s: &Value, now: u64, event: Value) -> Value {
    call(
        json!({"schemaVersion":1,"operation":"collection_advance","state":s["state"],
        "expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":"host-monotonic",
        "authority":authority(now),"event":event}),
    )
}
fn send(s: &Value, now: u64, event: Value) -> Value {
    let r = try_send(s, now, event);
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn restore(s: &Value, now: u64) -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_restore","state":s["state"],
        "expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":"host-monotonic","authority":authority(now)}),
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn prepare(s: &Value, now: u64) -> Value {
    let r = call(
        json!({"schemaVersion":1,"operation":"collection_prepare_effect","state":s["state"],
        "expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":"host-monotonic","authority":authority(now)}),
    );
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}
fn completed(s: &Value, now: u64, id: &Value, ok: bool, receipt: &str) -> Value {
    try_send(
        s,
        now,
        json!({"type":"command_completed","effectId":id,"success":ok,"receiptId":receipt}),
    )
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
fn input_event(
    now: u64,
    event_id: &str,
    gesture: &str,
    action: &str,
    routing: &str,
    x: i64,
) -> Value {
    json!({"type":"input_observed","input":{"eventId":event_id,"gestureId":gesture,"action":action,"routing":routing,
        "targetId":"window-a","x":x,"y":x,"coordinateSpace":"display-1","timing":{"rawClockDomain":"os-event-clock",
        "rawTicks":"98765","rawUnit":"ticks","mappingId":"verified-input-map","mappedClockDomain":"host-monotonic",
        "verified":true,"lowerMs":now,"upperMs":now}}})
}
fn input(
    s: &Value,
    now: u64,
    event_id: &str,
    gesture: &str,
    action: &str,
    routing: &str,
    x: i64,
) -> Value {
    try_send(
        s,
        now,
        input_event(now, event_id, gesture, action, routing, x),
    )
}
/// Release and drain into Finalizing with one StoreContext pending.
fn finalizing() -> Value {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let f = completed(&closed, 2600, &closed["effect"]["id"], true, "drained");
    assert_eq!(f["ok"], true, "{f}");
    assert_eq!(f["result"]["view"]["phase"], "finalizing");
    f["result"].clone()
}
fn omission_reasons(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|o| o["reason"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn c1_a_late_successful_store_after_restore_is_reconciled() {
    // Budget left: the single in-flight store landed while the app crashed.
    let f = finalizing();
    let first = f["effect"]["id"].clone();
    let rec = restore(&f, 5000);
    assert_eq!(rec["view"]["phase"], "save_failed");
    let late = completed(&rec, 5100, &first, true, "store-committed-1");
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["view"]["phase"], "saved");
    assert_eq!(late["result"]["state"]["storeReceipt"], "store-committed-1");
    assert!(late["result"]["effect"].is_null());

    // Budget exhausted: the third attempt landed during the crash.
    let mut a = finalizing();
    for i in 0..2u64 {
        a = completed(&a, 2700 + i * 2, &a["effect"]["id"], false, "")["result"].clone();
        a = send(&a, 2701 + i * 2, json!({"type":"retry_save"}));
    }
    let third = a["effect"]["id"].clone();
    let rec = restore(&a, 5000);
    assert_eq!(rec["view"]["reason"], "save_retry_budget_exhausted");
    let late = completed(&rec, 5100, &third, true, "store-committed-3");
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["view"]["phase"], "saved");

    // A confirmed failure of the unknown attempt keeps the explicit retry path.
    let f = finalizing();
    let first = f["effect"]["id"].clone();
    let rec = restore(&f, 5000);
    let failed = completed(&rec, 5100, &first, false, "");
    assert_eq!(failed["ok"], true, "{failed}");
    assert_eq!(failed["result"]["view"]["phase"], "save_failed");
    assert_eq!(failed["result"]["view"]["canRetrySave"], true);
}

#[test]
fn c2_mandatory_omissions_survive_many_post_release_inputs() {
    let a = active();
    let req = send(
        &a,
        2200,
        json!({"type":"request_frame","targetId":"window-a"}),
    );
    let frame_id = req["effect"]["id"].clone();
    let down = input(&req, 2300, "e-down", "g1", "down", "pass_through", 10);
    assert_eq!(down["ok"], true, "{down}");
    let closed = send(&down["result"], 2500, json!({"type":"release"}));
    let stop_id = closed["effect"]["id"].clone();
    let mut s = closed;
    for i in 0..130u64 {
        let r = input(
            &s,
            2501 + i,
            &format!("mv-{i}"),
            "g1",
            "move",
            "pass_through",
            11 + i as i64,
        );
        assert_eq!(r["ok"], true, "{r}");
        s = r["result"].clone();
    }
    let stopped = completed(&s, 2700, &stop_id, true, "stopped")["result"].clone();
    let sealed = send(&stopped, 4800, json!({"type":"tick"}));
    let m = &sealed["effect"]["manifest"];
    let reasons = omission_reasons(&m["omissions"]);
    assert!(
        reasons.contains(&"frame_outcome_unknown".into()),
        "{reasons:?}"
    );
    assert!(
        reasons.contains(&"audio_without_samples".into()),
        "{reasons:?}"
    );
    assert!(
        reasons.contains(&"gesture_interrupted".into()),
        "{reasons:?}"
    );
    assert!(
        reasons.contains(&"input_after_acquisition".into()),
        "{reasons:?}"
    );
    assert!(
        m["omissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["inputId"] == frame_id)
    );
}

#[test]
fn c3_a_deleted_record_tombstone_keeps_no_generated_or_user_payload() {
    let rec = call(json!({"schemaVersion":1,"operation":"create","original":{"id":"o1","kind":"note","capturedAt":"2026-11-01T00:00:00Z"}}))["result"].clone();
    let i = call(json!({"schemaVersion":1,"operation":"apply","record":rec,"originalId":"o1","expectedRevision":1,
        "event":{"type":"interpret","placeId":"gangmun","sdk":"sdk-x","model":"model-y","observedAt":"2026-11-02T00:00:00Z"}}))["result"].clone();
    let v = call(json!({"schemaVersion":1,"operation":"apply","record":i,"originalId":"o1","expectedRevision":2,
        "event":{"type":"confirm_visit","placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-03T00:00:00Z"}}))["result"].clone();
    let c = call(json!({"schemaVersion":1,"operation":"apply","record":v,"originalId":"o1","expectedRevision":3,
        "event":{"type":"correct_place","placeId":"sokcho","correctedAt":"2026-11-04T00:00:00Z"}}))["result"].clone();
    let d = call(
        json!({"schemaVersion":1,"operation":"apply","record":c,"originalId":"o1","expectedRevision":4,"event":{"type":"delete"}}),
    );
    assert_eq!(d["ok"], true, "{d}");
    let t = &d["result"];
    assert_eq!(t["deleted"], true);
    assert_eq!(t["revision"], 5);
    assert_eq!(t["original"]["id"], "o1");
    for field in ["interpretation", "correction", "visit", "content"] {
        assert!(t[field].is_null(), "{field} survived deletion: {t}");
    }
    let text = t.to_string();
    for private in [
        "gangmun",
        "sokcho",
        "sdk-x",
        "model-y",
        "2026-11-01\"",
        "2026-11-04",
    ] {
        assert!(
            !text.contains(private),
            "{private} survived deletion: {text}"
        );
    }
}

#[test]
fn c4_an_old_store_success_after_retry_settles_every_attempt() {
    let f = finalizing();
    let first = f["effect"]["id"].clone();
    let rec = restore(&f, 5000);
    let retry = send(&rec, 5100, json!({"type":"retry_save"}));
    let second = retry["effect"]["id"].clone();
    assert_eq!(retry["view"]["phase"], "finalizing");
    let saved = completed(&retry, 5200, &first, true, "store-1");
    assert_eq!(saved["ok"], true, "{saved}");
    let saved = saved["result"].clone();
    assert_eq!(saved["view"]["phase"], "saved");
    assert!(saved["effect"].is_null(), "{}", saved["effect"]);
    assert_eq!(saved["effects"], json!([]));
    assert!(prepare(&saved, 5300)["effect"].is_null());
    // The superseded idempotent attempt may still report; it changes nothing.
    for ok in [true, false] {
        let late = completed(&saved, 5300, &second, ok, if ok { "store-1" } else { "" });
        assert_eq!(late["ok"], true, "{late}");
        assert_eq!(late["result"]["view"]["phase"], "saved");
        assert_eq!(late["result"]["state"]["storeReceipt"], "store-1");
    }
    // An old attempt failing while the retry is in flight does not abandon it.
    let f = finalizing();
    let first = f["effect"]["id"].clone();
    let retry = send(&restore(&f, 5000), 5100, json!({"type":"retry_save"}));
    let old_failed = completed(&retry, 5200, &first, false, "");
    assert_eq!(old_failed["ok"], true, "{old_failed}");
    assert_eq!(old_failed["result"]["view"]["phase"], "finalizing");
    assert_eq!(old_failed["result"]["effect"]["id"], retry["effect"]["id"]);
}

#[test]
fn c5_events_without_payload_reject_unknown_fields() {
    let a = active();
    for event in [
        json!({"type":"release","reason":"locked"}),
        json!({"type":"tick","nowMs":999999}),
        json!({"type":"cancel","bogus":true}),
        json!({"type":"retry_save","attempt":4}),
        json!({"type":"retry_stop","attempt":6}),
    ] {
        let r = try_send(&a, 2500, event.clone());
        assert_eq!(r["error"]["code"], "invalid_json", "{event} -> {r}");
    }
    for event in ["release", "tick", "cancel"] {
        let r = try_send(&a, 2500, json!({"type":event}));
        assert_eq!(r["ok"], true, "{event} -> {r}");
    }
}

#[test]
fn c6_a_gesture_started_before_activation_is_omitted_not_an_error() {
    let b = begin();
    let d = input(&b, 1500, "pre-down", "g0", "down", "pass_through", 5);
    assert_eq!(d["ok"], true, "{d}");
    assert_eq!(
        omission_reasons(&d["result"]["state"]["omissions"]),
        vec!["input_before_acquisition".to_owned()]
    );
    let a = send(&d["result"], 2000, json!({"type":"tick"}));
    let a = completed(&a, 2001, &a["effect"]["id"], true, "started")["result"].clone();
    let mv = input(&a, 2100, "pre-move", "g0", "move", "pass_through", 6);
    assert_eq!(mv["ok"], true, "{mv}");
    let up = input(&mv["result"], 2101, "pre-up", "g0", "up", "pass_through", 6);
    assert_eq!(up["ok"], true, "{up}");
    let s = &up["result"]["state"];
    assert_eq!(s["events"], json!([]));
    // One omission per pre-activation gesture, not one per input.
    let reasons = omission_reasons(&s["omissions"]);
    assert_eq!(
        reasons,
        vec![
            "input_before_acquisition".to_owned(),
            "gesture_outside_acquisition".to_owned()
        ]
    );
    // A new gesture is admitted normally afterwards.
    let down = input(
        &up["result"],
        2200,
        "new-down",
        "g1",
        "down",
        "pass_through",
        1,
    );
    assert_eq!(down["ok"], true, "{down}");
    // A move/up for a different gesture while one is active is still invalid.
    let other = input(&down["result"], 2201, "x-up", "g9", "up", "pass_through", 1);
    assert_eq!(other["error"]["code"], "invalid_state", "{other}");
}

#[test]
fn c7_pointer_moves_are_not_persisted_or_counted_against_the_event_cap() {
    let a = active();
    let mut s = input(&a, 2100, "d0", "g1", "down", "pass_through", 0)["result"].clone();
    for i in 0..300u64 {
        let r = input(
            &s,
            2101 + i,
            &format!("m{i}"),
            "g1",
            "move",
            "pass_through",
            1 + i as i64,
        );
        assert_eq!(r["ok"], true, "{r}");
        s = r["result"].clone();
    }
    let up = input(&s, 2500, "u0", "g1", "up", "pass_through", 301);
    assert_eq!(up["ok"], true, "{up}");
    let st = &up["result"]["state"];
    let ids = st["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["eventId"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, vec!["d0", "u0"]);
    assert_eq!(up["result"]["view"]["phase"], "active");
    assert_eq!(st["admissions"].as_object().unwrap().len(), 2);
    // A move for an unknown gesture during an active gesture is still invalid.
    let bad = input(&s, 2400, "mx", "g7", "move", "pass_through", 1);
    assert_eq!(bad["error"]["code"], "invalid_state", "{bad}");
    // Region selection still uses its down/up coordinates.
    let r = send(
        &up["result"],
        2600,
        json!({"type":"set_region_mode","enabled":true}),
    );
    let r = input(&r, 2601, "rd", "g2", "down", "region_selection", 10)["result"].clone();
    let r = input(&r, 2602, "rm", "g2", "move", "region_selection", 15)["result"].clone();
    let r = input(&r, 2603, "ru", "g2", "up", "region_selection", 30);
    assert_eq!(r["result"]["effect"]["kind"], "capture_frame", "{r}");
    assert_eq!(r["result"]["effect"]["region"]["width"], 20);
}

fn note_record() -> Value {
    call(json!({"schemaVersion":1,"operation":"create","original":{"id":"n1","kind":"note","capturedAt":"2026-11-01T00:00:00Z"}}))["result"].clone()
}
fn original_text(revision: u64, text: &str) -> Value {
    call(json!({"schemaVersion":1,"operation":"text_content","sourceKind":"note","contentRevision":revision,
        "purpose":"own_record","text":text}))["result"]["content"]
        .clone()
}
fn correction(
    original: &Value,
    content_revision: u64,
    base: u64,
    correction_revision: u64,
) -> Value {
    json!({"purpose":"own_record","schemaVersion":1,"contentRevision":content_revision,
        "originalSha256":original["originalSha256"],"body":"hello there","method":"user_correction",
        "methodVersion":"user-text-v1","anchor":{"kind":"user_correction","correctionRevision":correction_revision,
        "baseContentRevision":base,"originalAnchor":original["anchor"]}})
}
fn store(record: &Value, content: Value) -> Value {
    call(
        json!({"schemaVersion":1,"operation":"apply","record":record,"originalId":"n1",
        "expectedRevision":record["revision"],"event":{"type":"store_content","content":content}}),
    )
}

#[test]
fn c8_a_user_correction_names_the_content_revision_it_corrects() {
    let original = original_text(1, "hello world");
    let v1 = store(&note_record(), original.clone());
    assert_eq!(v1["ok"], true, "{v1}");
    let v1 = v1["result"].clone();
    // A correction keeps the corrected content revision (original/correction split).
    let c1 = store(&v1, correction(&original, 1, 1, 1));
    assert_eq!(c1["ok"], true, "{c1}");
    let c1 = c1["result"].clone();
    assert_eq!(c1["content"]["contentRevision"], 1);
    assert_eq!(c1["content"]["anchor"]["baseContentRevision"], 1);
    // The former self-referential form (2/2) and a stale base are rejected.
    assert_eq!(store(&v1, correction(&original, 2, 2, 1))["ok"], false);
    assert_eq!(store(&v1, correction(&original, 2, 1, 1))["ok"], false);
    // A later correction advances only its correction revision.
    let c2 = store(&c1, correction(&original, 1, 1, 2));
    assert_eq!(c2["ok"], true, "{c2}");
    assert_eq!(store(&c1, correction(&original, 1, 1, 1))["ok"], false);
    // The correction must point at the same original bytes and anchor.
    let mut foreign = correction(&original, 1, 1, 2);
    foreign["originalSha256"] = json!("a".repeat(64));
    assert_eq!(store(&c1, foreign)["ok"], false);
    let mut moved = correction(&original, 1, 1, 2);
    moved["anchor"]["originalAnchor"]["endByte"] = json!(5);
    assert_eq!(store(&c1, moved)["ok"], false);
    // A correction needs stored content to correct.
    assert_eq!(
        store(&note_record(), correction(&original, 1, 1, 1))["ok"],
        false
    );
    // A new original text still advances the content revision and resets.
    let v2 = store(&c2["result"], original_text(2, "hello again"));
    assert_eq!(v2["ok"], true, "{v2}");
    assert_eq!(v2["result"]["content"]["contentRevision"], 2);
}

#[test]
fn c9_omission_ids_are_bounded_public_identifiers() {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let emoji = "\u{1F600}".repeat(128);
    let late = input(&closed, 2501, &emoji, "g1", "down", "pass_through", 0);
    assert_eq!(late["error"]["code"], "invalid_field", "{late}");
    let late = input(&closed, 2501, "e1", &emoji, "down", "pass_through", 0);
    assert_eq!(late["error"]["code"], "invalid_field", "{late}");
    // Asset ids recorded as omissions are validated before they are kept.
    let a = active();
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let bad = try_send(
        &a,
        2100,
        json!({"type":"audio_received","startEffectId":start,"asset":{"assetId":emoji,
        "handle":"h","sha256":"a".repeat(64),"bytes":1,"mimeType":"audio/wav","timing":{"rawClockDomain":"r",
        "rawTicks":"1","rawUnit":"ticks","mappingId":"m","mappedClockDomain":"host-monotonic","verified":true,
        "lowerMs":1,"upperMs":2}}}),
    );
    assert_eq!(bad["error"]["code"], "invalid_field", "{bad}");
}

struct Maximal {
    events: usize,
    end_reason: Value,
    omissions: Vec<String>,
    manifest_bytes: usize,
    max_in: usize,
    max_out: usize,
}
/// Fills a ContextSet with identifiers of `len` ASCII bytes (≤128): 19 images,
/// 20 failed frame requests, 11 audio chunks, an unresolved frame at close, up
/// to 100 down/up gestures and 200 post-release gestures, then carries it
/// through three StoreContext attempts while recording request/response sizes.
fn maximal(len: usize) -> Maximal {
    let l = |p: &str| format!("{p}{}", "x".repeat(len - p.len()));
    let dom = l("clk-");
    let targets: Vec<String> = (0..20).map(|i| l(&format!("t{i}-"))).collect();
    let spec = json!({"runId":l("run-"),"ownerId":l("own-"),"clockDomain":dom,"pressedAtMs":1000,"stopAtMs":200000,
        "scopeDigest":l("scp-"),"permissionEpoch":1,"targets":targets,"audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true});
    let auth = |now: u64| {
        json!({"ownerId":l("own-"),"scopeDigest":l("scp-"),"permissionEpoch":1,"targets":targets,
        "audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true,"observedAtMs":now,"revoked":false})
    };
    let max_out = std::cell::Cell::new(0usize);
    let max_in = std::cell::Cell::new(0usize);
    let step = |s: &Value, now: u64, ev: Value| -> Value {
        let req = serde_json::to_vec(&json!({"schemaVersion":1,"operation":"collection_advance","state":s["state"],
            "expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":dom,"authority":auth(now),"event":ev}))
        .unwrap();
        max_in.set(max_in.get().max(req.len()));
        let out = process_json(&req);
        max_out.set(max_out.get().max(out.len()));
        let v: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(
            v["ok"],
            true,
            "in={} out={} {}",
            req.len(),
            out.len(),
            &String::from_utf8_lossy(&out)[..out.len().min(160)]
        );
        v["result"].clone()
    };
    let b = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":dom,"spec":spec}),
    )["result"]
        .clone();
    let a = step(&b, 2000, json!({"type":"tick"}));
    let start_id = a["effect"]["id"].clone();
    let mut s = step(
        &a,
        2001,
        json!({"type":"command_completed","effectId":start_id,"success":true,"receiptId":l("rcp-")}),
    );
    let timing = |lo: u64, hi: u64| {
        json!({"rawClockDomain":l("raw-"),"rawTicks":"1".repeat(32),"rawUnit":"ticks",
        "mappingId":l("map-"),"mappedClockDomain":dom,"verified":true,"lowerMs":lo,"upperMs":hi})
    };
    let asset = |id: String, lo: u64, hi: u64, mime: &str| {
        json!({"assetId":id,"handle":l("h-"),"sha256":"a".repeat(64),
        "bytes":1024,"mimeType":mime,"timing":timing(lo,hi)})
    };
    let mut now = 2002u64;
    for i in 0..19 {
        s = step(
            &s,
            now,
            json!({"type":"request_frame","targetId":targets[i % 20]}),
        );
        let id = s["effect"]["id"].clone();
        now += 1;
        s = step(
            &s,
            now,
            json!({"type":"frame_received","effectId":id,"asset":asset(l(&format!("img{i}-")), now - 1, now, "image/png")}),
        );
        now += 1;
    }
    for _ in 0..20 {
        s = step(
            &s,
            now,
            json!({"type":"request_frame","targetId":targets[1]}),
        );
        let id = s["effect"]["id"].clone();
        now += 1;
        s = step(
            &s,
            now,
            json!({"type":"effect_failed","effectId":id,"error":"unavailable"}),
        );
        now += 1;
    }
    for i in 0..11u64 {
        let lo = 3000 + i * 9000;
        let hi = lo + 8999;
        now = now.max(hi + 1);
        s = step(
            &s,
            now,
            json!({"type":"audio_received","startEffectId":start_id,"asset":asset(l(&format!("aud{i}-")), lo, hi, "audio/wav")}),
        );
    }
    s = step(
        &s,
        now,
        json!({"type":"request_frame","targetId":targets[19]}),
    );
    'gestures: for i in 0..100u64 {
        for action in ["down", "up"] {
            if s["view"]["phase"] != "active" {
                break 'gestures;
            }
            now += 1;
            s = step(
                &s,
                now,
                json!({"type":"input_observed","input":{"eventId":l(&format!("ev{i}{action}-")),
                "gestureId":l(&format!("g{i}-")),"action":action,"routing":"pass_through","targetId":targets[0],
                "x":-999_999_999_999i64,"y":-999_999_999_999i64,"coordinateSpace":l("cs-"),"timing":timing(now, now)}}),
            );
        }
    }
    assert_eq!(s["view"]["phase"], "acquisition_ended");
    let events = s["state"]["events"].as_array().unwrap().len();
    let end_reason = s["state"]["reason"].clone();
    for i in 0..200u64 {
        now += 1;
        s = step(
            &s,
            now,
            json!({"type":"input_observed","input":{"eventId":l(&format!("late{i}-")),
            "gestureId":l(&format!("lg{i}-")),"action":"down","routing":"pass_through","targetId":"z",
            "x":0,"y":0,"coordinateSpace":"z","timing":timing(now, now)}}),
        );
    }
    let stop = s["effect"]["id"].clone();
    now += 1;
    s = step(
        &s,
        now,
        json!({"type":"command_completed","effectId":stop,"success":true,"receiptId":l("rcp-")}),
    );
    now += 3000;
    s = step(&s, now, json!({"type":"tick"}));
    assert_eq!(s["view"]["phase"], "finalizing");
    let omissions = omission_reasons(&s["effect"]["manifest"]["omissions"]);
    let manifest_bytes = s["effect"]["manifestJson"].as_str().unwrap().len();
    for _ in 0..2 {
        now += 1;
        let id = s["effect"]["id"].clone();
        s = step(
            &s,
            now,
            json!({"type":"command_completed","effectId":id,"success":false,"receiptId":""}),
        );
        now += 1;
        s = step(&s, now, json!({"type":"retry_save"}));
    }
    assert_eq!(s["view"]["phase"], "finalizing");
    Maximal {
        events,
        end_reason,
        omissions,
        manifest_bytes,
        max_in: max_in.get(),
        max_out: max_out.get(),
    }
}

/// Largest identifiers the public limits admit: the manifest bound ends
/// acquisition before any response can exceed the 4 MiB transport, and every
/// mandatory omission is kept.
#[test]
fn c9_a_maximal_valid_context_set_fits_every_response() {
    let m = maximal(128);
    println!(
        "C9 len=128: events={} end={} omissions={} manifestJson={} max_in={} max_out={} limit={MAX_OUTPUT_BYTES}",
        m.events,
        m.end_reason,
        m.omissions.len(),
        m.manifest_bytes,
        m.max_in,
        m.max_out
    );
    // 120 ordinary omissions (8 slots stay reserved) + the unknown frame.
    assert_eq!(m.omissions.len(), 121, "{:?}", m.omissions);
    assert!(m.omissions.contains(&"frame_outcome_unknown".into()));
    assert!(m.manifest_bytes <= 256 * 1024, "{}", m.manifest_bytes);
    assert!(m.max_out + 64 * 1024 <= MAX_OUTPUT_BYTES, "{}", m.max_out);
    assert!(m.max_in + 64 * 1024 <= MAX_OUTPUT_BYTES, "{}", m.max_in);
}

/// Ordinary 36-byte identifiers (UUID length) reach the product event cap of
/// 200 before the internal manifest bound.
#[test]
fn c9_ordinary_identifiers_keep_the_full_event_cap() {
    let m = maximal(36);
    println!(
        "C9 len=36: events={} end={} omissions={} manifestJson={} max_in={} max_out={}",
        m.events,
        m.end_reason,
        m.omissions.len(),
        m.manifest_bytes,
        m.max_in,
        m.max_out
    );
    assert_eq!(m.events, 200);
    assert_eq!(m.end_reason, "event_count_cap");
    assert!(m.max_out + 64 * 1024 <= MAX_OUTPUT_BYTES, "{}", m.max_out);
}

// ---- 64d43ff review regressions (collection C1–C4) ----
fn audio_asset(id: &str, lower: u64, upper: u64) -> Value {
    json!({"assetId":id,"handle":"h1","sha256":"a".repeat(64),"bytes":1000,"mimeType":"audio/wav",
        "timing":{"rawClockDomain":"mic","rawTicks":"123","rawUnit":"ticks","mappingId":"m1","mappedClockDomain":"host-monotonic",
        "verified":true,"lowerMs":lower,"upperMs":upper}})
}

#[test]
fn review_c1_superseded_stop_outcomes_are_facts_not_errors() {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let stop1 = closed["effect"]["id"].clone();
    let rec = restore(&closed, 2550);
    let stop2 = rec["effect"]["id"].clone();
    assert_ne!(stop1, stop2);
    // stop2 confirms the end; stop1's late success or failure changes nothing.
    let after2 = completed(&rec, 2600, &stop2, true, "os-stopped-2");
    assert_eq!(after2["ok"], true, "{after2}");
    let after2 = after2["result"].clone();
    assert_eq!(after2["view"]["phase"], "finalizing");
    for ok in [true, false] {
        let late = completed(
            &after2,
            2610,
            &stop1,
            ok,
            if ok { "os-stopped-1" } else { "" },
        );
        assert_eq!(late["ok"], true, "{late}");
        assert_eq!(late["result"]["view"]["phase"], "finalizing");
        assert_eq!(
            late["result"]["effect"], after2["effect"],
            "sealed Store intent unchanged"
        );
        assert_eq!(
            late["result"]["state"]["omissions"],
            after2["state"]["omissions"]
        );
    }
    // stop1 confirms first; stop2's late outcome changes nothing.
    let after1 = completed(&rec, 2600, &stop1, true, "os-stopped-1")["result"].clone();
    assert_eq!(after1["view"]["phase"], "finalizing");
    let late = completed(&after1, 2610, &stop2, true, "os-stopped-2");
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["effect"], after1["effect"]);
    // stop1 failing while the newer stop2 is outstanding keeps waiting for stop2.
    let f1 = completed(&rec, 2600, &stop1, false, "")["result"].clone();
    assert_eq!(f1["view"]["phase"], "acquisition_ended");
    assert_eq!(f1["view"]["canRetryStop"], false);
    let ok2 = completed(&f1, 2700, &stop2, true, "os-stopped-2")["result"].clone();
    assert_eq!(ok2["view"]["phase"], "finalizing");
    // The newest stop failing is still a cleanup failure with an explicit retry.
    let f2 = completed(&rec, 2600, &stop2, false, "")["result"].clone();
    assert_eq!(f2["view"]["phase"], "cleanup_failed");
    assert_eq!(f2["view"]["canRetryStop"], true);
    // After save a late stop outcome remains a no-op.
    let saved =
        completed(&after2, 2700, &after2["effect"]["id"], true, "store-1")["result"].clone();
    assert_eq!(saved["view"]["phase"], "saved");
    let late = completed(&saved, 2800, &stop1, true, "os-stopped-1");
    assert_eq!(late["ok"], true, "{late}");
    assert_eq!(late["result"]["view"]["phase"], "saved");
    assert_eq!(
        late["result"]["state"]["storeReceipt"],
        saved["state"]["storeReceipt"]
    );
}

#[test]
fn review_c3_failed_store_attempts_do_not_mark_a_complete_saved_set_partial() {
    let a = active();
    let start = a["state"]["outbox"][0]["effect"]["id"].clone();
    let a = send(
        &a,
        2450,
        json!({"type":"audio_received","startEffectId":start,"asset":audio_asset("aud-1",2100,2400)}),
    );
    let closed = send(&a, 2500, json!({"type":"release"}));
    let f = completed(&closed, 2600, &closed["effect"]["id"], true, "stopped")["result"].clone();
    assert_eq!(f["view"]["partial"], false, "{}", f["view"]);
    let first = f["effect"]["id"].clone();
    let failed = send(
        &f,
        2700,
        json!({"type":"effect_failed","effectId":first,"error":"unavailable"}),
    );
    assert_eq!(failed["view"]["phase"], "save_failed");
    let retry = send(&failed, 2800, json!({"type":"retry_save"}));
    let saved = completed(&retry, 2900, &retry["effect"]["id"], true, "stored")["result"].clone();
    assert_eq!(saved["view"]["phase"], "saved");
    assert_eq!(saved["view"]["partial"], false, "{}", saved["view"]);
    assert!(omission_reasons(&saved["view"]["omissions"]).is_empty());
    // Repeated late failures of the superseded attempt add nothing.
    let mut s = saved.clone();
    for i in 0..3 {
        s = send(
            &s,
            3000 + i,
            json!({"type":"effect_failed","effectId":first,"error":"unavailable"}),
        );
    }
    assert!(omission_reasons(&s["view"]["omissions"]).is_empty());
    assert_eq!(s["view"]["partial"], false);
    // A failed data command before sealing is still an omission.
    let a = active();
    let r = send(
        &a,
        2100,
        json!({"type":"request_frame","targetId":"window-a"}),
    );
    let frame = r["effect"]["id"].clone();
    let r = send(
        &r,
        2200,
        json!({"type":"effect_failed","effectId":frame,"error":"unavailable"}),
    );
    assert!(omission_reasons(&r["view"]["omissions"]).contains(&"host_unavailable".to_owned()));
}

#[test]
fn review_c4_a_sample_after_the_sealed_manifest_is_kept_out_with_an_honest_reason() {
    let closed = send(&active(), 2500, json!({"type":"release"}));
    let start = closed["state"]["outbox"][0]["effect"]["id"].clone();
    let f = completed(&closed, 2600, &closed["effect"]["id"], true, "stopped")["result"].clone();
    assert_eq!(f["view"]["phase"], "finalizing");
    let sealed = f["effect"]["manifest"].clone();
    let a = send(
        &f,
        2610,
        json!({"type":"audio_received","startEffectId":start,"asset":audio_asset("aud-final",2100,2400)}),
    );
    assert_eq!(a["state"]["audio"].as_array().unwrap().len(), 0);
    assert_eq!(
        a["effect"]["manifest"], sealed,
        "sealed Store intent unchanged"
    );
    let reasons = omission_reasons(&a["view"]["omissions"]);
    assert!(
        reasons.contains(&"received_after_store_sealed".to_owned()),
        "{reasons:?}"
    );
    assert!(
        !reasons.contains(&"outside_acquisition_interval".to_owned()),
        "{reasons:?}"
    );
    // A sample outside the original interval keeps its original reason.
    let b = send(
        &f,
        2610,
        json!({"type":"audio_received","startEffectId":start,"asset":audio_asset("aud-out",2550,2590)}),
    );
    assert!(
        omission_reasons(&b["view"]["omissions"])
            .contains(&"outside_acquisition_interval".to_owned())
    );
}

fn long_id(p: &str) -> String {
    format!("{p}{}", "x".repeat(128 - p.len()))
}
struct CapCtx {
    dom: String,
    target: String,
}
impl CapCtx {
    fn auth(&self, now: u64) -> Value {
        json!({"ownerId":long_id("own-"),"scopeDigest":long_id("scp-"),"permissionEpoch":1,"targets":[self.target],
        "audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true,"observedAtMs":now,"revoked":false})
    }
    fn ok(&self, s: &Value, now: u64, ev: Value) -> Value {
        let r = call(
            json!({"schemaVersion":1,"operation":"collection_advance","state":s["state"],
            "expectedRevision":s["state"]["revision"],"nowMs":now,"clockDomain":self.dom,"authority":self.auth(now),"event":ev}),
        );
        assert_eq!(
            r["ok"],
            true,
            "{}",
            &r.to_string()[..r.to_string().len().min(300)]
        );
        r["result"].clone()
    }
    fn input(&self, now: u64, ev: &str, g: &str, action: &str, routing: &str, x: i64) -> Value {
        json!({"type":"input_observed","input":{"eventId":ev,"gestureId":g,"action":action,"routing":routing,
            "targetId":self.target,"x":x,"y":x,"coordinateSpace":long_id("cs-"),
            "timing":{"rawClockDomain":long_id("raw-"),"rawTicks":"1".repeat(32),"rawUnit":"ticks","mappingId":long_id("map-"),
            "mappedClockDomain":self.dom,"verified":true,"lowerMs":now,"upperMs":now}}})
    }
}

#[test]
fn review_c2_a_manifest_cap_on_a_gesture_boundary_leaves_no_stale_cleanup() {
    let c = CapCtx {
        dom: long_id("clk-"),
        target: long_id("t0-"),
    };
    let spec = json!({"runId":long_id("run-"),"ownerId":long_id("own-"),"clockDomain":c.dom,"pressedAtMs":1000,"stopAtMs":200000,
        "scopeDigest":long_id("scp-"),"permissionEpoch":1,"targets":[c.target],"audioAllowed":true,"imagesAllowed":true,"eventsAllowed":true});
    let b = call(
        json!({"schemaVersion":1,"operation":"collection_begin","clockDomain":c.dom,"spec":spec}),
    )["result"]
        .clone();
    let a = c.ok(&b, 2000, json!({"type":"tick"}));
    let start = a["effect"]["id"].clone();
    let mut s = c.ok(
        &a,
        2001,
        json!({"type":"command_completed","effectId":start,"success":true,"receiptId":"started"}),
    );
    let (mut now, mut found_up, mut found_down) = (2002u64, false, false);
    for i in 0..200u64 {
        let mut base = s.clone();
        if i >= 70 && !found_up {
            for k in (1..=40usize).step_by(3) {
                let pid = |p: &str| format!("{p}{}", "y".repeat(k));
                let p1 = c.ok(
                    &s,
                    now,
                    c.input(
                        now,
                        &pid(&format!("kd{i}-")),
                        &pid(&format!("kg{i}-")),
                        "down",
                        "pass_through",
                        1,
                    ),
                );
                if p1["view"]["phase"] != "active" {
                    continue;
                }
                let p2 = c.ok(
                    &p1,
                    now,
                    c.input(
                        now,
                        &pid(&format!("ku{i}-")),
                        &pid(&format!("kg{i}-")),
                        "up",
                        "pass_through",
                        1,
                    ),
                );
                if p2["view"]["phase"] != "active" {
                    continue;
                }
                let q0 = c.ok(&p2, now, json!({"type":"set_region_mode","enabled":true}));
                let q1 = c.ok(
                    &q0,
                    now + 1,
                    c.input(
                        now + 1,
                        &long_id(&format!("rd{i}-")),
                        &long_id(&format!("rg{i}-")),
                        "down",
                        "region_selection",
                        10,
                    ),
                );
                if q1["view"]["phase"] != "active" {
                    continue;
                }
                let q2 = c.ok(
                    &q1,
                    now + 2,
                    c.input(
                        now + 2,
                        &long_id(&format!("ru{i}-")),
                        &long_id(&format!("rg{i}-")),
                        "up",
                        "region_selection",
                        500,
                    ),
                );
                if q2["view"]["phase"] != "active" {
                    base = p2.clone();
                    break;
                }
            }
        }
        let r0 = c.ok(&base, now, json!({"type":"set_region_mode","enabled":true}));
        let r1 = c.ok(
            &r0,
            now + 1,
            c.input(
                now + 1,
                &long_id(&format!("rd{i}-")),
                &long_id(&format!("rg{i}-")),
                "down",
                "region_selection",
                10,
            ),
        );
        if r1["view"]["phase"] != "active" && !found_down {
            found_down = true;
            assert_eq!(r1["view"]["reason"], "manifest_size_cap");
            // The refused down still owns its pointer: its up is consumed as cleanup.
            assert_eq!(
                r1["view"]["cleanupGesture"]["gestureId"],
                long_id(&format!("rg{i}-"))
            );
            let up = c.ok(
                &r1,
                now + 2,
                c.input(
                    now + 2,
                    &long_id(&format!("ru{i}-")),
                    &long_id(&format!("rg{i}-")),
                    "up",
                    "region_selection",
                    500,
                ),
            );
            assert!(up["view"]["cleanupGesture"].is_null());
            assert!(
                !omission_reasons(&up["view"]["omissions"])
                    .contains(&"input_after_acquisition".to_owned())
            );
        }
        if r1["view"]["phase"] == "active" {
            let r2 = c.ok(
                &r1,
                now + 2,
                c.input(
                    now + 2,
                    &long_id(&format!("ru{i}-")),
                    &long_id(&format!("rg{i}-")),
                    "up",
                    "region_selection",
                    500,
                ),
            );
            if r2["view"]["phase"] != "active" && !found_up {
                found_up = true;
                assert_eq!(r2["view"]["reason"], "manifest_size_cap");
                // The physical gesture ended with this up; nothing is left to clean.
                assert!(
                    r2["view"]["cleanupGesture"].is_null(),
                    "{}",
                    r2["view"]["cleanupGesture"]
                );
                assert!(
                    !omission_reasons(&r2["view"]["omissions"])
                        .contains(&"gesture_interrupted".to_owned())
                );
                let stop = r2["effect"]["id"].clone();
                let f = c.ok(&r2, now + 3, json!({"type":"command_completed","effectId":stop,"success":true,"receiptId":"stopped"}));
                let f = if f["view"]["phase"] == "draining" {
                    c.ok(&f, now + 3000, json!({"type":"tick"}))
                } else {
                    f
                };
                let sid = f["effect"]["id"].clone();
                let saved = c.ok(&f, now + 3001, json!({"type":"command_completed","effectId":sid,"success":true,"receiptId":"stored"}));
                assert_eq!(saved["view"]["phase"], "saved");
                assert!(saved["view"]["cleanupGesture"].is_null());
            }
        }
        if found_up && found_down {
            break;
        }
        s = c.ok(
            &s,
            now + 3,
            c.input(
                now + 3,
                &long_id(&format!("pd{i}-")),
                &long_id(&format!("pg{i}-")),
                "down",
                "pass_through",
                10,
            ),
        );
        if s["view"]["phase"] != "active" {
            break;
        }
        s = c.ok(
            &s,
            now + 4,
            c.input(
                now + 4,
                &long_id(&format!("pu{i}-")),
                &long_id(&format!("pg{i}-")),
                "up",
                "pass_through",
                500,
            ),
        );
        if s["view"]["phase"] != "active" {
            break;
        }
        now += 5;
    }
    assert!(
        found_up && found_down,
        "both cap boundaries must be exercised"
    );
}

#[test]
fn review_c3_a_frame_failure_after_sealing_does_not_change_the_saved_view() {
    let a = active();
    let r = send(
        &a,
        2100,
        json!({"type":"request_frame","targetId":"window-a"}),
    );
    let frame = r["effect"]["id"].clone();
    let closed = send(&r, 2500, json!({"type":"release"}));
    let stop = closed["effect"]["id"].clone();
    let d = completed(&closed, 2600, &stop, true, "stopped")["result"].clone();
    // Drain times out: the frame is sealed as frame_outcome_unknown.
    let f = if d["view"]["phase"] == "draining" {
        send(&d, 4700, json!({"type":"tick"}))
    } else {
        d
    };
    assert_eq!(f["view"]["phase"], "finalizing", "{}", f["view"]);
    let sealed = omission_reasons(&f["view"]["omissions"]);
    for event in [
        json!({"type":"effect_failed","effectId":frame,"error":"unavailable"}),
        json!({"type":"command_completed","effectId":frame,"success":false,"receiptId":""}),
    ] {
        let late = try_send(&f, 4800, event);
        assert_eq!(late["ok"], true, "{late}");
        assert_eq!(
            omission_reasons(&late["result"]["view"]["omissions"]),
            sealed
        );
        assert_eq!(late["result"]["effect"], f["effect"]);
    }
}
