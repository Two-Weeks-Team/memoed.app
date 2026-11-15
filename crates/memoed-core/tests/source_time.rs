use memoed_core::process_json;
use serde_json::{Value, json};
fn call(precision: &str, local: &str, zone: Value, resolution: &str) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(&json!({"schemaVersion":1,"operation":"time_range","precision":precision,"local":local,"zone":zone,"resolution":resolution})).unwrap())).unwrap()
}
#[test]
fn a_civil_day_spans_real_dst_boundaries_instead_of_fixed_twenty_four_hours() {
    let spring = call("day", "2026-03-08", json!("America/New_York"), "reject");
    assert_eq!(spring["ok"], true, "{spring}");
    let r = &spring["result"];
    assert_eq!(r["status"], "resolved");
    assert_eq!(
        r["endUtcMs"].as_i64().unwrap() - r["startUtcMs"].as_i64().unwrap(),
        23 * 60 * 60 * 1000
    );
    let autumn = call("day", "2026-11-01", json!("America/New_York"), "reject");
    let r = &autumn["result"];
    assert_eq!(
        r["endUtcMs"].as_i64().unwrap() - r["startUtcMs"].as_i64().unwrap(),
        25 * 60 * 60 * 1000
    );
    assert_eq!(r["precision"], "day");
    assert_eq!(r["local"], "2026-11-01");
    assert!(r["tzdbVersion"].as_str().unwrap().starts_with("2026"));
}
#[test]
fn ambiguous_local_time_requires_a_choice_and_keeps_the_original_local_value() {
    let unresolved = call(
        "minute",
        "2026-11-01T01:30",
        json!("America/New_York"),
        "reject",
    );
    assert_eq!(unresolved["ok"], true, "{unresolved}");
    assert_eq!(unresolved["result"]["status"], "needs_resolution");
    assert!(unresolved["result"]["startUtcMs"].is_null());
    let earlier = call(
        "minute",
        "2026-11-01T01:30",
        json!("America/New_York"),
        "earlier",
    );
    let later = call(
        "minute",
        "2026-11-01T01:30",
        json!("America/New_York"),
        "later",
    );
    assert_eq!(
        later["result"]["startUtcMs"].as_i64().unwrap()
            - earlier["result"]["startUtcMs"].as_i64().unwrap(),
        60 * 60 * 1000
    );
    assert_eq!(later["result"]["local"], "2026-11-01T01:30");
    assert_eq!(later["result"]["resolution"], "later");
}
#[test]
fn unknown_timezone_and_invalid_dates_never_fall_back_to_observed_or_display_time() {
    let unknown = call("day", "2026-11-14", Value::Null, "reject");
    assert_eq!(unknown["ok"], true, "{unknown}");
    assert_eq!(unknown["result"]["status"], "unknown_timezone");
    assert!(unknown["result"]["startUtcMs"].is_null());
    assert_eq!(
        call("day", "2026-02-30", json!("Etc/UTC"), "reject")["ok"],
        false
    );
    assert_eq!(
        call("day", "2026-11-14", json!("Invented/Timezone"), "reject")["ok"],
        false
    );
    assert_eq!(
        call(
            "minute",
            "2026-03-08T02:30",
            json!("America/New_York"),
            "reject"
        )["result"]["status"],
        "needs_resolution"
    );
}
#[test]
fn month_and_year_precision_preserve_calendar_extent_and_reject_extra_fields() {
    let month = call("month", "2026-02", json!("Etc/UTC"), "reject");
    assert_eq!(month["ok"], true, "{month}");
    assert_eq!(
        month["result"]["endUtcMs"].as_i64().unwrap()
            - month["result"]["startUtcMs"].as_i64().unwrap(),
        28 * 24 * 60 * 60 * 1000
    );
    assert_eq!(
        call("year", "2026", json!("Etc/UTC"), "reject")["result"]["precision"],
        "year"
    );
    assert_eq!(
        call("day", "2026-02-01T00:00", json!("Etc/UTC"), "reject")["ok"],
        false
    );
    let bad = json!({"schemaVersion":1,"operation":"time_range","precision":"day","local":"2026-11-14","zone":"Etc/UTC","resolution":"reject","fallbackToAllTime":true});
    let response: Value =
        serde_json::from_slice(&process_json(&serde_json::to_vec(&bad).unwrap())).unwrap();
    assert_eq!(response["ok"], false);
}
#[test]
fn calendar_buckets_do_not_silently_ignore_an_irrelevant_fold_choice() {
    assert_eq!(
        call("day", "2026-11-01", json!("America/New_York"), "earlier")["ok"],
        false
    );
}
#[test]
fn a_chosen_minute_remains_sixty_seconds_at_the_end_of_a_repeated_hour() {
    let result = call(
        "minute",
        "2026-11-01T01:59",
        json!("America/New_York"),
        "earlier",
    );
    assert_eq!(
        result["result"]["endUtcMs"].as_i64().unwrap()
            - result["result"]["startUtcMs"].as_i64().unwrap(),
        60000
    );
}
#[test]
fn midnight_gap_keeps_the_day_but_a_skipped_day_is_not_moved_to_tomorrow() {
    let valid = call("day", "2018-11-04", json!("America/Sao_Paulo"), "reject");
    assert_eq!(valid["result"]["status"], "resolved");
    assert_eq!(
        valid["result"]["endUtcMs"].as_i64().unwrap()
            - valid["result"]["startUtcMs"].as_i64().unwrap(),
        23 * 60 * 60 * 1000
    );
    let missing = call("day", "2011-12-30", json!("Pacific/Apia"), "reject");
    assert_eq!(missing["result"]["status"], "needs_resolution");
    assert!(missing["result"]["startUtcMs"].is_null());
    assert_eq!(missing["result"]["local"], "2011-12-30");
}
#[test]
fn the_valid_day_before_a_skipped_date_ends_at_the_next_real_midnight() {
    let result = call("day", "2011-12-29", json!("Pacific/Apia"), "reject");
    assert_eq!(result["result"]["status"], "resolved", "{result}");
    assert_eq!(
        result["result"]["endUtcMs"].as_i64().unwrap()
            - result["result"]["startUtcMs"].as_i64().unwrap(),
        24 * 60 * 60 * 1000
    );
}
