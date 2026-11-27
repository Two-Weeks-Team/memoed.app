//! Android text questions answer the same way on the device and through Cloud AI (synthetic data only).
//! A read original becomes the cited conclusion on every Android TextGoal route, and a Cloud AI explanation
//! that has no read original to judge is not sent to a model. Windows keeps its behaviour; the normal Chrome Companion also concludes a read reference.
//! A model that cannot measure the input now (Android AICore refuses background use) defers the question.
use memoed_core::{content::sha256, process_json};
use serde_json::{Value, json};

fn call(request: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}

#[derive(Clone, Copy, PartialEq)]
enum Host {
    Android,
    Windows,
    Chrome,
    Ios,
}

fn policy(host: Host, task: &str) -> Value {
    let (platform, surface, sdk, transport) = match host {
        Host::Android => (
            "android",
            "firebase_android",
            "18.2.0+ondevice16.0.0-beta08",
            "android-text-firebase-v1",
        ),
        Host::Windows => (
            "windows",
            "firebase_web",
            "13.3.0",
            "chrome-document-companion-v1",
        ),
        Host::Chrome => ("chrome", "firebase_web", "13.3.0", "web-fetch-single"),
        Host::Ios => ("ios", "firebase_apple", "13.2.0", "ios-question-native-v1"),
    };
    let mut p = json!({"host":{"platform":platform,"surface":surface,"sdkVersion":sdk,"localApi":false,"localReady":false,
            "secureContext":true,"userActivation":false,"noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
        "mode":"only_in_cloud","cloudAllowed":true,"localAllowed":false,"task":task,"features":[],"transportId":transport,
        "modelProfile":{"id":"synthetic-text-profile","cloudModel":"gemini-3.5-flash-lite","localModel":null,
            "configDigest":"config-1","evidenceId":"synthetic-model-contract","inputTokenLimit":4096,"outputTokenLimit":1024,
            "modalities":["text"],"features":[],"languages":["ko","en"]},
        "input":{"inputTokenUpperBound":2048,"outputTokens":256,"imageCount":0,"audioMs":0,"videoMs":0,"documentCount":0,
            "serializedBytes":65536},
        "dispatchBound":{"maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-bound","binding":{"platform":platform,
            "surface":surface,"sdkVersion":sdk,"mode":"only_in_cloud","task":task,"features":[],
            "transportId":transport,"modelProfileId":"synthetic-text-profile","modelConfigDigest":"config-1"}},
        "remainingGoalAttempts":2,"remainingStageAttempts":1});
    // A Windows question reaches the cloud model through its paired Chrome companion (QuestionHost.cs).
    if host == Host::Windows {
        p["host"]["companionApi"] = json!(true);
    }
    p
}

const BODY: &str = "합성 영수증은 파란 서랍에 두었다.";

fn spec(host: Host, locale: &str) -> Value {
    let content = json!({"purpose":"own_record","schemaVersion":1,"contentRevision":1,"originalSha256":sha256(BODY.as_bytes()),
        "body":BODY,"method":"original_text","methodVersion":"utf8-v1",
        "anchor":{"kind":"text","startByte":0,"endByte":BODY.len()}});
    let manifest = call(
        json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note","content":content}),
    );
    assert_eq!(manifest["ok"], true, "{manifest}");
    json!({"runId":"run-1","ownerId":"owner-1","kind":"text_goal","lease":{"generation":1,"expiresAtMs":600000},
        "scope":{"digest":"digest-1","epoch":1,"sourceRevision":1,"cloudAi":true,"sync":false,"share":false,
            "serverSequence":1,"sourceVersions":[{"sourceId":"src-0","contentRevision":1,"rowRevision":1,
                "contentDigest":manifest["result"]["contentDigest"],"tombstoneGeneration":0}],
            "sources":[{"originalId":"src-0","revision":1}]},
        "nowMs":1000,"deadlineMs":500000,"stopAtMs":500000,"policies":[policy(host, "plan"),policy(host, "explain")],
        "inputRef":"query-1","inputText":"합성 영수증","locale":locale,
        "records":[{"original":{"id":"src-0","kind":"note","capturedAt":"2026-11-01"},"revision":1,"deleted":false,
            "interpretation":null,"correction":null,"visit":null,"content":content}]})
}

struct Flow {
    now: u64,
    r: Value,
    calls: Vec<String>,
    /// The step whose input measurement fails, and the port's error for it.
    unmeasured: Option<(&'static str, &'static str)>,
}

impl Flow {
    fn start(spec: Value) -> Self {
        let r = call(json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
        assert_eq!(r["ok"], true, "{r}");
        Self {
            now: 1000,
            r,
            calls: vec![],
            unmeasured: None,
        }
    }
    fn unmeasured(mut self, task: &'static str, error: &'static str) -> Self {
        self.unmeasured = Some((task, error));
        self
    }
    fn state(&self) -> Value {
        self.r["result"]["state"].clone()
    }
    fn effect(&self) -> Value {
        self.r["result"]["effect"].clone()
    }
    fn advance(&mut self, event: Value) {
        self.now += 10;
        let state = self.state();
        let scope = &state["spec"]["scope"];
        let authority = json!({"ownerId":"owner-1","scopeDigest":scope["digest"],"epoch":scope["epoch"],
            "sourceRevision":scope["sourceRevision"],"cloudAi":true,"sync":false,"share":false,"deleted":false,
            "observedAtMs":self.now,"leaseGeneration":1,"serverSequence":1,"sourceVersions":scope["sourceVersions"]});
        self.r = call(
            json!({"schemaVersion":1,"operation":"runtime_advance","state":state,
            "expectedRevision":state["revision"],"nowMs":self.now,"authority":authority,"event":event}),
        );
        assert_eq!(self.r["ok"], true, "{}", self.r);
    }
    /// Runs every host effect until the run commits its artifact or stops. `plan` is the model's plan output.
    fn run(mut self, plan: Value, records: &Value) -> Self {
        for _ in 0..24 {
            let e = self.effect();
            let at = self.now;
            match e["kind"].as_str() {
                Some("refresh_authority") => self.advance(json!({"type":"authority_refreshed","effectId":e["id"]})),
                Some("reserve_attempts") => self.advance(
                    json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{at}")}),
                ),
                Some("measure_input") if self.unmeasured.map(|(task, _)| task) == e["request"]["task"].as_str() => {
                    let error = self.unmeasured.unwrap().1;
                    self.advance(json!({"type":"input_measurement_failed","effectId":e["id"],"error":error}));
                }
                Some("measure_input") => {
                    let req = &e["request"];
                    self.advance(json!({"type":"input_measured","effectId":e["id"],"measurements":[{
                        "method":"firebase_cloud_count_tokens","payloadSha256":req["payload"]["sha256"],"mediaSha256":null,
                        "sdkVersion":req["sdkVersion"],"modelId":req["modelProfile"]["cloudModel"],
                        "modelConfigDigest":req["modelProfile"]["configDigest"],"totalTokens":50,"startedAtMs":at,
                        "finishedAtMs":at,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]}));
                }
                Some("invoke_sdk") => {
                    let req = e["request"].clone();
                    let task = req["task"].as_str().unwrap().to_owned();
                    self.calls.push(task.clone());
                    let output = if task == "plan" {
                        plan.clone()
                    } else {
                        json!({"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}})
                    };
                    self.advance(json!({"type":"sdk_completed","effectId":e["id"],"request":req,"provenance":"in_cloud",
                        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop",
                        "output":output.to_string(),"observation":{"sdkVersion":e["request"]["sdkVersion"],
                            "modelId":"gemini-3.5-flash-lite","startedAtMs":at,"finishedAtMs":at,"usage":null,
                            "traceId":format!("t-{at}")}}));
                }
                Some("read_tool") => self.advance(json!({"type":"host_completed","effectId":e["id"],"success":true,
                    "receiptId":format!("read-{at}"),"records":records})),
                Some("commit_artifact") => return self,
                None if self.unmeasured.is_some() => return self,
                other => panic!("unexpected effect {other:?}: {}", self.r),
            }
        }
        panic!("the run did not commit: {}", self.r)
    }
}

fn answer_after(host: Host, plan: Value) -> (Value, Vec<String>) {
    let spec = spec(host, "ko");
    let records = spec["records"].clone();
    let flow = Flow::start(spec).run(plan, &records);
    (flow.state()["artifact"]["answer"].clone(), flow.calls)
}

fn read_plan() -> Value {
    json!({"type":"plan","steps":[{"tool":"read_saved_source","sources":[{"originalId":"src-0","revision":1}]}]})
}

#[test]
fn an_android_cloud_text_answer_concludes_with_the_original_it_read() {
    let (answer, calls) = answer_after(Host::Android, read_plan());
    assert_eq!(
        calls,
        ["plan"],
        "the explanation is rendered from the read original"
    );
    assert_eq!(answer["status"], "grounded_evidence", "{answer}");
    assert_eq!(
        answer["sources"],
        json!([{"originalId":"src-0","revision":1}])
    );
    assert!(
        answer["message"].as_str().unwrap().contains("파란 서랍"),
        "{answer}"
    );
    assert!(answer["reason"].is_null(), "{answer}");
}

#[test]
fn an_identifier_past_the_display_excerpt_publishes_grounded_evidence_and_its_original_ref() {
    let body = "Parking notes for the north pier trip. Bring the blue umbrella and snacks. The gate code is 4829.";
    for kind in ["note", "audio"] {
        let mut s = spec(Host::Android, "en");
        s["inputText"] = json!("Which note has 4829?");
        s["records"][0]["original"]["kind"] = json!(kind);
        let c = &mut s["records"][0]["content"];
        c["body"] = json!(body);
        c["originalSha256"] = json!(sha256(if kind == "note" {
            body.as_bytes()
        } else {
            b"synthetic retained WAV bytes"
        }));
        if kind == "audio" {
            c["method"] = json!("asr");
            c["anchor"] = json!({"kind":"audio","startMs":0,"endMs":1000});
        } else {
            c["anchor"]["endByte"] = json!(body.len());
        }
        let manifest = call(
            json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":kind,"content":c}),
        );
        assert_eq!(manifest["ok"], true, "{manifest}");
        s["scope"]["sourceVersions"][0]["contentDigest"] =
            manifest["result"]["contentDigest"].clone();
        let records = s["records"].clone();
        let mut flow = Flow::start(s).run(read_plan(), &records);
        let commit = flow.effect();
        flow.advance(json!({"type":"host_completed","effectId":commit["id"],"success":true,"receiptId":"published","records":[]}));
        let artifact = flow.r["result"]["view"]["artifact"].clone();
        assert_eq!(
            artifact["answer"]["status"], "grounded_evidence",
            "{kind}: {artifact}"
        );
        assert_eq!(
            artifact["answer"]["sources"],
            json!([{"originalId":"src-0","revision":1}])
        );
        assert!(
            !artifact["explainPacket"]["cards"][0]["evidence"]["text"]
                .as_str()
                .unwrap()
                .contains("4829")
        );
        assert!(artifact["readResults"][0]["records"][0]["content"].is_null());
        assert_eq!(
            flow.state()["artifact"]["readResults"][0]["records"][0]["content"]["body"],
            body
        );
    }
}

#[test]
fn an_ios_text_answer_concludes_only_with_the_original_it_actually_read() {
    let (answer, calls) = answer_after(Host::Ios, read_plan());
    assert_eq!(calls, ["plan"]);
    assert_eq!(answer["status"], "grounded_evidence", "{answer}");
    assert_eq!(
        answer["sources"],
        json!([{"originalId":"src-0","revision":1}])
    );
    assert!(answer["message"].as_str().unwrap().contains("파란 서랍"));
    assert_eq!(answer["visited"], false);
    assert!(answer["placeId"].is_null());
}

fn chrome_reference_spec() -> Value {
    let mut s = spec(Host::Chrome, "en");
    let body = "North pier. Check the parking sign before dawn. Take the north stairs.";
    s["inputText"] = json!("parking");
    s["records"][0]["original"]["kind"] = json!("web");
    let c = &mut s["records"][0]["content"];
    c["purpose"] = json!("reference");
    c["body"] = json!(body);
    c["originalSha256"] = json!(sha256(body.as_bytes()));
    c["anchor"]["endByte"] = json!(body.len());
    let manifest = call(
        json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"web","content":c}),
    );
    assert_eq!(manifest["ok"], true, "{manifest}");
    s["scope"]["sourceVersions"][0]["contentDigest"] = manifest["result"]["contentDigest"].clone();
    s
}

#[test]
fn a_chrome_companion_question_publishes_the_reference_it_actually_read_without_inventing_a_place()
{
    let spec = chrome_reference_spec();
    let records = spec["records"].clone();
    let mut flow = Flow::start(spec).run(read_plan(), &records);
    let effect = flow.effect();
    assert_eq!(effect["kind"], "commit_artifact");
    flow.advance(json!({"type":"host_completed","effectId":effect["id"],"success":true,"receiptId":"published","records":[]}));
    for answer in [
        &flow.state()["artifact"]["answer"],
        &flow.r["result"]["view"]["artifact"]["answer"],
    ] {
        assert_eq!(answer["status"], "grounded_evidence", "{answer}");
        assert_eq!(answer["visited"], false);
        assert!(answer["placeId"].is_null(), "no invented place projection");
        assert!(answer["reason"].is_null(), "{answer}");
        assert!(
            answer["message"]
                .as_str()
                .unwrap()
                .contains("Check the parking sign before dawn.")
        );
        assert_eq!(
            answer["sources"],
            json!([{"originalId":"src-0","revision":1}])
        );
    }
    assert_eq!(flow.calls, ["plan"]);
}

#[test]
fn a_chrome_reference_question_without_a_read_source_remains_insufficient() {
    let spec = chrome_reference_spec();
    let records = spec["records"].clone();
    let flow = Flow::start(spec).run(json!({"type":"plan","steps":[]}), &records);
    let answer = flow.state()["artifact"]["answer"].clone();
    assert_eq!(answer["status"], "insufficient_evidence", "{answer}");
    assert_eq!(answer["reason"], "no_read_sources");
    assert_eq!(answer["sources"], json!([]));
    assert_eq!(answer["visited"], false);
}

#[test]
fn windows_keep_the_unresolved_place_answer_for_the_same_read() {
    let (answer, calls) = answer_after(Host::Windows, read_plan());
    assert_eq!(calls, ["plan"]);
    assert_eq!(answer["status"], "insufficient_evidence", "{answer}");
    assert_eq!(answer["reason"], "no_resolved_place", "{answer}");
    assert_eq!(
        answer["sources"],
        json!([{"originalId":"src-0","revision":1}])
    );
}

#[test]
fn an_android_cloud_explanation_without_a_read_original_is_not_sent() {
    let (answer, calls) = answer_after(Host::Android, json!({"type":"plan","steps":[]}));
    assert_eq!(
        calls,
        ["plan"],
        "a model cannot ground an explanation that read nothing"
    );
    assert_eq!(answer["status"], "insufficient_evidence", "{answer}");
    assert_eq!(answer["reason"], "no_read_sources", "{answer}");
    assert_eq!(answer["sources"], json!([]));
}

#[test]
fn windows_and_chrome_still_send_an_explanation_without_a_read_original() {
    for host in [Host::Windows, Host::Chrome] {
        let (answer, calls) = answer_after(host, json!({"type":"plan","steps":[]}));
        assert_eq!(calls, ["plan", "explain"]);
        assert_eq!(answer["status"], "insufficient_evidence", "{answer}");
        assert_eq!(answer["reason"], "no_read_sources", "{answer}");
    }
}

const HOSTS: [Host; 3] = [Host::Android, Host::Windows, Host::Chrome];

/// Stops a ko question at the failed measurement of `task`, or runs it to its committed artifact.
fn unmeasured_at(host: Host, task: &'static str, error: &'static str, plan: Value) -> Flow {
    let spec = spec(host, "ko");
    let records = spec["records"].clone();
    Flow::start(spec)
        .unmeasured(task, error)
        .run(plan, &records)
}

#[test]
fn a_model_that_cannot_measure_the_plan_now_defers_the_question_with_nothing_reserved() {
    for host in HOSTS {
        let flow = unmeasured_at(host, "plan", "unavailable", read_plan());
        let state = flow.state();
        assert_eq!(state["status"], "deferred", "{state}");
        assert_eq!(state["reason"], "sdk_input_measurement_unavailable");
        assert!(flow.effect().is_null(), "{}", flow.r);
        assert!(flow.calls.is_empty(), "nothing was dispatched");
        assert_eq!(state["ledger"]["reserved"], 0);
        assert_eq!(state["ledger"]["logicalCalls"], 0);
        assert_eq!(state["ledger"]["unknown"], 0);
        assert_eq!(
            state["artifact"]["omissions"],
            json!([]),
            "the step is left for a later question"
        );
        assert!(state["artifact"]["answer"].is_null(), "{state}");
        // The saved state is accepted again, as when the app restores the question.
        let restored =
            call(json!({"schemaVersion":1,"operation":"runtime_withhold_view","state":state}));
        assert_eq!(restored["ok"], true, "{restored}");
    }
}

#[test]
fn other_unmeasured_plans_still_fail_the_question() {
    for host in HOSTS {
        for error in [
            "unknown",
            "network",
            "deadline",
            "invalid_response",
            "input_rejected",
            "rate_limited",
            "app_check",
            "permission_denied",
            "safety",
            "unsupported",
        ] {
            let state = unmeasured_at(host, "plan", error, read_plan()).state();
            assert_eq!(state["status"], "failed", "{error}: {state}");
            assert_eq!(state["reason"], format!("sdk_input_measurement_{error}"));
            assert_eq!(state["ledger"]["logicalCalls"], 0);
            assert_eq!(
                state["artifact"]["omissions"][0]["reason"],
                format!("sdk_input_measurement_{error}")
            );
        }
    }
}

#[test]
fn an_explanation_that_cannot_be_measured_still_renders_its_answer() {
    for host in [Host::Windows, Host::Chrome] {
        let flow = unmeasured_at(
            host,
            "explain",
            "unavailable",
            json!({"type":"plan","steps":[]}),
        );
        assert_eq!(flow.calls, ["plan"], "the explanation is never dispatched");
        assert_eq!(flow.effect()["kind"], "commit_artifact", "{}", flow.r);
        let answer = &flow.state()["artifact"]["answer"];
        assert_eq!(answer["status"], "insufficient_evidence", "{answer}");
        assert_eq!(answer["origin"], "deterministic_template", "{answer}");
    }
}
