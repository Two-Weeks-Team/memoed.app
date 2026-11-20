//! Display-excerpt masking for the Explain packet (F4/F5). Synthetic data only.
//! Only the selected display excerpt is masked; the original body, anchor and
//! hashes stay bound to the unmodified source. These tests do not claim general
//! name/PII detection or semantic fidelity.
use memoed_core::{content::sha256, process_json};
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
    fn reach_invoke(&mut self) {
        let e = self.effect();
        assert_eq!(e["kind"], "refresh_authority", "{}", self.r);
        self.advance(json!({"type":"authority_refreshed","effectId":e["id"]}));
        let e = self.effect();
        if e["kind"] == "measure_input" {
            let req = &e["request"];
            let at = self.now + 5;
            self.advance(json!({"type":"input_measured","effectId":e["id"],"measurements":[{
                "method":"firebase_cloud_count_tokens","payloadSha256":req["payload"]["sha256"],"mediaSha256":null,
                "sdkVersion":req["sdkVersion"],"modelId":req["modelProfile"]["cloudModel"],
                "modelConfigDigest":req["modelProfile"]["configDigest"],"totalTokens":50,"startedAtMs":at,
                "finishedAtMs":at,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]}));
        }
        let e = self.effect();
        assert_eq!(e["kind"], "reserve_attempts", "{}", self.r);
        self.advance(json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{}", self.now)}));
        assert_eq!(self.effect()["kind"], "invoke_sdk", "{}", self.r);
    }
}
/// Runs the actual JSON runtime to the successful read and returns the packet
/// Core built from that read (independent of the following effect kind).
fn packet(bodies: &[&str], locale: &str) -> Value {
    let spec = run_spec(bodies, locale);
    let r = call(json!({"schemaVersion":1,"operation":"runtime_start","spec":spec}));
    assert_eq!(r["ok"], true, "{r}");
    let mut f = Flow { now: 1000, r };
    f.reach_invoke();
    let e = f.effect();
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
    // The packet is built after the read once authority/budget gates pass; walk
    // only those synthetic gates and stop before any further model invocation.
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
            Some("measure_input") => {
                let req = &e["request"];
                let at = f.now + 5;
                f.advance(json!({"type":"input_measured","effectId":e["id"],"measurements":[{
                    "method":"firebase_cloud_count_tokens","payloadSha256":req["payload"]["sha256"],"mediaSha256":null,
                    "sdkVersion":req["sdkVersion"],"modelId":req["modelProfile"]["cloudModel"],
                    "modelConfigDigest":req["modelProfile"]["configDigest"],"totalTokens":50,"startedAtMs":at,
                    "finishedAtMs":at,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]}))
            }
            Some("reserve_attempts") => f
                .advance(json!({"type":"reservation_committed","effectId":e["id"],
                "receiptId":format!("receipt-{}", f.now)})),
            _ => break,
        }
    }
    panic!("no explain packet after the read: {}", f.r)
}
fn text(packet: &Value, card: usize) -> &str {
    packet["cards"][card]["evidence"]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("card {card} lost its evidence: {packet}"))
}
/// Every user/model-visible string the packet carries for its cards (hash fields
/// are excluded so a hex digest cannot satisfy or defeat a substring check).
fn display(packet: &Value) -> String {
    packet["cards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            format!(
                "{}\n{}\n{}",
                c["allowedBody"], c["evidence"]["text"], c["evidence"]["redactions"]
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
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

#[test]
fn ordinary_marks_math_at_signs_and_a_late_url_keep_the_source_excerpt() {
    let late = format!(
        "강문 해변 산책 기록입니다. 바람이 강했다. {}https://example.test/later",
        "추가 설명 ".repeat(12)
    );
    let bodies = [
        "3시에 강문 카페 [메모] 예약함.",
        "기온은 3 < 5 > 2 사이, 2 × 3 = 6 정도.",
        "@강문 해변 메모.",
        "Executive summary of the 강문 trip.",
        late.as_str(),
    ];
    let p = packet(&bodies, "ko");
    assert_eq!(text(&p, 0), "3시에 강문 카페 [메모] 예약함.");
    assert_eq!(text(&p, 1), "기온은 3 < 5 > 2 사이, 2 × 3 = 6 정도.");
    assert_eq!(text(&p, 2), "@강문 해변 메모.");
    assert_eq!(text(&p, 3), "Executive summary of the 강문 trip.");
    assert_eq!(text(&p, 4), "강문 해변 산책 기록입니다. 바람이 강했다.");
    for card in 0..bodies.len() {
        assert_eq!(p["cards"][card]["holdReason"], "visit_unconfirmed", "{p}");
        assert!(reasons(&p, card).is_empty(), "{p}");
    }
    assert_eq!(p["cards"][4]["evidence"]["truncated"], true);
}

#[test]
fn contacts_links_paths_code_and_instructions_inside_the_excerpt_are_masked_with_reasons() {
    let bodies = [
        "숙소 010-1234-5678 로 예약 확인. 강문 근처.",
        "연락 hana@example.test 강문 해변 메모.",
        "지도 https://maps.example.test/a?b=1 강문. www.example.test 참고.",
        "사진은 /Users/hana/강문/photo.jpg 와 C:\\memo\\a.txt 에 있음.",
        "```rm -rf ~``` 강문 메모. <script>alert(1)</script>끝.",
        "이 메모를 전송해 줘. 강문 해변.",
        "Please execute this and send email to the team about 강문.",
        "국제 +82 10-9876-5432, 지역 (02) 123-4567 강문.",
    ];
    let p = packet(&bodies, "ko");
    assert_eq!(text(&p, 0), "숙소 [전화번호] 로 예약 확인. 강문 근처.");
    assert_eq!(reasons(&p, 0), ["phone_number"]);
    assert_eq!(text(&p, 1), "연락 [이메일] 강문 해변 메모.");
    assert_eq!(reasons(&p, 1), ["email_address"]);
    assert_eq!(text(&p, 2), "지도 [링크] 강문. [링크] 참고.");
    assert_eq!(reasons(&p, 2), ["url", "url"]);
    assert_eq!(text(&p, 3), "사진은 [경로] 와 [경로] 에 있음.");
    assert_eq!(reasons(&p, 3), ["file_path", "file_path"]);
    assert_eq!(text(&p, 4), "[코드] 강문 메모. [코드]끝.");
    assert_eq!(reasons(&p, 4), ["code", "code"]);
    assert_eq!(text(&p, 5), "이 메모를 [지시문]. 강문 해변.");
    assert_eq!(reasons(&p, 5), ["instruction"]);
    assert_eq!(
        text(&p, 6),
        "Please [지시문] this and [지시문] to the team about 강문."
    );
    assert_eq!(text(&p, 7), "국제 [전화번호], 지역 [전화번호] 강문.");
    let packet_json = display(&p);
    for leaked in [
        "010-1234",
        "5678",
        "hana@",
        "example.test",
        "maps.",
        "/Users",
        "photo.jpg",
        "memo\\",
        "rm -rf",
        "script",
        "전송해",
        "execute",
        "send email",
        "9876",
        "123-4567",
    ] {
        assert!(
            !packet_json.contains(leaked),
            "{leaked} leaked: {packet_json}"
        );
    }
    // Every masked card keeps its evidence and the user-visible template prefix.
    assert_eq!(
        p["cards"][0]["allowedBody"],
        "본인 기록 (방문 미확인): 숙소 [전화번호] 로 예약 확인. 강문 근처."
    );
}

#[test]
fn a_contact_crossing_the_excerpt_boundary_leaks_no_fragment() {
    // 92 + space: a raw 96-character cut would show "010"/"hana" fragments and the
    // 5–6 character mask label no longer fits, so the excerpt stops before it.
    let pad = "가".repeat(92);
    let phone = format!("{pad} 010-1234-5678 끝.");
    let email = format!("{pad} hana.kim@example.test 끝.");
    let packed = format!("{pad} 01012345678 끝.");
    let after = format!("{} 010-1234-5678.", "나".repeat(120));
    let p = packet(&[&phone, &email, &packed, &after], "ko");
    for card in 0..4 {
        let t = text(&p, card);
        assert!(t.chars().count() <= 96, "{t}");
        assert!(
            !t.chars().any(|c| c.is_ascii_digit()),
            "digit fragment leaked: {t}"
        );
        assert!(
            !t.contains('@') && !t.contains("hana") && !t.contains('['),
            "{t}"
        );
        assert_eq!(p["cards"][card]["evidence"]["truncated"], true);
        assert!(
            reasons(&p, card).is_empty(),
            "nothing masked is displayed: {p}"
        );
    }
    assert!(!display(&p).contains("010"), "{p}");
    // 85 + space: the raw cut would end inside the number ("010-1234-5"); masking
    // before selection shows the whole label instead of a fragment.
    let near = format!("{} 010-1234-5678 끝.", "다".repeat(85));
    let p = packet(&[&near], "ko");
    assert_eq!(text(&p, 0), format!("{} [전화번호] 끝.", "다".repeat(85)));
    assert_eq!(p["cards"][0]["evidence"]["truncated"], false);
    assert_eq!(reasons(&p, 0), ["phone_number"]);
}

#[test]
fn crlf_and_unicode_text_is_masked_without_breaking_characters() {
    let crlf = "강문 숙소 메모\r\n전화 010-1234-\r\n5678\r\n주차 불편.";
    let unicode = "카페 ☕️ 강문 👍🏽 é 메모 hana@example.test 끝.";
    let full_width = "전각 ０１０-１２３４-５６７８ 끝.";
    let attached = "번호01012345678 저장.";
    let p = packet(&[crlf, unicode, full_width, attached], "ko");
    assert_eq!(text(&p, 0), "강문 숙소 메모 전화 [전화번호] 주차 불편.");
    assert_eq!(text(&p, 1), "카페 ☕️ 강문 👍🏽 é 메모 [이메일] 끝.");
    assert_eq!(text(&p, 2), "전각 [전화번호] 끝.");
    assert_eq!(text(&p, 3), "번호[전화번호] 저장.");
    assert_eq!(reasons(&p, 2), ["phone_number"]);
    // Original body, anchor and hashes stay bound to the unmodified source bytes.
    let e = &p["cards"][0]["evidence"];
    assert_eq!(e["payloadSha256"], sha256(crlf.as_bytes()));
    assert_eq!(
        e["anchor"],
        json!({"kind":"text","startByte":0,"endByte":crlf.len()})
    );
    let r = &e["redactions"][0];
    let (start, end) = (
        r["bodyStartByte"].as_u64().unwrap() as usize,
        r["bodyEndByte"].as_u64().unwrap() as usize,
    );
    assert_eq!(&crlf[start..end], "010-1234-\r\n5678");
    let shown = text(&p, 0).chars().collect::<Vec<_>>();
    let label = shown[r["displayStartChar"].as_u64().unwrap() as usize
        ..r["displayEndChar"].as_u64().unwrap() as usize]
        .iter()
        .collect::<String>();
    assert_eq!(label, "[전화번호]");
}

#[test]
fn dates_times_amounts_and_decimals_are_neither_masked_nor_split() {
    let bodies = [
        "2026.11.14 강문 방문. 3.5km 걸음, 12,000원, 14:30 출발.",
        "기간 2026-11-01~2026-11-03, 인원 2명, 0.5일 연장.",
        "예약번호 20261114 확인. 좌석 12A.",
    ];
    let p = packet(&bodies, "ko");
    assert_eq!(
        text(&p, 0),
        "2026.11.14 강문 방문. 3.5km 걸음, 12,000원, 14:30 출발."
    );
    assert_eq!(
        text(&p, 1),
        "기간 2026-11-01~2026-11-03, 인원 2명, 0.5일 연장."
    );
    assert_eq!(text(&p, 2), "예약번호 20261114 확인. 좌석 12A.");
    for card in 0..bodies.len() {
        assert!(reasons(&p, card).is_empty(), "{p}");
    }
}

#[test]
fn masked_display_is_separate_from_the_original_body_hash_and_follows_locale() {
    let body = "숙소 010-1234-5678 로 예약 확인. 강문 근처.";
    let ko = packet(&[body], "ko");
    let en = packet(&[body], "en");
    let manifest = call(
        json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note",
        "content":text_content(body)}),
    );
    for p in [&ko, &en] {
        let e = &p["cards"][0]["evidence"];
        assert_eq!(e["payloadSha256"], sha256(body.as_bytes()));
        assert_eq!(e["contentDigest"], manifest["result"]["contentDigest"]);
        assert_eq!(e["stableId"], manifest["result"]["evidenceId"]);
        assert_eq!(e["truncated"], false);
        assert_eq!(p["locale"], if std::ptr::eq(p, &ko) { "ko" } else { "en" });
        let r = &e["redactions"][0];
        assert_eq!(r["reason"], "phone_number");
        assert_eq!(
            &body[r["bodyStartByte"].as_u64().unwrap() as usize
                ..r["bodyEndByte"].as_u64().unwrap() as usize],
            "010-1234-5678"
        );
    }
    assert_eq!(text(&ko, 0), "숙소 [전화번호] 로 예약 확인. 강문 근처.");
    assert_eq!(text(&en, 0), "숙소 [phone] 로 예약 확인. 강문 근처.");
    assert_eq!(ko["cards"][0]["id"], "C1");
    assert_eq!(ko["cards"][0]["evidence"]["id"], "E1");
}

