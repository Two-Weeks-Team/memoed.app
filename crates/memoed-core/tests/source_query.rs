use memoed_core::process_json;
use serde_json::{Value, json};
fn source() -> Value {
    serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json")).unwrap()
        ["source"]
        .clone()
}
fn query(sources: Vec<Value>, text: &str, time: Value) -> Value {
    let ids: Vec<Value> = sources.iter().map(|s| s["id"].clone()).collect();
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":text,"sourceIds":ids,"timeFilter":time,"limit":8,"includeSamples":true},"sources":sources,"indexHits":[]});
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}
#[test]
fn reference_text_with_no_place_remains_searchable_and_is_never_a_confirmed_visit() {
    let r = query(vec![source()], "참고", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["status"], "matches");
    assert_eq!(r["result"]["cards"][0]["purpose"], "reference");
    assert_eq!(r["result"]["cards"][0]["visitStatus"], "unconfirmed");
    assert!(r["result"]["cards"][0]["placeId"].is_null());
}
#[test]
fn unknown_dates_do_not_match_a_time_filter_using_observed_or_recorded_time() {
    let request = json!({"schemaVersion":1,"operation":"time_range","precision":"day","local":"2026-11-14","zone":"Etc/UTC"});
    let range: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    let r = query(vec![source()], "참고", range["result"].clone());
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
    assert_eq!(r["result"]["unknownTimeCount"], 1);
    let mut unknown = range["result"].clone();
    unknown["zone"] = Value::Null;
    unknown["status"] = json!("unknown_timezone");
    unknown["startUtcMs"] = Value::Null;
    unknown["endUtcMs"] = Value::Null;
    unknown["resolvedLocal"] = Value::Null;
    let r = query(vec![source()], "참고", unknown);
    assert_eq!(r["result"]["status"], "needs_time_resolution");
}
#[test]
fn hidden_deleted_sources_and_duplicate_lineage_do_not_inflate_evidence() {
    let s = source();
    let mut duplicate = s.clone();
    duplicate["id"] = json!("duplicate");
    let r = query(vec![s.clone(), duplicate], "참고", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"].as_array().unwrap().len(), 1);
    assert_eq!(r["result"]["duplicateLineageCount"], 1);
    let mut hidden = s;
    hidden["status"] = json!("hidden");
    let r = query(vec![hidden], "참고", Value::Null);
    assert_eq!(r["result"]["cards"], json!([]));
}
#[test]
fn an_empty_query_requires_input_and_never_silently_browses_every_source() {
    let r = query(vec![source()], " \t", Value::Null);
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["status"], "needs_query");
    assert_eq!(r["result"]["cards"], json!([]));
}
#[test]
fn stale_or_out_of_scope_index_hits_cannot_bypass_current_source_validation() {
    let s = source();
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":"not present","sourceIds":[s["id"]],"timeFilter":null,"limit":8,"includeSamples":true},"sources":[s],"indexHits":[{"sourceId":"source-synthetic","version":{"rowRevision":6,"contentRevision":1,"sourceEpoch":3}},{"sourceId":"outside","version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":1}}]});
    let r: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
    assert_eq!(r["result"]["rejectedIndexHits"], 2);
}
#[test]
fn samples_are_excluded_by_default_and_results_do_not_turn_plan_text_into_a_visit() {
    let mut s = source();
    s["content"]["purpose"] = json!("plan");
    let r = query(vec![s.clone()], "참고", Value::Null);
    assert_eq!(r["result"]["cards"][0]["purpose"], "plan");
    assert_eq!(r["result"]["cards"][0]["visitStatus"], "unconfirmed");
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":{"ownerId":"owner-synthetic","query":"참고","sourceIds":[s["id"]],"timeFilter":null,"limit":8},"sources":[s]});
    let r: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["result"]["cards"], json!([]));
}

