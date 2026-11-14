//! Bounded retrieval over trusted current Source snapshots. Cache hits are
//! hints, never authority. Retrieval never creates a visit confirmation.
use super::*;
use crate::{
    CoreResult, ErrorCode,
    content::{ContentMethod, ContentPurpose, EvidenceAnchor},
    time::{TimeRange, TimeStatus, resolve_time_range},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchQueryPlan {
    pub owner_id: String,
    pub query: String,
    pub source_ids: Vec<String>,
    pub time_filter: Option<TimeRange>,
    pub limit: usize,
    #[serde(default)]
    pub include_samples: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceIndexHit {
    pub source_id: String,
    pub version: SourceVersion,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchStatus {
    NeedsQuery,
    NeedsTimeResolution,
    NoMatches,
    Matches,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMatchOrigin {
    OriginalText,
    Extraction,
    UserCorrection,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSearchCard {
    pub source_id: String,
    pub version: SourceVersion,
    pub lineage_group: String,
    pub purpose: ContentPurpose,
    pub original_availability: OriginalAvailability,
    pub match_origin: SearchMatchOrigin,
    pub original_anchor: EvidenceAnchor,
    pub excerpt: String,
    pub excerpt_truncated: bool,
    pub visit_status: crate::ProjectionVisit,
    pub place_id: Option<String>,
    pub score: u32,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSearchResult {
    pub status: SearchStatus,
    pub cards: Vec<SourceSearchCard>,
    pub unknown_time_count: usize,
    pub duplicate_lineage_count: usize,
    pub rejected_index_hits: usize,
    pub truncated: bool,
}
pub fn search_sources(
    spec: SearchQueryPlan,
    sources: Vec<SourceDescriptor>,
    index_hits: Vec<SourceIndexHit>,
) -> CoreResult<SourceSearchResult> {
    opaque_id(&spec.owner_id)?;
    if sources.len() > 128
        || index_hits.len() > 256
        || spec.source_ids.len() > 128
        || spec.query.len() > 1024
        || spec.limit == 0
        || spec.limit > 8
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut scope = BTreeSet::new();
    for id in &spec.source_ids {
        opaque_id(id)?;
        if !scope.insert(id.as_str()) {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    let mut current = BTreeMap::new();
    for s in &sources {
        validate_source(s)?;
        if s.owner_id != spec.owner_id {
            return Err(ErrorCode::InvalidField.into());
        }
        if current.insert(s.id.as_str(), s).is_some() {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    let mut result = SourceSearchResult {
        status: SearchStatus::NoMatches,
        cards: vec![],
        unknown_time_count: 0,
        duplicate_lineage_count: 0,
        rejected_index_hits: 0,
        truncated: false,
    };
    for hit in index_hits {
        if !scope.contains(hit.source_id.as_str())
            || !current.get(hit.source_id.as_str()).is_some_and(|s| {
                SourceVersion::from(*s) == hit.version
                    && matches!(s.status, SourceStatus::Active | SourceStatus::OriginMissing)
            })
        {
            result.rejected_index_hits += 1;
        }
    }
    let key = search_key(&spec.query);
    if key.is_empty() {
        result.status = SearchStatus::NeedsQuery;
        return Ok(result);
    }
    if let Some(t) = &spec.time_filter {
        let expected = resolve_time_range(t.precision, &t.local, t.zone.as_deref(), t.resolution)?;
        if expected != *t {
            return Err(ErrorCode::InvalidField.into());
        }
        if t.status != TimeStatus::Resolved {
            result.status = SearchStatus::NeedsTimeResolution;
            return Ok(result);
        }
    }
    let tokens: BTreeSet<_> = key.split_whitespace().collect();
    for s in sources {
        if !scope.contains(s.id.as_str()) || s.is_sample && !spec.include_samples {
            continue;
        }
        let projection = source_projection(&s)?;
        if !projection.indexable
            || !tokens
                .iter()
                .all(|token| projection.search_key.contains(token))
        {
            continue;
        }
        if let Some(filter) = &spec.time_filter {
            let Some(time) = &s.source_declared_at else {
                result.unknown_time_count += 1;
                continue;
            };
            let (Some(start), Some(end)) = (time.start_utc_ms, time.end_utc_ms) else {
                result.unknown_time_count += 1;
                continue;
            };
            let (Some(filter_start), Some(filter_end)) = (filter.start_utc_ms, filter.end_utc_ms)
            else {
                return Err(ErrorCode::InvalidField.into());
            };
            if start >= filter_end || end <= filter_start {
                continue;
            }
        }
        let Some(content) = s.content.as_ref() else {
            continue;
        };
        let (body, match_origin) = if let Some(c) = &s.correction {
            (c.body.as_str(), SearchMatchOrigin::UserCorrection)
        } else {
            (
                content.body.as_str(),
                if matches!(
                    content.method,
                    ContentMethod::OriginalText | ContentMethod::OriginalTextExcerpt
                ) {
                    SearchMatchOrigin::OriginalText
                } else {
                    SearchMatchOrigin::Extraction
                },
            )
        };
        let mut end = body.len().min(512);
        while !body.is_char_boundary(end) {
            end -= 1;
        }
        let score = tokens
            .iter()
            .map(|token| projection.search_key.matches(token).count().min(128) as u32)
            .sum();
        result.cards.push(SourceSearchCard {
            source_id: s.id.clone(),
            version: SourceVersion::from(&s),
            lineage_group: projection.lineage_group.ok_or(ErrorCode::InvalidState)?,
            purpose: content.purpose,
            original_availability: s
                .original
                .as_ref()
                .ok_or(ErrorCode::InvalidState)?
                .availability,
            match_origin,
            original_anchor: content.anchor.clone(),
            excerpt: body[..end].into(),
            excerpt_truncated: end < body.len(),
            visit_status: crate::ProjectionVisit::Unconfirmed,
            place_id: None,
            score,
        });
    }
    result.cards.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.source_id.cmp(&b.source_id))
    });
    let mut lineage = BTreeSet::new();
    result.cards.retain(|card| {
        if lineage.insert(card.lineage_group.clone()) {
            true
        } else {
            result.duplicate_lineage_count += 1;
            false
        }
    });
    result.truncated = result.cards.len() > spec.limit;
    result.cards.truncate(spec.limit);
    if !result.cards.is_empty() {
        result.status = SearchStatus::Matches;
    }
    Ok(result)
}