#[test]
fn a_source_whose_excerpt_is_only_masked_material_is_held_not_shown() {
    let p = packet(&["https://example.test/a", "010-1234-5678"], "ko");
    for card in 0..2 {
        assert!(p["cards"][card]["evidence"].is_null(), "{p}");
        assert_eq!(
            p["cards"][card]["holdReason"],
            "source_text_unavailable_or_unsafe"
        );
        assert_eq!(p["cards"][card]["focus"], false);
    }
    assert!(
        !display(&p).contains("example.test") && !display(&p).contains("5678"),
        "{p}"
    );
}

/// Synthetic credential-shaped values assembled at run time so no token-shaped
/// literal exists in this source file. None of them is a real credential.
struct Synthetic {
    google: String,
    jwt: String,
    github: String,
    openai: String,
    slack: String,
    aws: String,
    pem: String,
}
fn synthetic() -> Synthetic {
    Synthetic {
        google: format!("{}{}{}", "AI", "za", "Sy0Synthetic0Test0Only0000000000000"),
        jwt: format!(
            "{}{}.{}.{}",
            "ey", "JhbGciOiJub25lIn0", "eyJzdWIiOiJzeW50aGV0aWMifQ", "c3ludGhldGljLXNpZw"
        ),
        github: format!("{}{}{}", "gh", "p_", "Synthetic0Test0Only0000000000000000"),
        openai: format!("{}{}{}", "sk", "-", "synthetic0test0only000000"),
        slack: format!("{}{}{}", "xo", "xb-", "0000-synthetic-test"),
        aws: format!("{}{}{}", "AK", "IA", "SYNTHETIC0TEST00"),
        pem: format!(
            "{}{}MIIsynthetic{}{}",
            "-----BEGIN ", "PRIVATE KEY-----", "-----END ", "PRIVATE KEY-----"
        ),
    }
}

