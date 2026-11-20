//! Regressions for the independent review findings E1–E6 (synthetic data only).
//! Detection may normalize a separate view; the original body, its hash and
//! byte anchors stay bound to the unmodified source. These tests do not claim
//! general PII detection: only the specific reviewed surface forms are covered,
//! together with ordinary Korean/English excerpts that must remain visible.
use memoed_core::{
    Record, SourceRef,
    content::sha256,
    process_json,
    runtime::{AnswerOrigin, RuntimeArtifact, Task, TaskOutput, validate_output},
};
use serde_json::{Value, json};

fn call(request: Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
fn text_content(body: &str) -> Value {
    json!({"purpose":"own_record","schemaVersion":1,"contentRevision":1,"originalSha256":sha256(body.as_bytes()),
        "body":body,"method":"original_text","methodVersion":"utf8-v1",
        "anchor":{"kind":"text","startByte":0,"endByte":body.len()}})
}
fn policy(task: &str, out: u64) -> Value {
    json!({"host":{"platform":"chrome","surface":"firebase_web","sdkVersion":"13.3.0","localApi":true,"localReady":true,
            "secureContext":true,"userActivation":true,"noCloudGuardVerified":true,"cloudApi":true,"appCheckReady":true},
        "mode":"only_in_cloud","cloudAllowed":true,"localAllowed":true,"task":task,"features":[],"transportId":"web-fetch-single",
        "modelProfile":{"id":"synthetic-text-profile","cloudModel":"gemini-3.5-flash-lite","localModel":"chrome-managed",
            "configDigest":"config-1","evidenceId":"synthetic-model-contract","inputTokenLimit":4096,"outputTokenLimit":1024,
            "modalities":["text"],"features":[],"languages":["ko","en"]},
        "input":{"inputTokenUpperBound":2048,"outputTokens":out,"imageCount":0,"audioMs":0,"videoMs":0,"documentCount":0,
            "serializedBytes":65536},
        "dispatchBound":{"maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-bound","binding":{"platform":"chrome",
            "surface":"firebase_web","sdkVersion":"13.3.0","mode":"only_in_cloud","task":task,"features":[],
            "transportId":"web-fetch-single","modelProfileId":"synthetic-text-profile","modelConfigDigest":"config-1"}},
        "remainingGoalAttempts":2,"remainingStageAttempts":1})
}
fn run_spec(bodies: &[&str], locale: &str) -> Value {
    let (mut records, mut sources, mut versions) = (vec![], vec![], vec![]);
    for (i, body) in bodies.iter().enumerate() {
        let id = format!("src-{i}");
        let content = text_content(body);
        let m = call(
            json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note","content":content}),
        );
        assert_eq!(m["ok"], true, "{m}");
        records.push(json!({"original":{"id":id,"kind":"note","capturedAt":"2026-11-01"},"revision":1,"deleted":false,
            "interpretation":null,"correction":null,"visit":null,"content":content}));
        sources.push(json!({"originalId":id,"revision":1}));
        versions.push(json!({"sourceId":id,"contentRevision":1,"rowRevision":1,
            "contentDigest":m["result"]["contentDigest"],"tombstoneGeneration":0}));
    }
    json!({"runId":"run-1","ownerId":"owner-1","kind":"text_goal","lease":{"generation":1,"expiresAtMs":600000},
        "scope":{"digest":"digest-1","epoch":1,"sourceRevision":1,"cloudAi":true,"sync":false,"share":false,
            "serverSequence":1,"sourceVersions":versions,"sources":sources},
        "nowMs":1000,"deadlineMs":500000,"stopAtMs":500000,"policies":[policy("plan",512),policy("explain",256)],
        "inputRef":"query-1","inputText":"강문 관련 기록","records":records,"locale":locale})
}
struct Flow {
    now: u64,
    r: Value,
}
impl Flow {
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
    fn measured(&mut self) {
        let e = self.effect();
        let req = &e["request"];
        let at = self.now + 5;
        self.advance(json!({"type":"input_measured","effectId":e["id"],"measurements":[{
            "method":"firebase_cloud_count_tokens","payloadSha256":req["payload"]["sha256"],"mediaSha256":null,
            "sdkVersion":req["sdkVersion"],"modelId":req["modelProfile"]["cloudModel"],
            "modelConfigDigest":req["modelProfile"]["configDigest"],"totalTokens":50,"startedAtMs":at,
            "finishedAtMs":at,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]}));
    }
}
/// The packet Core builds from an actual read through the JSON runtime.
fn packet(bodies: &[&str], locale: &str) -> Value {
    let spec = run_spec(bodies, locale);
    let r = call(json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
    assert_eq!(r["ok"], true, "{r}");
    let mut f = Flow { now: 1000, r };
    let e = f.effect();
    f.advance(json!({"type":"authority_refreshed","effectId":e["id"]}));
    if f.effect()["kind"] == "measure_input" {
        f.measured();
    }
    let e = f.effect();
    f.advance(json!({"type":"reservation_committed","effectId":e["id"],"receiptId":"receipt-1"}));
    let e = f.effect();
    assert_eq!(e["kind"], "invoke_sdk", "{}", f.r);
    let sources = (0..bodies.len())
        .map(|i| json!({"originalId":format!("src-{i}"),"revision":1}))
        .collect::<Vec<_>>();
    let output = json!({"type":"plan","steps":[{"tool":"get_evidence","sources":sources}]});
    let at = f.now;
    f.advance(json!({"type":"sdk_completed","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","output":output.to_string(),
        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":at,"finishedAtMs":at,
            "usage":null,"traceId":format!("t-{at}")}}));
    let e = f.effect();
    assert_eq!(e["kind"], "read_tool", "{}", f.r);
    f.advance(
        json!({"type":"host_completed","effectId":e["id"],"success":true,"receiptId":"read-1",
        "records":spec["records"]}),
    );
    for _ in 0..6 {
        let packet = f.state()["artifact"]["explainPacket"].clone();
        if packet.is_object() {
            return packet;
        }
        let e = f.effect();
        match e["kind"].as_str() {
            Some("refresh_authority") => {
                f.advance(json!({"type":"authority_refreshed","effectId":e["id"]}))
            }
            Some("measure_input") => f.measured(),
            Some("reserve_attempts") => f.advance(
                json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{}", f.now)}),
            ),
            _ => break,
        }
    }
    panic!("no explain packet after the read: {}", f.r)
}
fn card_text(packet: &Value, card: usize) -> String {
    packet["cards"][card]["evidence"]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("card {card} lost its evidence: {packet}"))
        .to_owned()
}
fn reasons(packet: &Value, card: usize) -> Vec<String> {
    packet["cards"][card]["evidence"]["redactions"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|r| r["reason"].as_str().unwrap().to_owned())
                .collect()
        })
        .unwrap_or_default()
}
/// Every reviewed body: the listed raw fragments must not be visible anywhere in
/// the card, the expected reason must be recorded, and the ordinary words stay.
fn assert_masked(cases: &[(&str, &[&str], &str, &str)], locale: &str) {
    let bodies = cases.iter().map(|c| c.0).collect::<Vec<_>>();
    let p = packet(&bodies, locale);
    for (i, (body, hidden, reason, kept)) in cases.iter().enumerate() {
        let card = &p["cards"][i];
        let visible = format!("{}\n{}", card["allowedBody"], card["evidence"]["text"]);
        for fragment in *hidden {
            assert!(
                !visible.contains(fragment),
                "{body:?} still shows {fragment:?}: {visible}"
            );
        }
        assert!(
            reasons(&p, i).iter().any(|r| r == reason),
            "{body:?} lacks {reason}: {:?} {visible}",
            reasons(&p, i)
        );
        assert!(
            card_text(&p, i).contains(kept),
            "{body:?} lost {kept:?}: {visible}"
        );
        // Masking changes only the display projection.
        assert_eq!(
            p["cards"][i]["evidence"]["anchor"],
            json!({"kind":"text","startByte":0,"endByte":body.len()})
        );
    }
}