fn run_search(sources: Vec<Value>, text: &str, index_hits: Option<Value>) -> Value {
    let ids: Vec<_> = sources.iter().map(|s| s["id"].clone()).collect();
    let mut spec = json!({"ownerId":"owner-synthetic","query":text,"sourceIds":ids,"limit":8,"includeSamples":true});
    if index_hits.is_some() {
        spec["candidateMode"] = json!("index");
    }
    let request = json!({"schemaVersion":1,"operation":"source_search","spec":spec,
                         "sources":sources,"indexHits":index_hits.unwrap_or_else(|| json!([]))});
    serde_json::from_slice(&process_json(&serde_json::to_vec(&request).unwrap())).unwrap()
}

fn text_source(id: &str, body: &str) -> Value {
    let mut s = source();
    let hash = memoed_core::content::sha256(body.as_bytes());
    s["id"] = json!(id);
    s["original"]["sha256"] = json!(hash);
    s["original"]["bytes"] = json!(body.len());
    s["content"]["originalSha256"] = json!(hash);
    s["content"]["body"] = json!(body);
    s["content"]["anchor"]["endByte"] = json!(body.len());
    s
}

#[test]
fn normalization_returns_offsets_in_the_unmodified_body() {
    let golden: Value = serde_json::from_str(include_str!(
        "../../../packages/index/tests/retrieval-cases.json"
    ))
    .unwrap();
    for case in golden["cases"].as_array().unwrap() {
        let body = case["body"].as_str().unwrap();
        let response = run_search(
            vec![text_source("normalized", body)],
            case["query"].as_str().unwrap(),
            None,
        );
        assert_eq!(response["ok"], true, "{case}: {response}");
        let bounds = &case["range"];
        let cards = &response["result"]["cards"];
        if bounds.is_null() {
            assert_eq!(*cards, json!([]), "{case}");
            continue;
        }
        assert_eq!(cards.as_array().unwrap().len(), 1, "{case}: {response}");
        assert_eq!(
            cards[0]["matchRange"],
            json!({
                "startByte":bounds[0],"endByte":bounds[1],"startUtf16":bounds[2],"endUtf16":bounds[3]
            }),
            "{case}"
        );
    }
}

#[test]
fn a_late_excerpt_match_maps_to_absolute_original_bytes_only_for_original_text() {
    let body = format!("{}👩‍💻 CAFÉ", "x ".repeat(300));
    let mut s = text_source("excerpt", &body);
    s["kind"] = json!("web");
    s["content"]["method"] = json!("original_text_excerpt");
    let original = format!("before body: {body} and after");
    let hash = memoed_core::content::sha256(original.as_bytes());
    s["content"]["anchor"] = json!({"kind":"text","startByte":13,"endByte":631});
    s["content"]["originalSha256"] = json!(hash);
    s["original"]["sha256"] = json!(hash);
    s["original"]["bytes"] = json!(original.len());
    let r = run_search(vec![s.clone()], "café", None);
    let card = &r["result"]["cards"][0];
    assert_eq!(
        card["matchRange"],
        json!({"startByte":612,"endByte":618,"startUtf16":606,"endUtf16":611})
    );
    assert_eq!(
        card["originalTextRange"],
        json!({"startByte":625,"endByte":631})
    );
    assert_eq!(card["originalAnchor"], s["content"]["anchor"]);
    assert_eq!(card["originalSha256"], s["original"]["sha256"]);
    assert_eq!(&original[625..631], "CAFÉ");
    assert_eq!(card["sourceKind"], "web");
    assert_eq!(card["sourceOrigin"], "attested_own_import");
    assert!(card["excerpt"].as_str().unwrap().ends_with("CAFÉ"));
    assert!(card["excerpt"].as_str().unwrap().len() <= 512);
    assert_eq!(card["excerptTruncated"], true);

    s["rowRevision"] = json!(2);
    s["correction"] = json!({"revision":2,"baseContentRevision":1,"recordedAtMs":1794691000000_i64,"body":"💡 바로잡음"});
    let old_hit = json!([{"sourceId":"excerpt","version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":3}}]);
    let stale = run_search(vec![s.clone()], "바로잡음", Some(old_hit));
    assert_eq!(stale["result"]["cards"], json!([]));
    assert_eq!(stale["result"]["rejectedIndexHits"], 1);
    let r = run_search(vec![s.clone()], "바로잡음", None);
    let card = &r["result"]["cards"][0];
    assert_eq!(card["matchOrigin"], "user_correction");
    assert_eq!(card["correctionRevision"], 2);
    assert_eq!(
        card["matchRange"],
        json!({"startByte":5,"endByte":17,"startUtf16":3,"endUtf16":7})
    );
    assert_eq!(card["originalTextRange"], Value::Null);
    assert_eq!(card["originalAnchor"], s["content"]["anchor"]);
    assert_eq!(
        run_search(vec![s], "café", None)["result"]["cards"],
        json!([])
    );
}

