use memoed_core::{MAX_INPUT_BYTES, content::sha256, process_json, process_original_bytes};
use serde_json::{Value, json};

fn call(request: Value) -> Value {
    serde_json::from_slice(&process_json(request.to_string().as_bytes())).unwrap()
}

fn source(original: &str, body: &str, start: usize) -> Value {
    let hash = sha256(original.as_bytes());
    let mut source: Value =
        serde_json::from_str::<Value>(include_str!("../../../fixtures/core/source-flow.json"))
            .unwrap()["source"]
            .clone();
    source["kind"] = json!("web");
    source["original"]["sha256"] = json!(hash);
    source["original"]["bytes"] = json!(original.len());
    source["content"]["originalSha256"] = json!(hash);
    source["content"]["body"] = json!(body);
    source["content"]["method"] = json!("original_text_excerpt");
    source["content"]["anchor"] =
        json!({"kind":"text","startByte":start,"endByte":start+body.len()});
    source
}

fn request(source: &Value, query: &str, original: &str) -> Value {
    let search = call(json!({"schemaVersion":1,"operation":"source_search",
        "spec":{"ownerId":source["ownerId"],"sourceIds":[source["id"]],"query":query,
            "limit":1,"includeSamples":true},"sources":[source]}));
    let card = &search["result"]["cards"][0];
    assert_eq!(search["result"]["status"], "matches", "{search}");
    json!({"schemaVersion":1,"operation":"source_original_resolve","ownerId":source["ownerId"],
        "expectedGeneration":3,"currentGeneration":3,"source":source,"card":card,"originalText":original})
}

#[test]
fn opens_exact_stored_web_quote_in_original_coordinates() {
    let original = "\u{feff}앞😀 Cafe\u{301} 주차 뒤";
    let body = "Cafe\u{301} 주차";
    let source = source(original, body, 11);
    let open = request(&source, "café", original);
    let result = call(open.clone());
    assert_eq!(
        result["result"],
        json!({"status":"local","target":{"kind":"text",
        "startByte":11,"endByte":17,"startUtf16":5,"endUtf16":10,"quote":"Cafe\u{301}"}}),
        "{result}"
    );

    let mut wrong = open.clone();
    wrong["originalText"] = json!("\u{feff}앞😀 Cafe\u{301} 주차 밖");
    assert_eq!(call(wrong)["error"]["code"], "original_mismatch");
    let mut wrong = open;
    wrong["card"]["matchRange"]["startUtf16"] = json!(1);
    assert_eq!(call(wrong)["error"]["code"], "original_mismatch");

    // A digest can still describe the true original even if extraction lied
    // about which bytes it quoted. The Source metadata alone accepts this.
    let forged = self::source(original, "Fake\u{301} 주차", 11);
    let response = call(request(&forged, "faké", original));
    assert_eq!(response["error"]["code"], "original_mismatch", "{response}");
}

#[test]
fn rechecks_store_selection_and_keeps_correction_offsets_out_of_originals() {
    let original = "앞😀 옛날 주차 뒤";
    let mut source = source(original, "옛날 주차", 8);
    let mut open = request(&source, "주차", original);
    open["originalText"] = Value::Null;
    assert_eq!(
        call(open.clone())["result"],
        json!({"status":"verification_required"})
    );
    open["currentGeneration"] = json!(4);
    assert_eq!(call(open.clone())["result"], json!({"status":"stale"}));
    open["currentGeneration"] = json!(3);
    open["source"]["status"] = json!("hidden");
    assert_eq!(call(open.clone())["result"], json!({"status":"denied"}));
    open["source"] = source.clone();
    open["source"]["original"]["availability"] = json!("other_device");
    open["source"]["original"]["handle"] = Value::Null;
    assert_eq!(
        call(open.clone())["result"],
        json!({"status":"other_device"})
    );
    open["source"]["origin"] = json!("shared");
    assert_eq!(call(open)["result"], json!({"status":"denied"}));

    source["rowRevision"] = json!(2);
    source["recordedAtMs"] = json!(1794691000001_i64);
    source["correction"] = json!({"body":"새로운 계획입니다","revision":1,
        "baseContentRevision":1,"recordedAtMs":1794691000001_i64});
    let mut current = request(&source, "계획입니다", original);
    let result = call(current.clone());
    assert_eq!(
        result["result"],
        json!({"status":"local","target":{"kind":"text",
        "startByte":8,"endByte":21,"startUtf16":4,"endUtf16":9,"quote":"옛날 주차"}}),
        "{result}"
    );
    current["card"]["correctionRevision"] = Value::Null;
    assert_eq!(call(current)["result"], json!({"status":"stale"}));
}

#[test]
fn model_times_cannot_open_an_original_without_acquisition_evidence() {
    let mut audio = source("synthetic original", "주차", 0);
    audio["kind"] = json!("audio");
    audio["content"]["method"] = json!("asr");
    audio["content"]["anchor"] = json!({"kind":"audio","startMs":1270,"endMs":1490});
    let open = request(&audio, "주차", "synthetic original");
    assert_eq!(call(open)["result"], json!({"status":"unverified_anchor"}));
}

#[test]
fn whole_recording_anchor_requires_host_byte_and_duration_verification() {
    let mut audio = source("synthetic original", "gate code 8462", 0);
    audio["kind"] = json!("audio");
    audio["content"]["method"] = json!("asr");
    audio["content"]["anchor"] = json!({"kind":"audio","startMs":0,"endMs":1000});
    let mut open = request(&audio, "8462", "synthetic original");
    open["originalText"] = Value::Null;
    assert_eq!(
        call(open.clone())["result"],
        json!({"status":"audio_original_required","startMs":0,"endMs":1000})
    );
    open["currentGeneration"] = json!(4);
    assert_eq!(call(open)["result"], json!({"status":"stale"}));
}

#[test]
fn raw_original_transport_retains_utf8_validation_hash_and_input_bounds() {
    let original = "\u{feff}앞😀 Cafe\u{301} 주차 뒤";
    let source = source(original, "Cafe\u{301} 주차", 11);
    let request = request(&source, "café", original);
    let expected = call(request.clone());
    let check = |request: &Value, bytes| {
        serde_json::from_slice::<Value>(&process_original_bytes(
            request.to_string().as_bytes(),
            bytes,
        ))
        .unwrap()
    };
    assert_eq!(
        check(&request, original.as_bytes())["error"]["code"],
        "invalid_field"
    );
    let mut request = request;
    request["originalText"] = Value::Null;
    assert_eq!(check(&request, original.as_bytes()), expected);
    assert_eq!(
        check(&request, b"wrong")["error"]["code"],
        "original_mismatch"
    );
    assert_eq!(check(&request, &[0xff])["error"]["code"], "invalid_utf8");
    assert_eq!(
        check(&request, &vec![b'a'; MAX_INPUT_BYTES + 1])["error"]["code"],
        "input_too_large"
    );
}