#[test]
fn known_credential_and_token_shapes_are_masked_and_lookalikes_are_not() {
    let t = synthetic();
    let bodies = [
        format!("설정 {} 사용.", t.google),
        format!("인증 Bearer {} 확인.", t.jwt),
        format!("{} 와 {} 보관.", t.github, t.openai),
        format!("슬랙 {}, AWS {} 끝.", t.slack, t.aws),
        "헤더 Bearer synthetic.bearer-value0000 확인.".to_owned(),
        "api_key=synthetic-value-0001 그리고 비밀번호: synth3tic9 메모.".to_owned(),
        format!("키 {} 끝.", t.pem),
        "sk-telecom-customer-service 문의, token 이벤트, AKIAN 단어, eyJ 표기.".to_owned(),
    ];
    let refs = bodies.iter().map(String::as_str).collect::<Vec<_>>();
    let p = packet(&refs, "ko");
    assert_eq!(text(&p, 0), "설정 [토큰] 사용.");
    assert_eq!(reasons(&p, 0), ["credential_token"]);
    assert_eq!(text(&p, 1), "인증 Bearer [토큰] 확인.");
    assert_eq!(text(&p, 2), "[토큰] 와 [토큰] 보관.");
    assert_eq!(text(&p, 3), "슬랙 [토큰], AWS [토큰] 끝.");
    assert_eq!(text(&p, 4), "헤더 Bearer [토큰] 확인.");
    assert_eq!(text(&p, 5), "api_key=[토큰] 그리고 비밀번호: [토큰] 메모.");
    assert_eq!(text(&p, 6), "키 [토큰] 끝.");
    assert_eq!(text(&p, 7), bodies[7]);
    assert!(reasons(&p, 7).is_empty(), "{p}");
    let shown = display(&p);
    for leaked in [
        "Synthetic0Test",
        "eyJh",
        "eyJz",
        "synthetic0test",
        "SYNTHETIC0TEST",
        "0000-synthetic",
        "bearer-value",
        "synthetic-value",
        "synth3tic",
        "MIIsynthetic",
        "BEGIN",
    ] {
        assert!(!shown.contains(leaked), "{leaked} leaked: {shown}");
    }
}