#[test]
fn indexed_candidates_require_current_scope_revision_text_and_access() {
    let current = text_source("current", "주차는 불편");
    let other = text_source("no-hit", "주차 기록");
    let mut revoked = text_source("revoked", "주차 불편");
    revoked["status"] = json!("access_revoked");
    revoked["original"] = Value::Null;
    revoked["content"] = Value::Null;
    let mut unanalyzed = text_source("no-text", "synthetic original");
    unanalyzed["content"] = Value::Null;
    let hit = |id: &str, row: u64, content: u64, epoch: u64| {
        json!({
            "sourceId":id,"version":{"rowRevision":row,"contentRevision":content,"sourceEpoch":epoch}
        })
    };
    let sources = vec![current, other, revoked, unanalyzed];
    let r = run_search(
        sources.clone(),
        "주차",
        Some(json!([
            hit("current", 2, 1, 3),
            hit("current", 1, 2, 3),
            hit("current", 1, 1, 2),
            hit("outside", 1, 1, 3),
            hit("revoked", 1, 1, 3),
            hit("no-text", 1, 1, 3)
        ])),
    );
    assert_eq!(r["result"]["cards"], json!([]), "{r}");
    assert_eq!(r["result"]["rejectedIndexHits"], 6);
    assert_eq!(r["result"]["sourcesWithoutText"], 1);
    let r = run_search(
        sources.clone(),
        "주차",
        Some(json!([hit("current", 1, 1, 3), hit("current", 1, 1, 3)])),
    );
    assert_eq!(r["result"]["cards"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(r["result"]["cards"][0]["sourceId"], "current");
    assert_eq!(
        r["result"]["cards"][0]["version"],
        json!({"rowRevision":1,"contentRevision":1,"sourceEpoch":3})
    );
    assert_eq!(
        run_search(sources.clone(), "주차", Some(json!([])))["result"]["cards"],
        json!([])
    );
    assert_eq!(
        run_search(sources, "불편하다", Some(json!([hit("current", 1, 1, 3)])))["result"]["cards"],
        json!([])
    );
}

#[test]
fn same_scope_hit_cannot_authorize_another_owner() {
    let mut s = text_source("other-owner", "주차");
    s["ownerId"] = json!("not-the-request-owner");
    let hit = json!([{"sourceId":"other-owner","version":{"rowRevision":1,"contentRevision":1,"sourceEpoch":3}}]);
    assert_eq!(run_search(vec![s], "주차", Some(hit))["ok"], false);
}

#[test]
fn synthetic_extraction_keeps_its_acquisition_anchor_and_access_state() {
    let mut s = text_source("audio", "숙소 주차");
    s["kind"] = json!("audio");
    s["origin"] = json!("own_capture");
    s["content"]["purpose"] = json!("own_record");
    s["content"]["method"] = json!("asr");
    s["content"]["anchor"] = json!({"kind":"audio","startMs":1000,"endMs":3000});
    s["original"]["availability"] = json!("other_device");
    s["original"]["handle"] = Value::Null;
    let r = run_search(vec![source(), s], "주차", None);
    let card = &r["result"]["cards"][0];
    assert_eq!(card["purpose"], "own_record");
    assert_eq!(card["matchOrigin"], "extraction");
    assert_eq!(card["originalAvailability"], "other_device");
    assert_eq!(card["originalTextRange"], Value::Null);
    assert_eq!(
        card["originalAnchor"],
        json!({"kind":"audio","startMs":1000,"endMs":3000})
    );
    assert_eq!(
        card["matchRange"],
        json!({"startByte":7,"endByte":13,"startUtf16":3,"endUtf16":5})
    );
}

#[test]
fn at_most_eight_unique_lineages_are_returned_in_stable_tie_order() {
    let mut sources: Vec<_> = (0..9)
        .rev()
        .map(|i| text_source(&format!("card-{i}"), &format!("주차 {i}")))
        .collect();
    sources.push(text_source("z-copy", "주차 0"));
    let r = run_search(sources, "주차", None);
    let ids: Vec<_> = r["result"]["cards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["sourceId"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        [
            "card-0", "card-1", "card-2", "card-3", "card-4", "card-5", "card-6", "card-7"
        ]
    );
    assert_eq!(r["result"]["duplicateLineageCount"], 1);
    assert_eq!(r["result"]["truncated"], true);
}

#[test]
fn fts_candidates_get_one_group_per_word_and_keep_particle_alternatives() {
    let request = |text: &str| {
        let input = json!({"schemaVersion":1,"operation":"source_search_terms","text":text});
        serde_json::from_slice::<Value>(&process_json(&serde_json::to_vec(&input).unwrap()))
            .unwrap()
    };
    let query = request("바닷가는 CAFÉ cafe\u{301}");
    let bare = request("바닷가");
    let caf = request("café");
    assert_eq!(query["ok"], true, "{query}");
    let groups = query["result"].as_array().unwrap();
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0], caf["result"][0]);
    assert_eq!(groups[1].as_array().unwrap().len(), 2);
    assert_eq!(groups[1][1], bare["result"][0][0]);
    assert_ne!(groups[1][0], groups[1][1]);
    for token in groups.iter().flat_map(|group| group.as_array().unwrap()) {
        let key = token.as_str().unwrap();
        assert!(key.starts_with('m') && key.len() == 65);
        assert!(key[1..].bytes().all(|b| b.is_ascii_hexdigit()));
    }
    assert_eq!(request("****\"")["result"], json!([]));
    assert_eq!(
        request(&"x".repeat(32_769))["error"]["code"],
        "invalid_field"
    );
}

