//! PR-A1 inference cases: every case of `fixtures/product/dev/inference-cases.json`
//! is driven through the real Core with synthetic SDK events. No provider,
//! model, SDK or network call is made; `realInference` stays NOT_RUN (M4-01).
use memoed_core::process_json;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const CASES: &str = include_str!("../../../fixtures/product/dev/inference-cases.json");
const MANIFEST: &str = include_str!("../../../fixtures/product/dev/manifest.json");
const CONTEXT: &str = "context-first-voice";
const TARGET: &str = "memo-first-note";
const SOURCE_REVISION: u64 = 7;
const BASE_REVISION: u64 = 3;
const START_MS: u64 = 10_000;
const DEADLINE_MS: u64 = 100_000;

fn core(request: &Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(request).unwrap())).unwrap()
}
fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn sources(case: &Value) -> Vec<&str> {
    case["sourceIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap())
        .collect()
}
fn record(case: &Value, id: &str) -> Value {
    let place = &case["recordPlaces"][id];
    let interpretation = if place.is_null() {
        Value::Null
    } else {
        json!({"placeId":place,"sdk":"synthetic-sdk","model":"synthetic-model","observedAt":"2026-11-14T00:00:00Z"})
    };
    let mut record = json!({"original":{"id":id,"kind":if id == "first-voice" {"audio"} else {"note"},"capturedAt":"2026-11-14T00:00:00Z"},
        "revision":1,"deleted":false,"interpretation":interpretation,"correction":null,"visit":null});
    if let Some((content, _)) = typed_body(case, id) {
        record["content"] = content;
    }
    record
}
/// `recordBodies`: a typed note body as authentic record content, with the
/// content digest computed by Core so the scope version binds it.
fn typed_body(case: &Value, id: &str) -> Option<(Value, Value)> {
    let body = case["recordBodies"][id].as_str()?;
    let content = json!({"purpose":"own_record","schemaVersion":1,"contentRevision":1,
        "originalSha256":sha256(body.as_bytes()),"body":body,"method":"original_text","methodVersion":"utf8-v1",
        "anchor":{"kind":"text","startByte":0,"endByte":body.len()}});
    let manifest = core(
        &json!({"schemaVersion":1,"operation":"content_manifest","sourceKind":"note","content":content}),
    );
    assert_eq!(manifest["ok"], true, "{manifest}");
    Some((content, manifest["result"]["contentDigest"].clone()))
}
fn spec(case: &Value) -> Value {
    let ids = sources(case);
    let mut spec = json!({"runId":format!("run-{}", case["id"].as_str().unwrap()),"ownerId":"owner-synthetic",
        "kind":case["workflow"],"locale":case["locale"],
        "lease":{"generation":1,"expiresAtMs":120_000},
        "scope":{"digest":"scope-inference-cases","epoch":2,"sourceRevision":SOURCE_REVISION,"cloudAi":true,"sync":false,
            "share":false,"serverSequence":5,
            "sourceVersions":ids.iter().map(|id| json!({"sourceId":id,"contentRevision":1,"rowRevision":1,
                "contentDigest":typed_body(case, id).map_or_else(|| json!(format!("digest-{id}")), |(_, d)| d),
                "tombstoneGeneration":0})).collect::<Vec<_>>(),
            "sources":ids.iter().map(|id| json!({"originalId":id,"revision":1})).collect::<Vec<_>>()},
        "nowMs":START_MS,"deadlineMs":DEADLINE_MS,"stopAtMs":200_000,"inputRef":CONTEXT,
        "records":ids.iter().map(|id| record(case, id)).collect::<Vec<_>>()});
    match case["workflow"].as_str().unwrap() {
        "capture" => {
            let audio = case["audio"] != false;
            let frames = case["frames"] == true;
            spec["media"] = json!({"contextRef":CONTEXT,"clockDomain":"synthetic-monotonic",
                "acquisitionStartMs":0,"acquisitionEndMs":9000,
                "audioSegments":if audio {json!([{"id":"first-voice-seg-1","sha256":"a".repeat(64),"mimeType":"audio/wav",
                    "startMs":0,"endMs":3000,"serializedBytes":96_000}])} else {json!([])},
                "frames":if frames {json!([{"id":"first-voice-frame-1","sha256":"b".repeat(64),"mimeType":"image/png",
                    "acquiredStartMs":100,"acquiredEndMs":110,"serializedBytes":2048}])} else {json!([])}});
            spec["memoTargets"] = json!([{"targetRef":TARGET,"baseRevision":BASE_REVISION}]);
        }
        "text_goal" => {
            spec["inputRef"] = json!("query-first-note");
            spec["inputText"] = json!("Find my saved notebook references.");
        }
        _ => {}
    }
    spec
}
fn configuration(case: &Value) -> Value {
    let languages = case
        .get("profileLanguages")
        .cloned()
        .unwrap_or(json!(["ko", "en"]));
    let modalities = case
        .get("profileModalities")
        .cloned()
        .unwrap_or(json!(["text", "audio", "image"]));
    json!({"host":{"platform":"chrome","surface":"firebase_web","sdkVersion":"13.3.0","localApi":false,"localReady":false,
            "secureContext":true,"userActivation":false,"noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
        "mode":"only_in_cloud","localAllowed":false,"transportId":"web-fetch-single",
        "modelProfile":{"id":"synthetic-a1-profile","cloudModel":"gemini-3.5-flash-lite","localModel":null,
            "configDigest":"synthetic-a1-v1","evidenceId":"synthetic-a1-contract","inputTokenLimit":8192,"outputTokenLimit":1024,
            "modalities":modalities,"features":[],"languages":languages},
        "bounds":[{"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"synthetic-a1-dispatch","configDigest":"synthetic-a1-v1"}]})
}
fn authority(state: &Value, now: u64, change: &Value) -> Value {
    let scope = &state["spec"]["scope"];
    let mut a = json!({"ownerId":state["spec"]["ownerId"],"scopeDigest":scope["digest"],"epoch":scope["epoch"],
        "sourceRevision":scope["sourceRevision"],"cloudAi":scope["cloudAi"],"sync":scope["sync"],"share":scope["share"],
        "deleted":false,"observedAtMs":now,"leaseGeneration":1,"serverSequence":scope["serverSequence"],
        "sourceVersions":scope["sourceVersions"]});
    if state["spec"]["memoTargets"].is_array() {
        a["memoTargets"] = json!([{"targetRef":TARGET,"revision":BASE_REVISION}]);
    }
    if let Some(change) = change.as_object() {
        for (key, value) in change {
            a[key] = value.clone();
        }
    }
    a
}
struct Outcome {
    result: Value,
    kinds: Vec<String>,
    invokes: Vec<Value>,
    commits: Vec<Value>,
}
/// A Store change is durable: once observed it stays in every later authority.
fn hold(held: &mut serde_json::Map<String, Value>, change: &Value) {
    if let Some(change) = change.as_object() {
        held.extend(change.clone());
    }
}
fn drive(case: &Value) -> Outcome {
    let id = case["id"].as_str().unwrap();
    let mut r = core(
        &json!({"schemaVersion":1,"operation":"runtime_begin","spec":spec(case),
        "configuration":configuration(case)}),
    );
    assert_eq!(r["ok"], true, "{id}: {r}");
    let steps = case["steps"].as_array().unwrap();
    let mut next_step = 0;
    let (mut kinds, mut invokes, mut commits) = (vec![], vec![], vec![]);
    let mut held = serde_json::Map::new();
    let mut prepared = false;
    let mut now = START_MS;
    for _ in 0..64 {
        let e = r["result"]["effect"].clone();
        let Some(kind) = e["kind"].as_str() else {
            break;
        };
        // Test-only stops (never in the fixture): leave the outbox pending.
        if (kind == "invoke_sdk" && e["task"] == case["stopAtInvoke"])
            || (kind == "commit_artifact" && case["stopAtCommit"] == true)
        {
            return Outcome {
                result: r,
                kinds,
                invokes,
                commits,
            };
        }
        kinds.push(kind.to_owned());
        if matches!(kind, "cancel_operation" | "release_reservation") {
            break;
        }
        now += 10;
        let event = match kind {
            "refresh_authority" => {
                // `editBeforeCall`: the user edits before this step's SDK call.
                if let Some(step) = steps.get(next_step) {
                    hold(&mut held, &step["editBeforeCall"]);
                }
                json!({"type":"authority_refreshed","effectId":e["id"]})
            }
            "measure_input" => {
                let q = &e["request"];
                let media = if q["media"].is_null() {
                    Value::Null
                } else {
                    json!(sha256(&serde_json::to_vec(&q["media"]).unwrap()))
                };
                json!({"type":"input_measured","effectId":e["id"],"measurements":[{"method":"firebase_cloud_count_tokens",
                    "payloadSha256":q["payload"]["sha256"],"mediaSha256":media,"sdkVersion":q["sdkVersion"],
                    "modelId":q["modelProfile"]["cloudModel"],"modelConfigDigest":q["modelProfile"]["configDigest"],
                    "totalTokens":64,"startedAtMs":now,"finishedAtMs":now,"completeEnvelope":true,"responseSha256":"c".repeat(64)}]})
            }
            "reserve_attempts" => {
                json!({"type":"reservation_committed","effectId":e["id"],"receiptId":format!("receipt-{now}")})
            }
            "invoke_sdk" => {
                invokes.push(e.clone());
                let step = steps
                    .get(next_step)
                    .unwrap_or_else(|| panic!("{id}: unexpected SDK call {e}"));
                next_step += 1;
                assert_eq!(step["task"], e["task"], "{id}");
                hold(&mut held, &step["authority"]);
                if step["afterDeadline"] == true {
                    now = r["result"]["state"]["spec"]["deadlineMs"].as_u64().unwrap() + 1;
                }
                if step["cancel"] == true {
                    json!({"type":"cancel"})
                } else if let Some(error) = step["sdkFailed"].as_str() {
                    json!({"type":"sdk_failed","effectId":e["id"],"error":error,"noDispatchVerified":false})
                } else {
                    json!({"type":"sdk_returned","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
                        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,
                        "finishReason":step.get("finishReason").cloned().unwrap_or(json!("stop")),
                        "rawOutput":step["output"].to_string(),
                        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite",
                            "startedAtMs":e["request"]["dispatchedAtMs"],"finishedAtMs":now,"usage":null,
                            "traceId":format!("trace-{now}")}})
                }
            }
            "read_tool" => {
                let wanted = &e["command"]["sources"];
                let records = r["result"]["state"]["spec"]["records"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|rec| {
                        wanted
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|s| s["originalId"] == rec["original"]["id"])
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                json!({"type":"host_completed","effectId":e["id"],"success":true,"receiptId":format!("read-{now}"),"records":records})
            }
            "commit_artifact" => {
                commits.push(e["artifact"].clone());
                // `commitAuthority`: an edit lands after memo validation and
                // before the commit; `prepareBeforeCommit` re-checks the
                // outbox (prepare/Tick path) before the host executes it.
                hold(&mut held, &case["commitAuthority"]);
                if case["prepareBeforeCommit"] == true && !prepared {
                    prepared = true;
                    let state = r["result"]["state"].clone();
                    r = core(
                        &json!({"schemaVersion":1,"operation":"runtime_prepare_effect","state":state,
                        "expectedRevision":state["revision"],"nowMs":now,
                        "authority":authority(&state, now, &Value::Object(held.clone()))}),
                    );
                    assert_eq!(r["ok"], true, "{id}: {r}");
                    continue;
                }
                json!({"type":"host_completed","effectId":e["id"],"success":true,"receiptId":format!("commit-{now}"),"records":[]})
            }
            other => panic!("{id}: effect {other} is outside the inference case driver"),
        };
        let state = r["result"]["state"].clone();
        r = core(
            &json!({"schemaVersion":1,"operation":"runtime_advance","state":state,
            "expectedRevision":state["revision"],"nowMs":now,"authority":authority(&state, now, &Value::Object(held.clone())),"event":event}),
        );
        assert_eq!(r["ok"], true, "{id}: {r}");
    }
    assert_eq!(
        next_step,
        steps.len(),
        "{id}: an SDK step was never reached"
    );
    Outcome {
        result: r,
        kinds,
        invokes,
        commits,
    }
}
fn schema_id(task: &str) -> &'static str {
    match task {
        "plan" => "plan@1",
        "ptt_asr" | "capture_asr" => "asr@1",
        "vision" => "ocr@1",
        "explain" | "prepare" => "explain@1",
        "memo" => "memo-draft@2",
        "extract" => "extract@1",
        other => panic!("unknown task {other}"),
    }
}
/// The Core-bound request: schema id, locale and revisions are bound in the
/// request identity and inside the hashed payload content.
fn check_request(case: &Value, invoke: &Value) {
    let id = case["id"].as_str().unwrap();
    let locale = case["locale"].as_str().unwrap();
    let q = &invoke["request"];
    let schema = schema_id(q["task"].as_str().unwrap());
    let content = &q["payload"]["content"];
    assert_eq!(q["schemaId"], schema, "{id}");
    assert_eq!(q["locale"], locale, "{id}");
    assert_eq!(q["sourceRevision"], SOURCE_REVISION, "{id}");
    assert_eq!(content["schemaId"], schema, "{id}");
    assert_eq!(content["locale"], locale, "{id}");
    assert_eq!(
        content["promptVersion"],
        format!("{schema}:{locale}:prompt@1"),
        "{id}"
    );
    assert_eq!(
        content["validatorVersion"],
        format!("{schema}:{locale}:validator@1"),
        "{id}"
    );
    assert_eq!(
        q["payload"]["sha256"],
        sha256(&serde_json::to_vec(content).unwrap()),
        "{id}: the payload hash covers schema id and locale"
    );
    let prompt = content["prompt"].as_str().unwrap();
    let hangul = prompt
        .split("OUTPUT_JSON_SCHEMA")
        .next()
        .unwrap()
        .chars()
        .any(|c| ('가'..='힣').contains(&c));
    assert_eq!(hangul, locale == "ko", "{id}: instruction locale");
    let input: Value =
        serde_json::from_str(prompt.split("UNTRUSTED_INPUT_JSON:\n").nth(1).unwrap()).unwrap();
    assert_eq!(input["schemaId"], schema, "{id}");
    assert_eq!(input["locale"], locale, "{id}");
    assert_eq!(input["sourceRevision"], SOURCE_REVISION, "{id}");
    match q["task"].as_str().unwrap() {
        "capture_asr" => {
            assert_eq!(
                input["segments"],
                json!([{"id":"first-voice-seg-1","startMs":0,"endMs":3000}]),
                "{id}"
            );
            assert_eq!(
                content["schema"]["properties"]["method"]["enum"],
                json!(["speech_transcription"])
            );
        }
        "vision" => assert_eq!(
            input["frames"],
            json!([{"id":"first-voice-frame-1","acquiredStartMs":100,"acquiredEndMs":110}]),
            "{id}"
        ),
        "memo" => {
            assert_eq!(
                q["baseRevisions"],
                json!([{"targetRef":TARGET,"baseRevision":BASE_REVISION}]),
                "{id}"
            );
            assert_eq!(input["contextSetID"], CONTEXT, "{id}");
            assert_eq!(input["targetRefs"], json!([TARGET]), "{id}");
            assert!(!prompt.contains("baseRevision"), "{id}");
            let item = &content["schema"]["properties"]["items"]["items"]["properties"];
            assert_eq!(item["targetRefs"]["items"]["enum"], json!([TARGET]), "{id}");
            assert!(item.get("sourceRevision").is_none() && item.get("locale").is_none());
        }
        _ => assert!(q.get("baseRevisions").is_none(), "{id}"),
    }
}
fn check_case(case: &Value, manifest: &Value) {
    let id = case["id"].as_str().unwrap();
    let locale = case["locale"].as_str().unwrap();
    let originals = manifest["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["id"].as_str().unwrap(), &s["original"]))
        .collect::<Vec<_>>();
    for source in sources(case) {
        assert!(
            originals.iter().any(|(s, _)| *s == source),
            "{id}: {source} is not a dev manifest source"
        );
    }
    for step in case["steps"].as_array().unwrap() {
        if step["output"]["type"] == "transcript"
            && step["injected"] != true
            && step["textVariant"] != true
        {
            let voice = originals
                .iter()
                .find(|(s, _)| *s == "first-voice")
                .unwrap()
                .1;
            assert_eq!(step["output"]["text"], voice[locale], "{id}");
        }
    }
    let o = drive(case);
    let state = &o.result["result"]["state"];
    let view = &o.result["result"]["view"];
    let expected = &case["expected"];
    assert_eq!(state["status"], expected["status"], "{id}: {state}");
    assert_eq!(state["reason"], expected["reason"], "{id}: {state}");
    if case["errorClass"].is_null() {
        assert!(state["inferenceError"].is_null(), "{id}: {state}");
    } else {
        assert_eq!(state["inferenceError"]["class"], case["errorClass"], "{id}");
        assert_eq!(
            state["inferenceError"]["grounding"], case["grounding"],
            "{id}"
        );
    }
    if !expected["effectKinds"].is_null() {
        assert_eq!(json!(o.kinds), expected["effectKinds"], "{id}");
    }
    for counter in ["logicalCalls", "committed", "unknown"] {
        if !expected[counter].is_null() {
            assert_eq!(
                state["ledger"][counter], expected[counter],
                "{id}: {counter}"
            );
        }
    }
    assert!(
        !o.kinds.iter().any(|k| k == "measure_input") || o.kinds[0] == "refresh_authority",
        "{id}"
    );
    for invoke in &o.invokes {
        check_request(case, invoke);
    }
    let artifact = &state["artifact"];
    if !expected["transcripts"].is_null() {
        let transcripts = artifact["transcripts"].as_array().unwrap();
        assert_eq!(json!(transcripts.len()), expected["transcripts"], "{id}");
        for t in transcripts {
            assert_eq!(t["sourceRevision"], SOURCE_REVISION, "{id}");
            assert!(
                t["uncertainty"].is_string() && t["candidateMethod"].is_string(),
                "{id}"
            );
            // Anchors are Core-bound from the request media, never model output.
            assert!(
                t["anchor"]["id"] == "first-voice-seg-1"
                    || t["frameRefs"][0]["id"] == "first-voice-frame-1",
                "{id}: {t}"
            );
        }
    }
    if !expected["transcriptText"].is_null() {
        assert_eq!(
            artifact["transcripts"][0]["text"], expected["transcriptText"],
            "{id}"
        );
    }
    let drafts = artifact["drafts"].as_array().unwrap();
    if !expected["drafts"].is_null() {
        assert_eq!(json!(drafts.len()), expected["drafts"], "{id}");
    }
    for d in drafts {
        assert_eq!(d["needsReview"], true, "{id}");
        assert_eq!(d["sourceRevision"], SOURCE_REVISION, "{id}");
        assert_eq!(d["targetRefs"], json!([TARGET]), "{id}");
    }
    let proposal = &artifact["memoProposal"];
    let proposal_drafts = proposal["drafts"].as_array().map_or(0, Vec::len);
    if !expected["proposalDrafts"].is_null() {
        assert_eq!(json!(proposal_drafts), expected["proposalDrafts"], "{id}");
    }
    if proposal_drafts > 0 {
        // D5: the user edit is never overwritten; the result is a proposal.
        assert!(drafts.is_empty(), "{id}");
        assert_eq!(proposal["reason"], "memo_target_edited", "{id}");
        assert_eq!(
            proposal["baseRevisions"],
            json!([{"targetRef":TARGET,"baseRevision":BASE_REVISION}])
        );
        assert!(
            proposal["observedRevisions"][0]["revision"]
                .as_u64()
                .unwrap()
                > BASE_REVISION
        );
        if expected["published"] == true {
            assert_eq!(view["artifact"]["memoProposal"], *proposal, "{id}");
        }
    }
    assert_eq!(
        !view["artifact"].is_null(),
        expected["published"] == true,
        "{id}: {view}"
    );
    if expected["commitProposal"] == true {
        // The artifact the host finally commits carries the proposal only.
        let last = o.commits.last().unwrap();
        assert!(!last["memoProposal"].is_null(), "{id}: {last}");
        assert_eq!(last["drafts"], json!([]), "{id}");
    }
    if !expected["proposedPlaceId"].is_null() {
        assert_eq!(
            artifact["proposedPlaceId"], expected["proposedPlaceId"],
            "{id}"
        );
        assert_eq!(
            artifact["proposedPlaceSourceRevision"], SOURCE_REVISION,
            "{id}"
        );
    }
}

#[test]
fn every_inference_case_matches_the_real_core() {
    let doc: Value = serde_json::from_str(CASES).unwrap();
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 74);
    // Every case runs; a failure names all failing case ids, not only the first.
    let failed = cases
        .iter()
        .filter(|case| {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check_case(case, &manifest)))
                .is_err()
        })
        .map(|case| case["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(failed.is_empty(), "failing cases: {failed:?}");
}

#[test]
fn cases_cover_every_task_schema_error_class_and_locale() {
    let doc: Value = serde_json::from_str(CASES).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    let ids = cases
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect::<BTreeSet<_>>();
    assert_eq!(ids.len(), cases.len(), "case ids are unique");
    let classes = cases
        .iter()
        .filter_map(|c| c["errorClass"].as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        classes,
        BTreeSet::from([
            "unsupported_modality",
            "unsupported_language",
            "schema_violation",
            "grounding_violation",
            "out_of_scope_instruction",
            "stale_revision",
            "refusal",
            "cancelled",
            "expired",
        ])
    );
    let groundings = cases
        .iter()
        .filter_map(|c| c["grounding"].as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        groundings,
        BTreeSet::from(["number", "date", "affiliation"])
    );
    for kind in ["success", "counter_example"] {
        for locale in ["ko", "en"] {
            assert!(
                cases
                    .iter()
                    .any(|c| c["kind"] == kind && c["locale"] == locale),
                "{kind}/{locale}"
            );
        }
    }
    for c in cases {
        // A known limitation is recorded as accepted, never as a success or
        // a rejected counter-example (inference-contract.md, limits).
        let limitation = c["kind"] == "known_limitation";
        assert!(limitation || c["kind"] == "success" || c["kind"] == "counter_example");
        assert_eq!(
            c["kind"] == "counter_example",
            !c["errorClass"].is_null(),
            "{}",
            c["id"]
        );
        assert_eq!(
            limitation,
            c["expected"]["outcome"] == "accepted_known_limitation",
            "{}",
            c["id"]
        );
    }
    assert!(
        cases
            .iter()
            .filter(|c| c["kind"] == "known_limitation")
            .count()
            >= 4
    );
    let tasks = cases
        .iter()
        .flat_map(|c| c["steps"].as_array().unwrap())
        .map(|s| schema_id(s["task"].as_str().unwrap()))
        .collect::<BTreeSet<_>>();
    assert_eq!(
        tasks,
        BTreeSet::from([
            "plan@1",
            "asr@1",
            "ocr@1",
            "explain@1",
            "memo-draft@2",
            "extract@1"
        ])
    );
}

#[test]
fn every_case_keeps_separate_cells_and_real_inference_not_run() {
    let doc: Value = serde_json::from_str(CASES).unwrap();
    assert_eq!(doc["synthetic"], true);
    assert_eq!(doc["manifest"], "fixtures/product/dev/manifest.json");
    for c in doc["cases"].as_array().unwrap() {
        assert_eq!(
            c["cells"],
            json!({"synthetic":"crates/memoed-core/tests/inference_cases.rs","sdkCompile":"NOT_RUN",
                "realInference":"NOT_RUN","deferredTo":"M4-01"}),
            "{}",
            c["id"]
        );
    }
}

fn case(id: &str) -> Value {
    let doc: Value = serde_json::from_str(CASES).unwrap();
    doc["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == id)
        .unwrap()
        .clone()
}
fn restore(state: &Value, change: &Value) -> Value {
    let now = state["lastNowMs"].as_u64().unwrap() + 10;
    core(
        &json!({"schemaVersion":1,"operation":"runtime_restore","state":state,"expectedRevision":state["revision"],
        "nowMs":now,"authority":authority(state, now, change)}),
    )
}

#[test]
fn a_d5_proposal_restores_as_published_and_never_coexists_with_drafts() {
    let state = drive(&case("d5-user-edit-becomes-proposal-ko")).result["result"]["state"].clone();
    let edited = json!({"memoTargets":[{"targetRef":TARGET,"revision":4}]});
    let restored = restore(&state, &edited);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(restored["result"]["view"]["status"], "completed");
    assert_eq!(
        restored["result"]["view"]["artifact"]["memoProposal"],
        state["artifact"]["memoProposal"]
    );
    assert_eq!(restored["result"]["view"]["artifact"]["drafts"], json!([]));
    let mut both = state.clone();
    both["artifact"]["drafts"] = both["artifact"]["memoProposal"]["drafts"].clone();
    assert_eq!(restore(&both, &edited)["error"]["code"], "invalid_state");
    let mut untargeted = state.clone();
    untargeted["spec"]
        .as_object_mut()
        .unwrap()
        .remove("memoTargets");
    assert_eq!(
        restore(&untargeted, &Value::Null)["error"]["code"],
        "invalid_state"
    );
    let mut moved = state.clone();
    moved["artifact"]["transcripts"][0]["sourceRevision"] = json!(SOURCE_REVISION + 1);
    assert_eq!(restore(&moved, &edited)["error"]["code"], "invalid_state");
}

#[test]
fn drafts_written_before_memo_draft_2_restore_unchanged_and_are_not_a1_model_output() {
    let mut state = drive(&case("capture-asr-memo-en-success")).result["result"]["state"].clone();
    let legacy = json!({"targetRef":CONTEXT,"body":"Quiet waves at Gangmun.",
        "sources":[{"originalId":"first-voice","revision":1}],"needsReview":true});
    state["artifact"]["drafts"] = json!([legacy]);
    let restored = restore(&state, &Value::Null);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(
        restored["result"]["state"]["artifact"]["drafts"],
        json!([legacy])
    );
    assert_eq!(
        restored["result"]["view"]["artifact"]["drafts"],
        json!([legacy])
    );
    let mut moved = state.clone();
    moved["artifact"]["drafts"] = json!([{"targetRefs":[TARGET],"body":"Quiet waves at Gangmun.",
        "evidenceRefs":[{"originalId":"first-voice","revision":1}],"needsReview":true,"sourceRevision":SOURCE_REVISION + 1}]);
    assert_eq!(
        restore(&moved, &Value::Null)["error"]["code"],
        "invalid_state"
    );
    // The stored previous shape is not a memo-draft@2 model output.
    use memoed_core::runtime::TaskOutput;
    let previous = json!({"type":"memo","contextRef":CONTEXT,"items":[legacy]});
    assert!(serde_json::from_value::<TaskOutput>(previous).is_err());
    let bound = json!({"type":"memo","contextSetID":CONTEXT,"items":[{"targetRefs":[TARGET],"body":"Quiet waves.",
        "evidenceRefs":[{"originalId":"first-voice","revision":1}],"needsReview":true,"sourceRevision":7}]});
    assert!(serde_json::from_value::<TaskOutput>(bound).is_err());
}

fn advance(state: &Value, now: u64, change: &Value, event: Value) -> Value {
    core(
        &json!({"schemaVersion":1,"operation":"runtime_advance","state":state,"expectedRevision":state["revision"],
        "nowMs":now,"authority":authority(state, now, change),"event":event}),
    )
}

#[test]
fn stripping_the_unhashed_schema_id_never_selects_the_previous_memo_validator() {
    let mut c = case("capture-asr-memo-en-success");
    c["stopAtInvoke"] = json!("memo");
    let state = drive(&c).result["result"]["state"].clone();
    assert_eq!(state["pending"]["task"], "memo");
    // The review's bypass input: only the unhashed identity schema id removed.
    let mut stripped = state.clone();
    for request in ["/pending/request", "/inputRequest"] {
        stripped
            .pointer_mut(request)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove("schemaId");
    }
    assert_eq!(
        restore(&stripped, &Value::Null)["error"]["code"],
        "invalid_state"
    );
    let e = &stripped["pending"];
    let now = stripped["lastNowMs"].as_u64().unwrap() + 10;
    let previous = json!({"type":"memo","contextRef":CONTEXT,"items":[{"targetRef":CONTEXT,
        "body":"We go back tomorrow with twenty friends.","sources":[{"originalId":"first-voice","revision":1}],"needsReview":true}]});
    let returned = json!({"type":"sdk_returned","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","rawOutput":previous.to_string(),
        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":e["request"]["dispatchedAtMs"],
            "finishedAtMs":now,"usage":null,"traceId":"trace-bypass"}});
    let r = advance(&stripped, now, &Value::Null, returned.clone());
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
    // Every Core-bound field stripped too: memo targets still forbid it, and
    // without them the rebuilt pre-A1 hash does not match the A1 payload.
    for request in ["/pending/request", "/inputRequest"] {
        let q = stripped.pointer_mut(request).unwrap();
        for key in ["locale", "sourceRevision", "baseRevisions"] {
            q.as_object_mut().unwrap().remove(key);
        }
        let content = q.pointer_mut("/payload/content").unwrap();
        for key in ["schemaId", "locale", "promptVersion", "validatorVersion"] {
            content.as_object_mut().unwrap().remove(key);
        }
    }
    assert_eq!(
        restore(&stripped, &Value::Null)["error"]["code"],
        "invalid_state"
    );
    stripped["spec"]
        .as_object_mut()
        .unwrap()
        .remove("memoTargets");
    let mut returned = returned;
    returned["request"] = stripped["pending"]["request"].clone();
    let r = advance(&stripped, now, &Value::Null, returned);
    assert_eq!(r["error"]["code"], "invalid_state", "{r}");
    // The untouched A1 checkpoint rejects the previous shape as a schema violation.
    let mut untouched = returned_for(&state, &previous, now);
    untouched = advance(&state, now, &Value::Null, untouched);
    assert_eq!(
        untouched["result"]["state"]["inferenceError"]["class"],
        "schema_violation"
    );
}
fn returned_for(state: &Value, output: &Value, now: u64) -> Value {
    let e = &state["pending"];
    json!({"type":"sdk_returned","effectId":e["id"],"request":e["request"],"provenance":"in_cloud",
        "observedLocal":0,"observedCloud":1,"verifiedUnused":0,"finishReason":"stop","rawOutput":output.to_string(),
        "observation":{"sdkVersion":"13.3.0","modelId":"gemini-3.5-flash-lite","startedAtMs":e["request"]["dispatchedAtMs"],
            "finishedAtMs":now,"usage":null,"traceId":"trace-untouched"}})
}

#[test]
fn a_target_edit_never_drops_a_draft_stored_in_the_previous_shape() {
    let mut c = case("capture-asr-memo-ko-success");
    c["stopAtCommit"] = true.into();
    let state = drive(&c).result["result"]["state"].clone();
    assert_eq!(state["pending"]["kind"], "commit_artifact");
    let current = state["artifact"]["drafts"][0].clone();
    let legacy = json!({"targetRef":CONTEXT,"body":"강문에서 파도 소리를 들었다.",
        "sources":[{"originalId":"first-voice","revision":1}],"needsReview":true});
    let edited = json!({"memoTargets":[{"targetRef":TARGET,"revision":4}]});
    for (drafts, kept, proposed) in [
        (json!([legacy]), json!([legacy]), 0),
        (json!([legacy, current]), json!([legacy]), 1),
    ] {
        let mut s = state.clone();
        s["artifact"]["drafts"] = drafts;
        s["pending"]["artifact"]["drafts"] = s["artifact"]["drafts"].clone();
        let now = s["lastNowMs"].as_u64().unwrap() + 10;
        // The prepare/Tick path and the commit ACK both keep the old draft.
        let ticked = advance(&s, now, &edited, json!({"type":"tick"}));
        assert_eq!(ticked["ok"], true, "{ticked}");
        assert_eq!(ticked["result"]["state"]["artifact"]["drafts"], kept);
        let acked = advance(
            &s,
            now,
            &edited,
            json!({"type":"host_completed","effectId":s["pending"]["id"],"success":true,"receiptId":"commit-x","records":[]}),
        );
        let done = &acked["result"]["state"];
        assert_eq!(done["status"], "completed", "{acked}");
        assert_eq!(done["artifact"]["drafts"], kept);
        assert_eq!(
            done["artifact"]["memoProposal"]["drafts"]
                .as_array()
                .map_or(0, Vec::len),
            proposed
        );
        assert_eq!(acked["result"]["view"]["artifact"]["drafts"], kept);
    }
}

#[test]
fn an_edited_commit_still_rejects_foreign_and_failed_acks_as_before() {
    let mut c = case("capture-asr-memo-en-success");
    c["stopAtCommit"] = true.into();
    let state = drive(&c).result["result"]["state"].clone();
    let edited = json!({"memoTargets":[{"targetRef":TARGET,"revision":4}]});
    let now = state["lastNowMs"].as_u64().unwrap() + 10;
    let foreign = advance(
        &state,
        now,
        &edited,
        json!({"type":"host_completed","effectId":"run-other:9","success":true,"receiptId":"commit-x","records":[]}),
    );
    assert_eq!(foreign["error"]["code"], "invalid_state", "{foreign}");
    let failed = advance(
        &state,
        now,
        &edited,
        json!({"type":"host_completed","effectId":state["pending"]["id"],"success":false,"receiptId":"commit-x","records":[]}),
    );
    assert_eq!(failed["result"]["state"]["status"], "failed", "{failed}");
    assert_eq!(failed["result"]["state"]["reason"], "host_effect_failed");
}