#[test]
fn e1_links_schemes_and_paths_after_a_label_or_hangul_are_masked() {
    assert_masked(
        &[
            (
                "참고:https://evil.test/a 강문 메모.",
                &["evil.test", "https"],
                "url",
                "강문 메모",
            ),
            (
                "url=https://evil.test/a 강문 메모.",
                &["evil.test"],
                "url",
                "강문 메모",
            ),
            (
                "주소https://evil.test/a 강문 메모.",
                &["evil.test"],
                "url",
                "강문 메모",
            ),
            (
                "링크:javascript:alert(1) 강문 메모.",
                &["javascript", "alert"],
                "url",
                "강문 메모",
            ),
            (
                "경로:/Users/hana/photo.jpg 강문 메모.",
                &["/Users", "hana", "photo.jpg"],
                "file_path",
                "강문 메모",
            ),
            (
                "사진은/Users/hana/photo.jpg 강문 메모.",
                &["/Users", "hana"],
                "file_path",
                "강문 메모",
            ),
            (
                "사이트:www.evil.test 강문 메모.",
                &["evil", "www."],
                "url",
                "강문 메모",
            ),
        ],
        "ko",
    );
}

#[test]
fn e2_invisible_format_characters_do_not_hide_contacts_links_or_coordinates() {
    assert_masked(
        &[
            (
                "숙소 010\u{200B}-1234-5678 예약.",
                &["1234", "5678"],
                "phone_number",
                "숙소",
            ),
            (
                "숙소 010\u{00AD}1234\u{00AD}5678 예약.",
                &["1234", "5678"],
                "phone_number",
                "숙소",
            ),
            (
                "연락 hana\u{200B}@example.test 메모.",
                &["hana", "example.test"],
                "email_address",
                "연락",
            ),
            (
                "지도 h\u{200B}ttps://evil.test/a 메모.",
                &["evil.test"],
                "url",
                "지도",
            ),
            (
                "숙소 37.5665,\u{200B}126.9780 메모.",
                &["37.5665", "126.9780"],
                "geo_coordinate",
                "숙소",
            ),
            (
                "메모 \u{2060}010-1234-5678\u{FEFF} 끝.",
                &["1234", "5678"],
                "phone_number",
                "메모",
            ),
        ],
        "ko",
    );
}

#[test]
fn e3_common_decimal_coordinate_notations_are_masked() {
    assert_masked(
        &[
            (
                "위치 37.5665° N, 126.9780° E 메모.",
                &["37.5665", "126.9780"],
                "geo_coordinate",
                "위치",
            ),
            (
                "위치 N 37.5665, E 126.9780 메모.",
                &["37.5665", "126.9780"],
                "geo_coordinate",
                "위치",
            ),
            (
                "위치 37.5665 N 126.9780 E 메모.",
                &["37.5665", "126.9780"],
                "geo_coordinate",
                "위치",
            ),
            (
                "위도는 37.5665, 경도는 126.9780 메모.",
                &["37.5665", "126.9780"],
                "geo_coordinate",
                "메모",
            ),
        ],
        "ko",
    );
}

#[test]
fn e4_north_american_phone_numbers_are_masked_in_english_excerpts() {
    assert_masked(
        &[
            (
                "Call (555) 234-5678 about the trip.",
                &["234-5678", "555"],
                "phone_number",
                "about the trip",
            ),
            (
                "Call 555-234-5678 about the trip.",
                &["234-5678"],
                "phone_number",
                "about the trip",
            ),
            (
                "Call 555.234.5678 about the trip.",
                &["234.5678"],
                "phone_number",
                "about the trip",
            ),
            (
                "Call 1-555-234-5678 about the trip.",
                &["234-5678"],
                "phone_number",
                "about the trip",
            ),
        ],
        "en",
    );
}