#[test]
fn merged_search_partitions_match_full_rank_lineage_and_coverage() {
    let call = |input: Value| {
        serde_json::from_slice::<Value>(&process_json(&serde_json::to_vec(&input).unwrap()))
            .unwrap()
    };
    let mut sources: Vec<_> = (0..11)
        .map(|i| text_source(&format!("partition-{i:02}"), &format!("합성 참고 {i}")))
        .collect();
    sources[9]["content"] = sources[0]["content"].clone();
    sources[9]["original"] = sources[0]["original"].clone();
    sources[10]["content"] = Value::Null;
    let ids: Vec<_> = sources.iter().map(|s| &s["id"]).collect();
    let resolved = call(json!({"schemaVersion":1,"operation":"time_range",
                              "precision":"day","local":"2026-11-18","zone":"Etc/UTC"}));
    let unresolved = call(json!({"schemaVersion":1,"operation":"time_range",
                                "precision":"day","local":"2026-11-18"}));
    for (query, time) in [
        ("합성", Value::Null),
        ("", Value::Null),
        ("missing", Value::Null),
        ("합성", resolved["result"].clone()),
        ("합성", unresolved["result"].clone()),
    ] {
        let mut spec = json!({"ownerId":"owner-synthetic","query":query,
                              "sourceIds":ids,"limit":2,"timeFilter":time,"includeSamples":true});
        let search = |spec: &Value, rows: &[Value]| {
            let response = call(json!({"schemaVersion":1,"operation":"source_search",
                                       "spec":spec,"sources":rows}));
            assert_eq!(response["ok"], true, "{response}");
            response["result"].clone()
        };
        let full = search(&spec, &sources);
        spec["limit"] = json!(8);
        let batches: Vec<_> = sources.chunks(8).map(|rows| search(&spec, rows)).collect();
        let merged = call(json!({"schemaVersion":1,"operation":"source_search_merge",
                                 "limit":2,"batches":batches}));
        assert_eq!(merged["ok"], true, "{merged}");
        assert_eq!(merged["result"], full, "{query}: {time}");
    }
}