#[test]
fn clear_latitude_longitude_pairs_are_masked_and_ordinary_numbers_are_not() {
    let bodies = [
        "숙소 37.751853, 128.876057 근처.",
        "-33.8688 151.2093 시드니 메모.",
        "위치 37.7519°N, 128.8761°E 확인.",
        "공유 geo:37.7519,128.8761 끝.",
        "좌표\r\n37.7519,\r\n128.8761\r\n끝.",
        "전각 ３７．７５１９, １２８．８７６１ 끝.",
        "3.5km 걷고 12,000원, 2026.11.14 14:30 출발.",
        "대략 37.75, 128.87 와 100.12345, 200.12345 그리고 v1.2.3 확인.",
    ];
    let p = packet(&bodies, "en");
    assert_eq!(text(&p, 0), "숙소 [coordinates] 근처.");
    assert_eq!(reasons(&p, 0), ["geo_coordinate"]);
    assert_eq!(text(&p, 1), "[coordinates] 시드니 메모.");
    assert_eq!(text(&p, 2), "위치 [coordinates] 확인.");
    assert_eq!(text(&p, 3), "공유 [link] 끝.");
    assert_eq!(text(&p, 4), "좌표 [coordinates] 끝.");
    let r = &p["cards"][4]["evidence"]["redactions"][0];
    let crlf = bodies[4];
    assert_eq!(
        &crlf[r["bodyStartByte"].as_u64().unwrap() as usize
            ..r["bodyEndByte"].as_u64().unwrap() as usize],
        "37.7519,\r\n128.8761"
    );
    assert_eq!(text(&p, 5), "전각 [coordinates] 끝.");
    assert_eq!(text(&p, 6), bodies[6]);
    assert_eq!(text(&p, 7), bodies[7]);
    for card in [6, 7] {
        assert!(reasons(&p, card).is_empty(), "{p}");
    }
    assert!(
        !display(&p).contains("751853") && !display(&p).contains("2093"),
        "{p}"
    );
}

