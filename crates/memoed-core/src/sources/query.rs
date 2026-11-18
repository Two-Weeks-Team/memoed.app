//! Bounded retrieval over trusted current Source snapshots. Cache hits are
//! hints, never authority. Retrieval never creates a visit confirmation.
pub use super::search_text::SearchMatchRange;
use super::{search_text::SearchTerms, *};
use crate::{
    CoreResult, ErrorCode, SourceKind,
    content::{ContentMethod, ContentPurpose, EvidenceAnchor, TextRange},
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
    #[serde(default)]
    pub candidate_mode: SearchCandidateMode,
}
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchCandidateMode {
    #[default]
    Snapshot,
    Index,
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
    pub correction_revision: Option<u64>,
    pub source_kind: SourceKind,
    pub source_origin: SourceOrigin,
    pub original_sha256: String,
    pub lineage_group: String,
    pub purpose: ContentPurpose,
    pub original_availability: OriginalAvailability,
    pub match_origin: SearchMatchOrigin,
    pub original_anchor: EvidenceAnchor,
    pub match_range: SearchMatchRange,
    pub original_text_range: Option<TextRange>,
    pub excerpt: String,
    pub excerpt_truncated: bool,
    pub visit_status: crate::ProjectionVisit,
    pub place_id: Option<String>,
    pub score: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSearchResult {
    pub status: SearchStatus,
    pub cards: Vec<SourceSearchCard>,
    pub unknown_time_count: usize,
    pub sources_without_text: usize,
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
    for s in sources {
        validate_source(&s)?;
        if s.owner_id != spec.owner_id {
            return Err(ErrorCode::InvalidField.into());
        }
        if current.insert(s.id.clone(), s).is_some() {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    current.retain(|id, s| {
        scope.contains(id.as_str())
            && (!s.is_sample || spec.include_samples)
            && matches!(s.status, SourceStatus::Active | SourceStatus::OriginMissing)
    });
    let mut result = SourceSearchResult {
        status: SearchStatus::NoMatches,
        cards: vec![],
        unknown_time_count: 0,
        sources_without_text: current.values().filter(|s| s.content.is_none()).count(),
        duplicate_lineage_count: 0,
        rejected_index_hits: 0,
        truncated: false,
    };
    let mut candidates = BTreeSet::new();
    for hit in index_hits {
        if current
            .get(&hit.source_id)
            .is_some_and(|s| s.content.is_some() && SourceVersion::from(s) == hit.version)
        {
            candidates.insert(hit.source_id);
        } else {
            result.rejected_index_hits += 1;
        }
    }
    let mut terms = SearchTerms::new(&spec.query);
    if terms.is_empty() {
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
    for (id, s) in current {
        if spec.candidate_mode == SearchCandidateMode::Index && !candidates.contains(&id) {
            continue;
        }
        let Some(content) = s.content.as_ref() else {
            continue;
        };
        let (body, match_origin) = if let Some(c) = &s.correction {
            (c.body.as_str(), SearchMatchOrigin::UserCorrection)
        } else {
            let origin = match content.method {
                ContentMethod::OriginalText | ContentMethod::OriginalTextExcerpt => {
                    SearchMatchOrigin::OriginalText
                }
                _ => SearchMatchOrigin::Extraction,
            };
            (content.body.as_str(), origin)
        };
        let Some((match_range, score)) = terms.matches(body) else {
            continue;
        };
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
        let original = s.original.as_ref().ok_or(ErrorCode::InvalidState)?;
        let original_text_range = match (&content.anchor, match_origin) {
            (EvidenceAnchor::Text { start_byte, .. }, SearchMatchOrigin::OriginalText) => {
                Some(TextRange {
                    start_byte: start_byte + match_range.start_byte,
                    end_byte: start_byte + match_range.end_byte,
                })
            }
            _ => None,
        };
        let excerpt = excerpt_at(body, match_range);
        result.cards.push(SourceSearchCard {
            source_id: id,
            version: SourceVersion::from(&s),
            correction_revision: s.correction.as_ref().map(|c| c.revision),
            source_kind: s.kind,
            source_origin: s.origin,
            original_sha256: original.sha256.clone(),
            lineage_group: original.lineage_group(),
            purpose: content.purpose,
            original_availability: original.availability,
            match_origin,
            original_anchor: content.anchor.clone(),
            match_range,
            original_text_range,
            excerpt: excerpt.into(),
            excerpt_truncated: excerpt.len() < body.len(),
            visit_status: crate::ProjectionVisit::Unconfirmed,
            place_id: None,
            score,
        });
    }
    Ok(finish_search(result, spec.limit))
}

/// Aggregate untruncated Core results from partitions of one already
/// authorized Store snapshot. Results are inputs to ranking, not authority.
pub(crate) fn merge_search_batches(
    limit: usize,
    batches: Vec<SourceSearchResult>,
) -> CoreResult<SourceSearchResult> {
    if !(1..=8).contains(&limit) || !(1..=16).contains(&batches.len()) {
        return Err(ErrorCode::InvalidField.into());
    }
    fn blocked(status: SearchStatus) -> Option<SearchStatus> {
        match status {
            SearchStatus::NeedsQuery | SearchStatus::NeedsTimeResolution => Some(status),
            _ => None,
        }
    }
    let blocked_status = blocked(batches[0].status);
    let mut result = SourceSearchResult {
        status: blocked_status.unwrap_or(SearchStatus::NoMatches),
        cards: vec![],
        unknown_time_count: 0,
        sources_without_text: 0,
        duplicate_lineage_count: 0,
        rejected_index_hits: 0,
        truncated: false,
    };
    for batch in batches {
        let has_matches = !batch.cards.is_empty();
        if batch.truncated
            || batch.cards.len() > 8
            || batch.unknown_time_count > 8
            || batch.sources_without_text > 8
            || batch.duplicate_lineage_count > 8
            || batch.rejected_index_hits > 256
            || blocked(batch.status) != blocked_status
            || (batch.status == SearchStatus::Matches) != has_matches
        {
            return Err(ErrorCode::InvalidField.into());
        }
        result.cards.extend(batch.cards);
        result.unknown_time_count += batch.unknown_time_count;
        result.sources_without_text += batch.sources_without_text;
        result.duplicate_lineage_count += batch.duplicate_lineage_count;
        result.rejected_index_hits += batch.rejected_index_hits;
    }
    if result.rejected_index_hits > 256 {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(finish_search(result, limit))
}

fn finish_search(mut result: SourceSearchResult, limit: usize) -> SourceSearchResult {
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
    result.truncated = result.cards.len() > limit;
    result.cards.truncate(limit);
    if !result.cards.is_empty() {
        result.status = SearchStatus::Matches;
    }
    result
}

/// Prefer the complete body when it fits, otherwise keep the first match in
/// view. A token larger than the excerpt budget is shown from its start.
fn excerpt_at(body: &str, matched: SearchMatchRange) -> &str {
    const MAX_BYTES: usize = 512;
    let start = (matched.end_byte as usize)
        .saturating_sub(MAX_BYTES)
        .min(matched.start_byte as usize);
    let start = body.ceil_char_boundary(start);
    let end = body.floor_char_boundary((start + MAX_BYTES).min(body.len()));
    &body[start..end]
}
