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
            "modalities":["text"],"features":[]},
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
