//! Host supplies authoritative snapshots and authentic user events; this is not authentication.
use crate::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
pub const MAX_REVISION: u64 = 9_007_199_254_740_991;
pub const MAX_RECORDS: usize = 128;
fn field(s: &str, max: usize) -> CoreResult<()> {
    if s.trim().is_empty() || s.len() > max || s.chars().any(char::is_control) {
        Err(ErrorCode::InvalidField.into())
    } else {
        Ok(())
    }
}
fn id(s: &str) -> CoreResult<()> {
    field(s, 128)?;
    if !s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
fn date(s: &str) -> CoreResult<()> {
    let bad = || CoreError::from(ErrorCode::InvalidField);
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return Err(bad());
    }
    let year = s[..4].parse::<u32>().map_err(|_| bad())?;
    let month = s[5..7].parse::<u32>().map_err(|_| bad())?;
    let day = s[8..10].parse::<u32>().map_err(|_| bad())?;
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    if year == 0 || day == 0 || day > days {
        return Err(bad());
    }
    Ok(())
}
fn at(s: &str) -> CoreResult<()> {
    field(s, 64)
}
fn place(s: &Option<String>) -> CoreResult<()> {
    s.as_deref().map_or(Ok(()), id)
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Audio,
    Photo,
    Video,
    Note,
    Web,
    Capture,
    Event,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Original {
    pub id: String,
    pub kind: SourceKind,
    pub captured_at: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Interpretation {
    pub place_id: Option<String>,
    pub sdk: String,
    pub model: String,
    pub observed_at: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CorrectionStatus {
    Active,
    Withdrawn,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaceCorrection {
    pub status: CorrectionStatus,
    pub withdrawn_at: Option<String>,
    pub place_id: Option<String>,
    pub corrected_at: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisitStatus {
    Confirmed,
    Withdrawn,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Visit {
    pub place_id: String,
    pub period: String,
    pub confirmed_at: String,
    pub status: VisitStatus,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub original: Original,
    pub revision: u64,
    pub deleted: bool,
    pub interpretation: Option<Interpretation>,
    pub correction: Option<PlaceCorrection>,
    pub visit: Option<Visit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<crate::content::SourceContent>,
}
impl Record {
    pub fn new(original: Original) -> CoreResult<Self> {
        id(&original.id)?;
        at(&original.captured_at)?;
        Ok(Self {
            original,
            revision: 1,
            deleted: false,
            interpretation: None,
            correction: None,
            visit: None,
            content: None,
        })
    }
    pub fn validate(&self) -> CoreResult<()> {
        if let Some(content) = &self.content {
            if self.deleted {
                return Err(ErrorCode::Deleted.into());
            }
            crate::content::content_manifest(&self.original.kind, content)?;
        }
        id(&self.original.id)?;
        at(&self.original.captured_at)?;
        if self.revision == 0 || self.revision > MAX_REVISION {
            return Err(ErrorCode::InvalidState.into());
        }
        if let Some(i) = &self.interpretation {
            place(&i.place_id)?;
            field(&i.sdk, 128)?;
            field(&i.model, 128)?;
            at(&i.observed_at)?;
        }
        if let Some(c) = &self.correction {
            place(&c.place_id)?;
            at(&c.corrected_at)?;
            if let Some(time) = &c.withdrawn_at {
                at(time)?;
            }
            if (c.status == CorrectionStatus::Active) != c.withdrawn_at.is_none() {
                return Err(ErrorCode::InvalidState.into());
            }
        }
        if let Some(v) = &self.visit {
            id(&v.place_id)?;
            date(&v.period)?;
            at(&v.confirmed_at)?;
            if v.status == VisitStatus::Confirmed
                && (self.deleted || self.effective_place().0 != Some(v.place_id.as_str()))
            {
                return Err(ErrorCode::InvalidState.into());
            }
        }
        Ok(())
    }
    fn effective_place(&self) -> (Option<&str>, PlaceBasis) {
        if let Some(c) = self
            .correction
            .as_ref()
            .filter(|c| c.status == CorrectionStatus::Active)
        {
            (c.place_id.as_deref(), PlaceBasis::UserCorrection)
        } else if let Some(i) = &self.interpretation {
            (i.place_id.as_deref(), PlaceBasis::Interpretation)
        } else if let Some(v) = &self
            .visit
            .as_ref()
            .filter(|v| v.status == VisitStatus::Confirmed)
        {
            (Some(v.place_id.as_str()), PlaceBasis::UserConfirmation)
        } else {
            (None, PlaceBasis::Unknown)
        }
    }
    fn require_revision(&self, expected: u64) -> CoreResult<()> {
        self.validate()?;
        if self.deleted {
            return Err(ErrorCode::Deleted.into());
        }
        if expected != self.revision {
            return Err(ErrorCode::StaleRevision.into());
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    StoreContent {
        content: crate::content::SourceContent,
    },
    Interpret {
        #[serde(rename = "placeId")]
        place_id: Option<String>,
        sdk: String,
        model: String,
        #[serde(rename = "observedAt")]
        observed_at: String,
    },
    CorrectPlace {
        #[serde(rename = "placeId")]
        place_id: Option<String>,
        #[serde(rename = "correctedAt")]
        corrected_at: String,
    },
    ConfirmVisit {
        #[serde(rename = "placeId")]
        place_id: String,
        period: String,
        #[serde(rename = "confirmedAt")]
        confirmed_at: String,
    },
    WithdrawPlaceCorrection {
        #[serde(rename = "withdrawnAt")]
        withdrawn_at: String,
    },
    WithdrawVisit {},
    Delete {},
}
/// Immutable update; caller commits this result with compare-and-swap on the supplied revision.
pub fn apply(
    record: &Record,
    original_id: &str,
    expected: u64,
    event: Event,
) -> CoreResult<Record> {
    if record.original.id != original_id {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    record.require_revision(expected)?;
    if record.revision == MAX_REVISION {
        return Err(ErrorCode::RevisionExhausted.into());
    }
    let mut next = record.clone();
    match event {
        Event::StoreContent { content } => {
            use crate::content::EvidenceAnchor;
            let previous = record.content.as_ref();
            if let EvidenceAnchor::UserCorrection {
                correction_revision,
                base_content_revision,
                original_anchor,
            } = &content.anchor
            {
                // A user correction is separate from the original/extracted
                // content: it keeps the corrected contentRevision, names it as
                // its base and advances only its own correction revision.
                let previous = previous.ok_or(CoreError::from(ErrorCode::InvalidState))?;
                let (base_anchor, previous_correction) = match &previous.anchor {
                    EvidenceAnchor::UserCorrection {
                        correction_revision,
                        original_anchor,
                        ..
                    } => (original_anchor.as_ref(), Some(*correction_revision)),
                    anchor => (anchor, None),
                };
                if content.content_revision != previous.content_revision
                    || *base_content_revision != previous.content_revision
                    || previous_correction.is_some_and(|r| *correction_revision <= r)
                {
                    return Err(ErrorCode::StaleRevision.into());
                }
                if content.original_sha256 != previous.original_sha256
                    || original_anchor.as_ref() != base_anchor
                {
                    return Err(ErrorCode::OriginalMismatch.into());
                }
            } else if content.content_revision
                != previous.map_or(1, |c| c.content_revision.saturating_add(1))
            {
                return Err(ErrorCode::StaleRevision.into());
            }
            next.content = Some(content);
            next.interpretation = None;
        }
        Event::Interpret {
            place_id,
            sdk,
            model,
            observed_at,
        } => {
            next.interpretation = Some(Interpretation {
                place_id,
                sdk,
                model,
                observed_at,
            });
            // An interpretation never creates confirmation. A changed effective place invalidates it.
            if next.effective_place().0 != record.effective_place().0 {
                withdraw(&mut next);
            }
        }
        Event::CorrectPlace {
            place_id,
            corrected_at,
        } => {
            next.correction = Some(PlaceCorrection {
                status: CorrectionStatus::Active,
                withdrawn_at: None,
                place_id,
                corrected_at,
            });
            withdraw(&mut next);
        }
        Event::ConfirmVisit {
            place_id,
            period,
            confirmed_at,
        } => {
            if record.effective_place().0 != Some(place_id.as_str()) {
                return Err(ErrorCode::PlaceMismatch.into());
            }
            next.visit = Some(Visit {
                place_id,
                period,
                confirmed_at,
                status: VisitStatus::Confirmed,
            });
        }
        Event::WithdrawPlaceCorrection { withdrawn_at } => {
            at(&withdrawn_at)?;
            let correction = next
                .correction
                .as_mut()
                .filter(|c| c.status == CorrectionStatus::Active)
                .ok_or(CoreError::from(ErrorCode::InvalidState))?;
            correction.status = CorrectionStatus::Withdrawn;
            correction.withdrawn_at = Some(withdrawn_at);
            withdraw(&mut next);
        }
        Event::WithdrawVisit {} => withdraw(&mut next),
        Event::Delete {} => {
            // A tombstone keeps only the opaque original reference, revision
            // and deletion flag; generated and user payloads are removed.
            next.deleted = true;
            next.content = None;
            next.interpretation = None;
            next.correction = None;
            next.visit = None;
        }
    }
    next.revision += 1;
    next.validate()?;
    Ok(next)
}
fn withdraw(record: &mut Record) {
    if let Some(v) = &mut record.visit {
        v.status = VisitStatus::Withdrawn;
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlaceBasis {
    UserCorrection,
    UserConfirmation,
    Interpretation,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionVisit {
    ConfirmedVisit,
    Unconfirmed,
    Withdrawn,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Projection {
    pub source_searchable: bool,
    pub resolved_place_id: Option<String>,
    pub confirmed_visit_place_id: Option<String>,
    pub original_id: String,
    pub revision: u64,
    pub place_id: Option<String>,
    pub place_basis: PlaceBasis,
    pub visit_status: ProjectionVisit,
    pub period: Option<String>,
}
/// The same revision token is mandatory for search/feed/preparation/answer consumers.
pub fn project(record: &Record, expected: u64) -> CoreResult<Projection> {
    record.require_revision(expected)?;
    let (place, basis) = record.effective_place();
    let (status, period) = match &record.visit {
        Some(v) if v.status == VisitStatus::Confirmed => {
            (ProjectionVisit::ConfirmedVisit, Some(v.period.clone()))
        }
        Some(_) => (ProjectionVisit::Withdrawn, None),
        None => (ProjectionVisit::Unconfirmed, None),
    };
    Ok(Projection {
        source_searchable: true,
        resolved_place_id: record
            .correction
            .as_ref()
            .filter(|c| c.status == CorrectionStatus::Active)
            .and_then(|c| c.place_id.clone())
            .or_else(|| {
                if status == ProjectionVisit::ConfirmedVisit {
                    place.map(str::to_owned)
                } else {
                    None
                }
            }),
        confirmed_visit_place_id: if status == ProjectionVisit::ConfirmedVisit {
            place.map(str::to_owned)
        } else {
            None
        },
        original_id: record.original.id.clone(),
        revision: record.revision,
        place_id: place.map(str::to_owned),
        place_basis: basis,
        visit_status: status,
        period,
    })
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRef {
    pub original_id: String,
    pub revision: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnswerClaim {
    pub place_id: String,
    pub visited: bool,
    pub sources: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerStatus {
    ConfirmedVisit,
    InsufficientEvidence,
    GroundedEvidence,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckedAnswer {
    pub status: AnswerStatus,
    pub visited: bool,
    pub place_id: String,
    pub sources: Vec<SourceRef>,
    pub message: String,
}
/// Provider prose is intentionally absent. A negative claim means insufficient evidence, not proof of non-visit.
pub fn check_answer(records: &[Record], claim: &AnswerClaim) -> CoreResult<CheckedAnswer> {
    id(&claim.place_id)?;
    let resolved = resolve_sources(records, &claim.sources)?;
    let mut periods = BTreeSet::new();
    for record in resolved {
        if record.effective_place().0 != Some(claim.place_id.as_str()) {
            return Err(ErrorCode::PlaceMismatch.into());
        }
        if claim.visited {
            let visit = record
                .visit
                .as_ref()
                .filter(|v| v.status == VisitStatus::Confirmed && v.place_id == claim.place_id)
                .ok_or(CoreError::from(ErrorCode::UnconfirmedVisit))?;
            periods.insert(visit.period.as_str());
        }
    }
    if claim.visited && claim.sources.is_empty() {
        return Err(ErrorCode::UnconfirmedVisit.into());
    }
    Ok(CheckedAnswer {
        status: if claim.visited {
            AnswerStatus::ConfirmedVisit
        } else {
            AnswerStatus::InsufficientEvidence
        },
        visited: claim.visited,
        place_id: claim.place_id.clone(),
        sources: claim.sources.clone(),
        message: if claim.visited {
            format!(
                "You confirmed a visit to {} ({}).",
                claim.place_id,
                periods.into_iter().collect::<Vec<_>>().join(", ")
            )
        } else {
            "There is not enough evidence to confirm your visit.".into()
        },
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DependencyStatus {
    Current,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DependencyCheck {
    pub status: DependencyStatus,
    pub sources: Vec<SourceRef>,
}
/// Checks cached search/feed/preparation dependencies against the latest trusted records.
pub fn validate_dependencies(
    records: &[Record],
    sources: &[SourceRef],
) -> CoreResult<DependencyCheck> {
    if sources.is_empty() {
        return Err(ErrorCode::InvalidField.into());
    }
    resolve_sources(records, sources)?;
    Ok(DependencyCheck {
        status: DependencyStatus::Current,
        sources: sources.to_vec(),
    })
}
fn resolve_sources<'a>(
    records: &'a [Record],
    sources: &[SourceRef],
) -> CoreResult<Vec<&'a Record>> {
    if records.len() > MAX_RECORDS || sources.len() > MAX_RECORDS {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut by_id = BTreeMap::new();
    for record in records {
        record.validate()?;
        if by_id.insert(&record.original.id, record).is_some() {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    let mut seen = BTreeSet::new();
    let mut resolved = Vec::with_capacity(sources.len());
    for source in sources {
        id(&source.original_id)?;
        if !seen.insert(&source.original_id) {
            return Err(ErrorCode::DuplicateSource.into());
        }
        let record = *by_id
            .get(&source.original_id)
            .ok_or(CoreError::from(ErrorCode::UnknownSource))?;
        record.require_revision(source.revision)?;
        resolved.push(record);
    }
    Ok(resolved)
}
