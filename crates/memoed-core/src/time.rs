//! Source-declared calendar precision, independent from observed/recorded time.
//! Only the pinned bundled tzdb is consulted. No system zone, clock or I/O.
use crate::{CoreResult, ErrorCode};
use jiff::{
    ToSpan,
    civil::DateTime,
    tz::{AmbiguousOffset, Disambiguation, TimeZoneDatabase},
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimePrecision {
    Second,
    Minute,
    Day,
    Month,
    Year,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeResolution {
    #[default]
    Reject,
    Earlier,
    Later,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeStatus {
    Resolved,
    NeedsResolution,
    UnknownTimezone,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimeRange {
    pub local: String,
    pub zone: Option<String>,
    pub precision: TimePrecision,
    pub resolution: TimeResolution,
    pub status: TimeStatus,
    pub reason: Option<String>,
    pub start_utc_ms: Option<i64>,
    pub end_utc_ms: Option<i64>,
    pub resolved_local: Option<String>,
    pub tzdb_version: String,
    pub policy_version: String,
}
fn civil_bounds(precision: TimePrecision, local: &str) -> CoreResult<(DateTime, DateTime)> {
    let length = match precision {
        TimePrecision::Year => 4,
        TimePrecision::Month => 7,
        TimePrecision::Day => 10,
        TimePrecision::Minute => 16,
        TimePrecision::Second => 19,
    };
    if !local.is_ascii() || local.len() != length {
        return Err(ErrorCode::InvalidField.into());
    }
    let full = match precision {
        TimePrecision::Year => format!("{local}-01-01T00:00:00"),
        TimePrecision::Month => format!("{local}-01T00:00:00"),
        TimePrecision::Day => format!("{local}T00:00:00"),
        TimePrecision::Minute => format!("{local}:00"),
        TimePrecision::Second => local.into(),
    };
    let start: DateTime = full.parse().map_err(|_| ErrorCode::InvalidField)?;
    if start.year() < 1 || start.to_string() != full {
        return Err(ErrorCode::InvalidField.into());
    }
    let span = match precision {
        TimePrecision::Year => 1.year(),
        TimePrecision::Month => 1.month(),
        TimePrecision::Day => 1.day(),
        TimePrecision::Minute => 1.minute(),
        TimePrecision::Second => 1.second(),
    };
    let end = start
        .checked_add(span)
        .map_err(|_| ErrorCode::InvalidField)?;
    Ok((start, end))
}
fn same_calendar_period(precision: TimePrecision, requested: DateTime, resolved: DateTime) -> bool {
    match precision {
        TimePrecision::Year => requested.year() == resolved.year(),
        TimePrecision::Month => {
            requested.year() == resolved.year() && requested.month() == resolved.month()
        }
        _ => requested.date() == resolved.date(),
    }
}
pub fn resolve_time_range(
    precision: TimePrecision,
    local: &str,
    zone: Option<&str>,
    resolution: TimeResolution,
) -> CoreResult<TimeRange> {
    let (start, end) = civil_bounds(precision, local)?;
    let coarse = matches!(
        precision,
        TimePrecision::Day | TimePrecision::Month | TimePrecision::Year
    );
    if coarse && resolution != TimeResolution::Reject {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut result = TimeRange {
        local: local.into(),
        zone: zone.map(str::to_owned),
        precision,
        resolution,
        status: TimeStatus::UnknownTimezone,
        reason: None,
        start_utc_ms: None,
        end_utc_ms: None,
        resolved_local: None,
        tzdb_version: jiff_tzdb::VERSION.unwrap_or("unknown").into(),
        policy_version: "memoed-time@1/jiff0.2.44/tzdb0.1.10".into(),
    };
    let Some(zone) = zone else { return Ok(result) };
    if zone.is_empty() || zone.len() > 128 || zone.chars().any(char::is_control) {
        return Err(ErrorCode::InvalidField.into());
    }
    let zone = TimeZoneDatabase::bundled()
        .get(zone)
        .map_err(|_| ErrorCode::InvalidField)?;
    let (resolved, end_ms) = if coarse {
        // Calendar buckets include both repeated hours. A midnight gap starts at
        // the first valid time inside the requested period, never another period.
        let from = zone
            .to_ambiguous_zoned(start)
            .compatible()
            .map_err(|_| ErrorCode::InvalidField)?;
        let until = zone
            .to_ambiguous_zoned(end)
            .compatible()
            .map_err(|_| ErrorCode::InvalidField)?;
        // The exclusive end may cross a skipped date. The requested start must
        // still belong to this period, so a wholly skipped day cannot move forward.
        if !same_calendar_period(precision, start, from.datetime()) {
            result.status = TimeStatus::NeedsResolution;
            result.reason = Some("nonexistent_calendar_period".into());
            return Ok(result);
        }
        let end_ms = until.timestamp().as_millisecond();
        (from, end_ms)
    } else {
        let ambiguous = zone.to_ambiguous_zoned(start);
        if matches!(ambiguous.offset(), AmbiguousOffset::Gap { .. }) {
            result.status = TimeStatus::NeedsResolution;
            result.reason = Some("nonexistent_local_time".into());
            return Ok(result);
        }
        let strategy = match resolution {
            TimeResolution::Reject => Disambiguation::Reject,
            TimeResolution::Earlier => Disambiguation::Earlier,
            TimeResolution::Later => Disambiguation::Later,
        };
        let Ok(from) = ambiguous.disambiguate(strategy) else {
            result.status = TimeStatus::NeedsResolution;
            result.reason = Some("ambiguous_local_time".into());
            return Ok(result);
        };
        // A chosen second/minute is one physical second/minute, even at a fold.
        let duration = if precision == TimePrecision::Second {
            1000
        } else {
            60000
        };
        let until = from
            .timestamp()
            .as_millisecond()
            .checked_add(duration)
            .ok_or(ErrorCode::InvalidField)?;
        (from, until)
    };
    let start_ms = resolved.timestamp().as_millisecond();
    if start_ms >= end_ms {
        result.status = TimeStatus::NeedsResolution;
        result.reason = Some("nonexistent_calendar_period".into());
        return Ok(result);
    }
    result.status = TimeStatus::Resolved;
    result.start_utc_ms = Some(start_ms);
    result.end_utc_ms = Some(end_ms);
    result.resolved_local = Some(resolved.datetime().to_string());
    Ok(result)
}