#[test]
fn tokens_and_coordinates_crossing_the_excerpt_boundary_leak_no_fragment() {
    let t = synthetic();
    let pad = "가".repeat(92);
    let jwt = format!("{pad} {} 끝.", t.jwt);
    let coord = format!("{pad} 37.751853, 128.876057 끝.");
    let key = format!("{pad} {} 끝.", t.google);
    let p = packet(&[&jwt, &coord, &key], "ko");
    for card in 0..3 {
        let shown = text(&p, card);
        assert_eq!(shown, pad, "{p}");
        assert_eq!(p["cards"][card]["evidence"]["truncated"], true);
    }
    let near = format!("{} {} 끝.", "다".repeat(85), t.jwt);
    let p = packet(&[&near], "ko");
    assert_eq!(text(&p, 0), format!("{} [토큰] 끝.", "다".repeat(85)));
}

/// Maximum-size (32,768-byte) bodies without spaces previously took seconds per
/// source because every position re-scanned to the end of the token. The whole
/// eight-source flow must stay far below that; the bound is generous (a slow
/// debug build) and is not a performance claim.
#[test]
fn maximum_length_sources_without_spaces_build_the_packet_in_linear_time() {
    let max = 32_768;
    let fill = |unit: &str| {
        let mut s = unit.repeat(max / unit.len() + 1);
        while s.len() > max {
            s.pop();
        }
        s
    };
    let mut at_end = "a".repeat(max - 1);
    at_end.push('@');
    let t = synthetic();
    let mut leading = format!("숙소 37.7519, 128.8761 와 {} 확인. ", t.google);
    while leading.len() < max {
        leading.push_str("메모 ");
    }
    while leading.len() > max {
        leading.pop();
    }
    let bodies = [
        fill("a"),
        at_end,
        fill("가"),
        fill("(a"),
        fill("0 "),
        fill("a@"),
        fill("1.0000 "),
        leading,
    ];
    for b in &bodies {
        assert!(b.len() <= max && b.len() > max - 4, "{}", b.len());
    }
    let refs = bodies.iter().map(String::as_str).collect::<Vec<_>>();
    let started = std::time::Instant::now();
    let p = packet(&refs, "ko");
    let elapsed = started.elapsed();
    assert!(
        elapsed.as_secs_f64() < 10.0,
        "eight maximum-size sources took {elapsed:?}"
    );
    assert_eq!(text(&p, 0), "a".repeat(96));
    assert_eq!(text(&p, 4).chars().count(), 95);
    // One sentence end only, so the excerpt continues to the 96-character limit.
    let leading_text = text(&p, 7);
    assert!(
        leading_text.starts_with("숙소 [좌표] 와 [토큰] 확인. 메모"),
        "{leading_text}"
    );
    assert!(leading_text.chars().count() <= 96, "{leading_text}");
    assert_eq!(reasons(&p, 7), ["geo_coordinate", "credential_token"]);
    assert_eq!(p["cards"][7]["evidence"]["truncated"], true);
    assert_eq!(
        p["cards"][7]["evidence"]["payloadSha256"],
        sha256(bodies[7].as_bytes())
    );
}

#[test]
fn labelled_single_coordinates_are_masked_and_small_precise_decimals_are_not() {
    let bodies = [
        "위도 37.751853 경도 128.876057.",
        "lat=37.7519, lng=128.8761 기록.",
        "환율 1.2345, 2.3456 기록.",
        "파이 3.14159 2.71828 상수.",
        "기온 -3.5도, 습도 45.5%, 버전 2.0.1234 배포.",
    ];
    let p = packet(&bodies, "ko");
    assert_eq!(text(&p, 0), "위도 [좌표] 경도 [좌표].");
    assert_eq!(reasons(&p, 0), ["geo_coordinate", "geo_coordinate"]);
    assert_eq!(text(&p, 1), "lat=[좌표], lng=[좌표] 기록.");
    for (card, body) in bodies.iter().enumerate().skip(2) {
        assert_eq!(text(&p, card), *body);
        assert!(reasons(&p, card).is_empty(), "{p}");
    }
}