#[test]
fn ordinary_korean_and_english_excerpts_stay_visible() {
    let bodies = [
        "강문/경포 산책 메모. 비율=3/4, 회의 12:30-13:00.",
        "Notes: and/or option, score 3.1416, ratio=0.5.",
        "Order 123-456-7890 shipped on 2026-11-15 at 10:30.",
        "N 방향으로 10.5km 걸었다. 버스 N37번.",
        "Room 101, floor 5, total $1,234.56 paid.",
        "가족 👨\u{200D}👩\u{200D}👧 여행 사진 메모.",
        "Section A/B test: 37.5 vs 12.25 percent.",
    ];
    let p = packet(&bodies, "en");
    let expected = [
        "강문/경포 산책 메모. 비율=3/4, 회의 12:30-13:00.",
        "Notes: and/or option, score 3.1416, ratio=0.5.",
        "Order 123-456-7890 shipped on 2026-11-15 at 10:30.",
        "N 방향으로 10.5km 걸었다. 버스 N37번.",
        "Room 101, floor 5, total $1,234.56 paid.",
        "가족 👨\u{200D}👩\u{200D}👧 여행 사진 메모.",
        "Section A/B test: 37.5 vs 12.25 percent.",
    ];
    for (i, want) in expected.iter().enumerate() {
        assert_eq!(card_text(&p, i), *want, "card {i}: {p}");
        assert!(reasons(&p, i).is_empty(), "card {i}: {:?}", reasons(&p, i));
    }
}

/// Mirrors `tasks::sentence_count` (crate-private) for the final allowed body.
fn sentence_count(text: &str) -> usize {
    let chars = text.chars().collect::<Vec<_>>();
    let (mut count, mut content) = (0, false);
    for (i, c) in chars.iter().enumerate() {
        let decimal = *c == '.'
            && i > 0
            && chars[i - 1].is_ascii_digit()
            && chars.get(i + 1).is_some_and(char::is_ascii_digit);
        if ".!?。！？".contains(*c) && !decimal {
            if content {
                count += 1;
                content = false;
            }
        } else if !c.is_whitespace() && !"\"'’”".contains(*c) {
            content = true;
        }
    }
    count + usize::from(content)
}

#[test]
fn e6_the_final_template_body_has_at_most_two_sentences_and_echo_validates() {
    let bodies = [". 강문 메모. 바다. 세번째.", "! 경포 산책? 네. 다섯."];
    for locale in ["ko", "en"] {
        let p = packet(&bodies, locale);
        for i in 0..bodies.len() {
            let body = p["cards"][i]["allowedBody"].as_str().unwrap();
            assert!(sentence_count(body) <= 2, "{locale} card {i}: {body}");
        }
        // The exact deterministic template must pass the line validator.
        let packet: memoed_core::runtime::ExplainPacket =
            serde_json::from_value(p.clone()).unwrap();
        let lines = packet
            .cards
            .iter()
            .filter(|c| c.focus)
            .map(|c| memoed_core::runtime::ExplainLine {
                card_id: c.id.clone(),
                body: c.allowed_body.clone(),
                evidence_ids: c.evidence.iter().map(|e| e.id.clone()).collect(),
            })
            .collect::<Vec<_>>();
        assert!(
            memoed_core::runtime::validate_lines(&packet, &lines).is_ok(),
            "{locale}: {p}"
        );
    }
}

fn record(confirmed: bool) -> Record {
    let mut r = json!({"original":{"id":"source-a","kind":"note","capturedAt":"2026-11-01T00:00:00Z"},"revision":1,
        "deleted":false,"interpretation":{"placeId":"gangmun","sdk":"synthetic","model":"synthetic",
            "observedAt":"2026-11-14T00:00:00Z"},"correction":null,"visit":null});
    if confirmed {
        r["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    }
    serde_json::from_value(r).unwrap()
}
fn explain(records: &[Record], claim: Value) -> memoed_core::runtime::RuntimeAnswer {
    let read = vec![SourceRef {
        original_id: "source-a".into(),
        revision: 1,
    }];
    let output: TaskOutput =
        serde_json::from_value(json!({"type":"explain","claim":claim})).unwrap();
    let mut artifact = RuntimeArtifact::default();
    validate_output(
        Task::Explain,
        output,
        "query-1",
        &read,
        records,
        &mut artifact,
    )
    .unwrap();
    artifact.answer.unwrap()
}

#[test]
fn e5_an_unread_model_place_never_changes_the_current_confirmation_projection() {
    for confirmed in [true, false] {
        let records = [record(confirmed)];
        // The deterministic current-evidence answer for the same read.
        let template = explain(
            &records,
            json!({"placeId":null,"visited":false,"sources":[{"originalId":"source-a","revision":1}]}),
        );
        for visited in [false, true] {
            if visited && !confirmed {
                continue; // an unconfirmed visit claim is rejected as before
            }
            let answer = explain(
                &records,
                json!({"placeId":"paris","visited":visited,"sources":[{"originalId":"source-a","revision":1}]}),
            );
            assert_eq!(
                answer.status, template.status,
                "confirmed={confirmed} visited={visited}"
            );
            assert_eq!(answer.visited, template.visited);
            assert_eq!(answer.place_id.as_deref(), Some("gangmun"));
            assert!(answer.model_output_rejected);
            assert_eq!(answer.origin, AnswerOrigin::DeterministicTemplate);
            assert_eq!(
                answer.reason.as_deref(),
                Some("requested_place_not_in_read_sources")
            );
        }
    }
}

#[test]
fn a_reference_excerpt_keeps_its_purpose_when_a_visit_is_confirmed_separately() {
    use memoed_core::runtime::{ReadCommand, ReadResult, ReadTool, RunSpec, build_explain_packet};
    for (locale, prefix) in [
        ("ko", "참고 자료 (방문은 별도 사용자 확인)"),
        ("en", "Reference (visit confirmed separately)"),
    ] {
        let mut value = run_spec(&["강문 참고 글입니다."], locale);
        value["records"][0]["content"]["purpose"] = json!("reference");
        value["records"][0]["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
        let spec: RunSpec = serde_json::from_value(value).unwrap();
        let read = vec![SourceRef {
            original_id: "src-0".into(),
            revision: 1,
        }];
        let mut artifact = RuntimeArtifact {
            sources: read.clone(),
            ..Default::default()
        };
        artifact.read_results.push(ReadResult {
            command: ReadCommand {
                tool: ReadTool::GetEvidence,
                sources: read,
            },
            records: spec.records.clone(),
            receipt_id: "synthetic-read".into(),
        });
        let packet = build_explain_packet(&spec, &artifact).unwrap().unwrap();
        let card = &packet.cards[0];
        assert!(card.confirmed_visit);
        assert_eq!(
            card.source_purpose,
            memoed_core::content::ContentPurpose::Reference
        );
        assert_eq!(card.period.as_deref(), Some("2026-11-01"));
        assert!(
            card.allowed_body.starts_with(prefix),
            "{}",
            card.allowed_body
        );
    }
}

// ---- 64d43ff review regressions (explain E1–E9) ----
/// Runs to the first committed explain/prepare result and returns its artifact.
fn artifact_after_read(spec: Value) -> (Value, Value) {
    let n = spec["records"].as_array().unwrap().len();
    let r = call(json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
    assert_eq!(r["ok"], true, "{r}");
    let mut f = Flow { now: 1000, r };
    let e = f.effect();
    f.advance(json!({"type":"authority_refreshed","effectId":e["id"]}));
    if f.effect()["kind"] == "measure_input" {
        f.measured();
    }
    let e = f.effect();
    f.advance(json!({"type":"reservation_committed","effectId":e["id"],"receiptId":"receipt-1"}));
    let e = f.effect();
    assert_eq!(e["kind"], "invoke_sdk", "{}", f.r);
    let sources = (0..n)
        .map(|i| json!({"originalId":format!("src-{i}"),"revision":1}))
        .collect::<Vec<_>>();
    let output = json!({"type":"plan","steps":[{"tool":"get_evidence","sources":sources}]});
    let at = f.now;
    f.advance(json!({"type":"sdk_completed","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","output":output.to_string(),
        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":at,"finishedAtMs":at,
            "usage":null,"traceId":format!("t-{at}")}}));
    let e = f.effect();
    assert_eq!(e["kind"], "read_tool", "{}", f.r);
    f.advance(json!({"type":"host_completed","effectId":e["id"],"success":true,"receiptId":"read-1","records":spec["records"]}));
    for _ in 0..6 {
        let e = f.effect();
        if e["kind"] != "refresh_authority" {
            break;
        }
        f.advance(json!({"type":"authority_refreshed","effectId":e["id"]}));
    }
    (f.state()["artifact"].clone(), f.effect())
}
fn same_place_spec(total: usize, confirmed: Option<usize>) -> Value {
    let bodies = (0..total)
        .map(|i| format!("강문 메모 {i}번."))
        .collect::<Vec<_>>();
    let refs = bodies.iter().map(String::as_str).collect::<Vec<_>>();
    let mut spec = run_spec(&refs, "ko");
    for i in 0..total {
        spec["records"][i]["interpretation"] = json!({"placeId":"gangmun","sdk":"synthetic","model":"synthetic","observedAt":"2026-11-14T00:00:00Z"});
    }
    if let Some(idx) = confirmed {
        spec["records"][idx]["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
    }
    spec
}

#[test]
fn review_e1_a_confirmed_visit_beyond_the_eight_display_cards_still_answers() {
    for idx in [0usize, 7, 8, 9] {
        let (artifact, effect) = artifact_after_read(same_place_spec(10, Some(idx)));
        assert_eq!(effect["kind"], "commit_artifact");
        assert_eq!(
            artifact["explainPacket"]["cards"].as_array().unwrap().len(),
            8
        );
        assert_eq!(artifact["explainPacket"]["omittedCandidates"], 2);
        let a = &artifact["answer"];
        assert_eq!(a["status"], "confirmed_visit", "idx={idx}: {a}");
        assert_eq!(a["visited"], true);
        assert_eq!(
            a["sources"],
            json!([{"originalId":format!("src-{idx}"),"revision":1}])
        );
    }
    // Without any confirmation the omitted cards cannot invent a visit.
    let (artifact, _) = artifact_after_read(same_place_spec(10, None));
    assert_eq!(artifact["answer"]["visited"], false);
    assert_ne!(artifact["answer"]["status"], "confirmed_visit");
}

#[test]
fn review_e2_prepare_keeps_reference_purpose_and_the_separate_visit_confirmation() {
    use memoed_core::runtime::{
        PrepareKind, ReadCommand, ReadResult, ReadTool, RunSpec, build_explain_packet,
        build_prepare,
    };
    for (purpose, confirmed, kind, hold) in [
        ("reference", true, PrepareKind::Reference, None),
        ("reference", false, PrepareKind::Reference, None),
        ("own_record", true, PrepareKind::Experience, None),
        (
            "own_record",
            false,
            PrepareKind::Reference,
            Some("visit_unconfirmed"),
        ),
        ("plan", true, PrepareKind::Plan, Some("plan_not_completed")),
    ] {
        let mut value = run_spec(&["강문 참고 글입니다."], "en");
        value["records"][0]["content"]["purpose"] = json!(purpose);
        if confirmed {
            value["records"][0]["visit"] = json!({"placeId":"gangmun","period":"2026-11-01","confirmedAt":"2026-11-14T00:00:00Z","status":"confirmed"});
        }
        let spec: RunSpec = serde_json::from_value(value).unwrap();
        let read = vec![SourceRef {
            original_id: "src-0".into(),
            revision: 1,
        }];
        let mut artifact = RuntimeArtifact {
            sources: read.clone(),
            ..Default::default()
        };
        artifact.read_results.push(ReadResult {
            command: ReadCommand {
                tool: ReadTool::GetEvidence,
                sources: read,
            },
            records: spec.records.clone(),
            receipt_id: "synthetic-read".into(),
        });
        let packet = build_explain_packet(&spec, &artifact).unwrap();
        let prepare = build_prepare(&spec, &artifact, packet.as_ref()).unwrap();
        let item = &prepare.items[0];
        assert_eq!(item.kind, kind, "{purpose} confirmed={confirmed}");
        assert_eq!(item.confirmed_visit, confirmed, "{purpose}");
        assert_eq!(
            item.hold_reason.as_deref(),
            hold,
            "{purpose} confirmed={confirmed}"
        );
        if purpose == "reference" && confirmed {
            assert!(
                item.body
                    .starts_with("Reference (visit confirmed separately)"),
                "{}",
                item.body
            );
        }
    }
}

#[test]
fn review_e3_e7_reviewed_surface_forms_are_masked_or_kept_verbatim() {
    assert_masked(
        &[
            (
                "링크는naver.me/AbCd123 이다",
                &["naver", "AbCd123"],
                "url",
                "이다",
            ),
            (
                "회사 hanacorp.co.kr에서 일함",
                &["hanacorp", ".kr"],
                "url",
                "에서 일함",
            ),
            (
                "연락 010\u{034F}-1234-5678 남김.",
                &["1234", "5678"],
                "phone_number",
                "남김",
            ),
            (
                "연락 010\u{FE0F}-1234-5678 남김.",
                &["1234", "5678"],
                "phone_number",
                "남김",
            ),
            (
                "Contact 010\u{2011}1234\u{2011}5678 now.",
                &["1234", "5678"],
                "phone_number",
                "Contact",
            ),
            (
                "Contact 010\u{2013}1234\u{2013}5678 now.",
                &["1234", "5678"],
                "phone_number",
                "Contact",
            ),
            (
                "경로 C:\\Program Files\\Hana\\secret.txt 저장.",
                &["Program", "Files", "Hana", "secret"],
                "file_path",
                "저장",
            ),
        ],
        "ko",
    );
    // Apostrophes and quotes are text, not separators.
    let p = packet(&["We didn't go to Kim's \"cafe\"."], "en");
    assert!(
        card_text(&p, 0).contains("didn't go to Kim's \"cafe\""),
        "{}",
        card_text(&p, 0)
    );
    // A Hangul word next to an ASCII word that is not a host stays visible.
    let p = packet(&["강문은README.md 파일과 v1.2 버전."], "ko");
    assert!(
        card_text(&p, 0).contains("README.md"),
        "{}",
        card_text(&p, 0)
    );
    // A space-separated token without a backslash ends the Windows path.
    let p = packet(&["경로 C:\\Temp\\a.txt 강문 메모."], "ko");
    assert!(
        card_text(&p, 0).contains("강문 메모"),
        "{}",
        card_text(&p, 0)
    );
}

#[test]
fn review_e9_an_unconfirmed_own_record_is_not_labelled_a_reference() {
    for (locale, prefix) in [
        ("ko", "본인 기록 (방문 미확인)"),
        ("en", "Own record (visit unconfirmed)"),
    ] {
        let p = packet(&["강문 메모입니다."], locale);
        let body = p["cards"][0]["allowedBody"].as_str().unwrap();
        assert!(body.starts_with(prefix), "{body}");
        assert_eq!(p["cards"][0]["holdReason"], "visit_unconfirmed");
    }
}

#[test]
fn review_e7_e3_quoted_domains_stay_masked_and_joined_technical_names_stay_visible() {
    assert_masked(
        &[
            ("링크 \"naver.com\" 참고", &["naver"], "url", "참고"),
            ("사이트 'example.com' 확인", &["example"], "url", "확인"),
            ("주소 \"hana.co.kr/x\" 이다", &["hana"], "url", "이다"),
        ],
        "ko",
    );
    // The closing quote is not swallowed by the mask.
    let p = packet(&["주소 \"hana.co.kr/x\" 이다"], "ko");
    assert!(card_text(&p, 0).contains("\" 이다"), "{}", card_text(&p, 0));
    for body in [
        "ASP.NET으로 개발했다.",
        "Socket.IO를 썼다.",
        "프레임워크는Next.js/React를 쓴다.",
        "Xcode.app을 열었다.",
        "Node.js로 만들었다.",
    ] {
        let p = packet(&[body], "ko");
        assert!(
            reasons(&p, 0).is_empty(),
            "{body}: {:?} {}",
            reasons(&p, 0),
            card_text(&p, 0)
        );
    }
}

#[test]
fn review_round3_joined_path_links_quoted_hosts_and_short_quoted_credentials_stay_masked() {
    assert_masked(
        &[
            (
                "블로그는velog.io/@me/post 참고",
                &["velog", "@me"],
                "url",
                "참고",
            ),
            (
                "주소는myapp.vercel.app/login 이다",
                &["myapp", "vercel", "login"],
                "url",
                "이다",
            ),
            (
                "링크는my.github.io/repo 이다",
                &["github", "repo"],
                "url",
                "이다",
            ),
            ("링크 \"naver.com\"에서 확인", &["naver"], "url", "확인"),
            (
                "링크 \u{201C}naver.com\u{201D}에서 확인",
                &["naver"],
                "url",
                "확인",
            ),
            ("see hana.io's page today", &["hana.io"], "url", "page"),
            (
                "설정 password=\"abcd\" 이다",
                &["abcd"],
                "credential_token",
                "이다",
            ),
            (
                "설정 password=abcde' 이다",
                &["abcde"],
                "credential_token",
                "이다",
            ),
        ],
        "ko",
    );
    let p = packet(&["프레임워크는Next.js/React를 쓴다."], "ko");
    assert!(reasons(&p, 0).is_empty(), "{:?}", reasons(&p, 0));
}

#[test]
fn review_round4_quoted_bearer_tokens_and_quoted_paths() {
    assert_masked(
        &[
            (
                "강문 헤더 \"Authorization\": \"Bearer abcdefghij0123456789xyz\" 확인.",
                &["abcdefghij0123456789xyz"],
                "credential_token",
                "확인",
            ),
            (
                "curl -H \"Authorization: Bearer abcdefghij0123456789xyz\" 실행",
                &["abcdefghij"],
                "credential_token",
                "실행",
            ),
            (
                "파일 \"/Users/kim/a.txt\" 저장",
                &["/Users", "kim"],
                "file_path",
                "저장",
            ),
        ],
        "ko",
    );
    let p = packet(&["파일 \"/Users/kim/a.txt\" 저장"], "ko");
    assert!(card_text(&p, 0).contains("\" 저장"), "{}", card_text(&p, 0));
}

// ---- E8: shared sentence boundary (tasks.rs::sentence_count ⇄ explain excerpt) ----
fn template_lines_validate(p: &Value) -> bool {
    let packet: memoed_core::runtime::ExplainPacket = serde_json::from_value(p.clone()).unwrap();
    let lines = packet
        .cards
        .iter()
        .filter(|c| c.focus)
        .map(|c| memoed_core::runtime::ExplainLine {
            card_id: c.id.clone(),
            body: c.allowed_body.clone(),
            evidence_ids: c.evidence.iter().map(|e| e.id.clone()).collect(),
        })
        .collect::<Vec<_>>();
    memoed_core::runtime::validate_lines(&packet, &lines).is_ok()
}

#[test]
fn review_e8_abbreviations_and_internal_dots_do_not_end_an_excerpt_sentence() {
    for (body, locale, kept, cut) in [
        (
            "e.g. the U.S. trip was fine. Second one here. Third.",
            "en",
            "e.g. the U.S. trip was fine. Second one here.",
            "Third",
        ),
        (
            "Version 1.2 shipped. Next one. Third.",
            "en",
            "Version 1.2 shipped. Next one.",
            "Third",
        ),
        (
            "Ask vs. guess. Two here. Third.",
            "en",
            "Ask vs. guess. Two here.",
            "Third",
        ),
        // An ordinary word before a lowercase continuation still ends the sentence.
        (
            "I went home. then slept. Third.",
            "en",
            "I went home. then slept.",
            "Third",
        ),
        // Korean sentences are unchanged.
        (
            "강문 메모. 바다 산책. 세번째.",
            "ko",
            "강문 메모. 바다 산책.",
            "세번째",
        ),
    ] {
        let p = packet(&[body], locale);
        let text = card_text(&p, 0);
        assert!(text.contains(kept), "{body:?} -> {text:?}");
        assert!(!text.contains(cut), "{body:?} -> {text:?}");
        assert!(
            template_lines_validate(&p),
            "{body:?}: canonical lines rejected {p}"
        );
    }
}

#[test]
fn review_e8_curly_quoted_links_are_masked_without_a_partial_host() {
    assert_masked(
        &[
            (
                "링크 \u{201C}https://evil.test/a.b\u{201D} 확인. 둘째.",
                &["evil", "a.b"],
                "url",
                "확인",
            ),
            (
                "\u{201C}hanacorp.co.kr\u{201D} 참고. 둘째.",
                &["hanacorp", "co."],
                "url",
                "참고",
            ),
            (
                "Read \u{2018}www.evil.test/x\u{2019} now. Two.",
                &["evil"],
                "url",
                "now",
            ),
        ],
        "ko",
    );
    let p = packet(&["\u{201C}hanacorp.co.kr\u{201D} 참고. 둘째."], "ko");
    assert!(
        card_text(&p, 0).contains("\u{201D} 참고"),
        "{}",
        card_text(&p, 0)
    );
    assert!(template_lines_validate(&p));
}

fn memo_draft(body: &str) -> bool {
    let records = vec![record(false)];
    let allowed = vec![SourceRef {
        original_id: "source-a".into(),
        revision: 1,
    }];
    let mut artifact = RuntimeArtifact::default();
    let candidate: TaskOutput = serde_json::from_value(json!({"type":"memo","contextSetID":"query-1","items":[{"targetRefs":["query-1"],"body":body,"evidenceRefs":[{"originalId":"source-a","revision":1}],"needsReview":true}]})).unwrap();
    validate_output(
        Task::Memo,
        candidate,
        "query-1",
        &allowed,
        &records,
        &mut artifact,
    )
    .is_ok()
}

#[test]
fn review_e8_the_two_sentence_draft_bound_uses_the_same_boundary() {
    assert!(memo_draft("Read the U.S. guide, e.g. the coast section."));
    assert!(memo_draft("Keep the reference. Plan a visit."));
    assert!(!memo_draft(
        "Read the article. Keep the reference. Plan a visit."
    ));
    // A lowercase continuation after an ordinary word is still a new sentence.
    assert!(!memo_draft("Read it. keep it. plan it."));
    assert!(!memo_draft("강문 메모. 바다 산책. 세번째."));
}

#[test]
fn review_e8_every_tricky_excerpt_keeps_the_canonical_two_sentence_bound() {
    let long = format!("{} e.g. the end. Two. Three.", "a".repeat(84));
    let bodies = [
        "끝.https://evil.test/a 다음. 셋째. 넷째.",
        "End. https://evil.test/a next. Third. Fourth.",
        "Call 010-1234-5678. then go. Third. Fourth.",
        "e.g. i.e. the U.S. and U.K. trips. Second. Third.",
        "See fig. two and vs. three. Second. Third.",
        "Pay $1.50 now. Then 2.5 later. Third.",
        "Ends with abbreviation e.g.",
        "\u{201C}e.g.\u{201D} the quote. Second. Third.",
        long.as_str(),
        "Read it. keep it. plan it. Fourth.",
    ];
    for locale in ["ko", "en"] {
        let p = packet(&bodies, locale);
        assert!(template_lines_validate(&p), "{locale}: {p}");
        let cards = p["cards"].as_array().unwrap().len();
        assert_eq!(cards, 8);
        for i in 0..cards {
            let text = card_text(&p, i);
            assert!(text.chars().count() <= 96, "{text}");
            assert!(!text.contains("evil"), "{text}");
            assert!(!text.contains("1234"), "{text}");
        }
        let rest = packet(&bodies[8..], locale);
        assert!(template_lines_validate(&rest), "{locale}: {rest}");
    }
}

#[test]
fn review_e8_sentences_joined_without_a_space_still_count_separately() {
    assert!(!memo_draft(
        "First sentence.Second sentence.Third sentence."
    ));
    assert!(!memo_draft("Buy now.Click here.Send money.Do it."));
    assert!(!memo_draft("첫째다.Second.Third."));
    // Initialisms and internal dots stay inside one sentence.
    assert!(memo_draft("Visit the U.S.A. coast, e.g. the north part."));
    assert!(memo_draft("Use node.js and read the docs now."));
    let p = packet(&["The U.S. trip was fine.Next one.Third."], "en");
    let text = card_text(&p, 0);
    assert!(text.contains("The U.S. trip was fine.Next one."), "{text}");
    assert!(!text.contains("Third"), "{text}");
    assert!(template_lines_validate(&p));
}

// ---- integration-fix-v1: I5 undetected dotted hosts exposed in full after E8 ----
#[test]
fn i5_dotted_hosts_without_a_known_tld_are_masked_narrowly() {
    assert_masked(
        &[
            (
                "Visit evil.co.krU.S. later. Two.",
                &["evil", "co.kr"],
                "url",
                "U.S.",
            ),
            (
                "Server db01.corp.internal is up. Two.",
                &["db01", "corp", "internal"],
                "url",
                "is up",
            ),
            (
                "Visit secret.example.zz then. Two.",
                &["secret", "example.zz"],
                "url",
                "then",
            ),
        ],
        "en",
    );
    // Ordinary technical names, versions, initialisms, math and file names stay.
    for body in [
        "Use node.js and vue.js today.",
        "Version 1.2.3 shipped.",
        "The U.S.A. trip was fine.",
        "Mr.Smith.Jr arrived.",
        "Solve x.y.z first.",
        "Open report.final.pdf and notes.v2.md now.",
        "Read config.dev.yaml please.",
        "camelCase.com is masked anyway.",
        "Token abc.def.ghi.jkl here.",
        "Call arr.toString and String.toUpperCase now.",
        "Read this.appState and df.toJSON first.",
        "Use os.path.join and torch.nn.functional here.",
        "Try np.linalg.norm or com.google.android today.",
        "Import java.util.list and self.model.train later.",
        "Keep backup.2024.sql and movie.part1.mkv and script.min.jsx safe.",
    ] {
        let p = packet(&[body], "en");
        let text = card_text(&p, 0);
        let r = reasons(&p, 0);
        if body.starts_with("camelCase") {
            assert_eq!(r, vec!["url".to_owned()], "{body}: {text}");
        } else {
            assert!(r.is_empty(), "{body}: {r:?} {text}");
        }
    }
}

// ---- integration-fix-v1: I9 quoted Windows/UNC path with a spaced final name ----
#[test]
fn i9_a_quoted_windows_or_unc_path_is_masked_to_its_closing_quote() {
    assert_masked(
        &[
            (
                "Path \"C:\\Users\\Synthetic\\Secret Trip Plan.txt\" is stored.",
                &["Synthetic", "Secret", "Trip", "Plan.txt"],
                "file_path",
                "\" is stored",
            ),
            (
                "\"\\\\server\\My Folder\\Travel Diary.txt\" 저장.",
                &["server", "Folder", "Travel", "Diary"],
                "file_path",
                "\" 저장",
            ),
            (
                "Path \u{201C}C:\\Users\\Synthetic\\Secret Trip Plan.txt\u{201D} is stored.",
                &["Secret", "Trip", "Plan.txt"],
                "file_path",
                "\u{201D} is stored",
            ),
        ],
        "en",
    );
    // Without a matching closing quote, or without quotes, the end is not widened.
    let p = packet(
        &["Path \"C:\\Users\\x\\Secret Trip Plan.txt is stored."],
        "en",
    );
    assert!(
        card_text(&p, 0).contains("is stored"),
        "{}",
        card_text(&p, 0)
    );
    let p = packet(&["Path C:\\Temp\\a.txt is stored."], "en");
    assert!(
        card_text(&p, 0).contains("is stored"),
        "{}",
        card_text(&p, 0)
    );
}

#[test]
fn i9_the_prepare_item_body_does_not_keep_the_quoted_final_name() {
    use memoed_core::runtime::{
        ReadCommand, ReadResult, ReadTool, RunSpec, build_explain_packet, build_prepare,
    };
    let body = "Path \"C:\\Users\\Synthetic\\Secret Trip Plan.txt\" is stored.";
    let spec: RunSpec = serde_json::from_value(run_spec(&[body], "en")).unwrap();
    let read = vec![SourceRef {
        original_id: "src-0".into(),
        revision: 1,
    }];
    let mut artifact = RuntimeArtifact {
        sources: read.clone(),
        ..Default::default()
    };
    artifact.read_results.push(ReadResult {
        command: ReadCommand {
            tool: ReadTool::GetEvidence,
            sources: read,
        },
        records: spec.records.clone(),
        receipt_id: "synthetic-read".into(),
    });
    let packet = build_explain_packet(&spec, &artifact).unwrap();
    let prepare = build_prepare(&spec, &artifact, packet.as_ref()).unwrap();
    let item = &prepare.items[0].body;
    for hidden in ["Secret", "Trip", "Plan.txt"] {
        assert!(!item.contains(hidden), "{item}");
    }
    assert!(item.contains("\" is stored"), "{item}");
    // The protected original body, hash and anchor are unchanged.
    assert_eq!(spec.records[0].content.as_ref().unwrap().body, body);
}

#[test]
fn i9_an_unclosed_or_mixed_quote_is_not_widened_across_text() {
    for (body, kept) in [
        (
            "Path \"C:\\Temp\\a.txt is here and \"Bob\" said hi.",
            "is here and",
        ),
        (
            "Path \"C:\\Temp\\a.txt. Next sentence here. Third \" part.",
            "Next sentence here.",
        ),
        (
            "Path \u{201C}C:\\Temp\\a b.txt\" mixed\u{201D} end.",
            "mixed",
        ),
    ] {
        let p = packet(&[body], "en");
        let text = card_text(&p, 0);
        assert!(text.contains(kept), "{body:?} -> {text:?}");
        assert!(reasons(&p, 0).contains(&"file_path".to_owned()), "{body:?}");
        assert!(template_lines_validate(&p), "{body:?}");
    }
}

#[test]
fn i9_round3_particles_apostrophes_and_abbreviations_inside_quoted_paths_stay_masked() {
    assert_masked(
        &[
            (
                "경로 \"C:\\Users\\Synthetic\\Secret Trip Plan.txt\"에 저장했다.",
                &["Secret", "Trip", "Plan.txt"],
                "file_path",
                "에 저장했다",
            ),
            (
                "See \"C:\\Users\\Synthetic\\Secret Trip Plan.txt\"'s copy.",
                &["Secret", "Trip", "Plan.txt"],
                "file_path",
                "copy",
            ),
            (
                "See \"C:\\a b\\c d.txt\"said now.",
                &["c d.txt", "d.txt"],
                "file_path",
                "now",
            ),
            (
                "See \"C:\\Users\\O'Brien\\Secret Trip Plan.txt\" now.",
                &["Brien", "Secret", "Trip"],
                "file_path",
                "now",
            ),
            (
                "See \"C:\\Users\\Kim\\Mr. Kim Trip.txt\" now.",
                &["Kim Trip", "Trip.txt"],
                "file_path",
                "now",
            ),
        ],
        "ko",
    );
}

#[test]
fn i5_round3_glued_words_after_confident_domains_and_code_identifiers() {
    assert_masked(
        &[
            (
                "Visit evil.co.krHello later.",
                &["evil", "co.kr"],
                "url",
                "later",
            ),
            ("Visit naver.comUSA later.", &["naver"], "url", "later"),
            (
                "Ping db01.corp.internal now.",
                &["db01", "corp"],
                "url",
                "now",
            ),
        ],
        "en",
    );
    for body in [
        "Call arr.toString now.",
        "Run test.utils.run and home.page.view now.",
        "Use local.storage.get today.",
        "Open foo.test.tsx and Button.test.jsx now.",
    ] {
        let p = packet(&[body], "en");
        assert!(
            reasons(&p, 0).is_empty(),
            "{body}: {:?} {}",
            reasons(&p, 0),
            card_text(&p, 0)
        );
    }
}

#[test]
fn round4_infra_hosts_code_identifiers_single_quoted_names_and_straddled_links() {
    assert_masked(
        &[
            (
                "Ping db01.internal.hana.zz now.",
                &["db01", "internal", "hana"],
                "url",
                "now",
            ),
            (
                "Ping api.corp.acme.cloud now.",
                &["api.corp", "acme"],
                "url",
                "now",
            ),
            (
                "See 'C:\\Users\\O'Brien\\Secret Trip Plan.txt' now.",
                &["Brien", "Secret", "Trip", "Plan.txt"],
                "file_path",
                "now",
            ),
            (
                "Path 'C:\\Temp\\a b.txt at https://site.example.com/Kim'sSecretToken9 end.",
                &["SecretToken9", "site.example", "b.txt"],
                "file_path",
                "end",
            ),
        ],
        "en",
    );
    for body in [
        "Call this.items.toString and obj.value.toFixed now.",
        "Read user.profile.meData and list.stream.toList now.",
    ] {
        let p = packet(&[body], "en");
        assert!(
            reasons(&p, 0).is_empty(),
            "{body}: {:?} {}",
            reasons(&p, 0),
            card_text(&p, 0)
        );
    }
}

// ---- final-policy-fix-v1: F2 infra host followed by a Korean particle ----
#[test]
fn f2_an_infra_host_followed_by_a_korean_particle_is_masked() {
    assert_masked(
        &[
            (
                "주소는 db01.corp.internal입니다.",
                &["db01", "corp", "internal"],
                "url",
                "주소는",
            ),
            (
                "서버는 db01.corp.internal에서 확인했습니다.",
                &["db01", "corp", "internal"],
                "url",
                "확인했습니다",
            ),
            (
                "접속은 api.corp.acme.cloud로 했다.",
                &["api.corp", "acme"],
                "url",
                "했다",
            ),
            (
                "기록 db01.internal.hana.zz를 봤다.",
                &["db01", "internal", "hana"],
                "url",
                "봤다",
            ),
        ],
        "ko",
    );
    // Code identifiers, file names and technical names with a particle stay.
    for body in [
        "os.path.join으로 합쳤다.",
        "test.utils.run을 호출했다.",
        "foo.test.tsx를 열었다.",
        "ASP.NET으로 만들었다.",
        "local.storage.get을 썼다.",
    ] {
        let p = packet(&[body], "ko");
        assert!(
            reasons(&p, 0).is_empty(),
            "{body}: {:?} {}",
            reasons(&p, 0),
            card_text(&p, 0)
        );
    }
}
