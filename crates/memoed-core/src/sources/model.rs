use crate::{
    CoreResult, ErrorCode, MAX_REVISION, SourceKind,
    content::{self, SourceContent},
    time::{self, TimeRange},
};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceOrigin {
    OwnCapture,
    AttestedOwnImport,
    UnknownImport,
    Shared,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceStatus {
    Active,
    Hidden,
    OriginMissing,
    AccessRevoked,
    Deleted,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadStatus {
    Pending,
    Uploaded,
    Active,
    Purging,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OriginalAvailability {
    Local,
    OtherDevice,
    Missing,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OriginalDescriptor {
    pub sha256: String,
    pub bytes: u64,
    pub availability: OriginalAvailability,
    /// Opaque protected Store reference, never a path, URL or device identifier.
    pub handle: Option<String>,
}
impl OriginalDescriptor {
    pub(super) fn lineage_group(&self) -> String {
        format!("sha256:{}", self.sha256)
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextCorrection {
    pub body: String,
    pub revision: u64,
    pub base_content_revision: u64,
    pub recorded_at_ms: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceDescriptor {
    pub schema_version: u32,
    pub id: String,
    pub owner_id: String,
    pub kind: SourceKind,
    pub origin: SourceOrigin,
    pub is_sample: bool,
    pub status: SourceStatus,
    pub upload_status: UploadStatus,
    pub row_revision: u64,
    pub content_revision: u64,
    pub source_epoch: u64,
    pub original: Option<OriginalDescriptor>,
    pub content: Option<SourceContent>,
    pub correction: Option<TextCorrection>,
    pub source_declared_at: Option<TimeRange>,
    pub first_observed_at_ms: i64,
    pub recorded_at_ms: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceProjection {
    pub source_id: String,
    pub row_revision: u64,
    pub content_revision: u64,
    pub source_epoch: u64,
    pub lineage_group: Option<String>,
    pub indexable: bool,
    pub search_key: String,
    pub purpose: Option<content::ContentPurpose>,
    pub declared_start_utc_ms: Option<i64>,
}
pub(crate) fn opaque_id(s: &str) -> CoreResult<()> {
    if s.is_empty()
        || s.len() > 128
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
pub(crate) fn revision(n: u64) -> CoreResult<()> {
    if n == 0 || n > MAX_REVISION {
        Err(ErrorCode::InvalidField.into())
    } else {
        Ok(())
    }
}
pub(crate) fn hash_valid(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn timestamp(n: i64) -> CoreResult<()> {
    if n < 0 || n > MAX_REVISION as i64 {
        Err(ErrorCode::InvalidField.into())
    } else {
        Ok(())
    }
}
fn body_valid(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 32768
        && !s
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
}
pub fn validate_source(s: &SourceDescriptor) -> CoreResult<()> {
    if s.schema_version != 1 {
        return Err(ErrorCode::UnsupportedSchema.into());
    }
    opaque_id(&s.id)?;
    opaque_id(&s.owner_id)?;
    for n in [s.row_revision, s.content_revision, s.source_epoch] {
        revision(n)?;
    }
    timestamp(s.first_observed_at_ms)?;
    timestamp(s.recorded_at_ms)?;
    if s.recorded_at_ms < s.first_observed_at_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    if matches!(
        s.status,
        SourceStatus::Deleted | SourceStatus::AccessRevoked
    ) {
        if s.original.is_some()
            || s.content.is_some()
            || s.correction.is_some()
            || s.source_declared_at.is_some()
        {
            return Err(ErrorCode::InvalidField.into());
        }
        return Ok(());
    }
    let o = s.original.as_ref().ok_or(ErrorCode::InvalidField)?;
    if !hash_valid(&o.sha256) || o.bytes == 0 || o.bytes > MAX_REVISION {
        return Err(ErrorCode::InvalidField.into());
    }
    match (&o.availability, &o.handle) {
        (OriginalAvailability::Local, Some(handle)) => opaque_id(handle)?,
        (OriginalAvailability::OtherDevice | OriginalAvailability::Missing, None) => {}
        _ => return Err(ErrorCode::InvalidField.into()),
    }
    if (s.status == SourceStatus::OriginMissing && o.availability != OriginalAvailability::Missing)
        || (s.status == SourceStatus::Active && o.availability == OriginalAvailability::Missing)
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if let Some(c) = &s.content {
        if c.method == content::ContentMethod::UserCorrection {
            return Err(ErrorCode::InvalidField.into());
        }
        content::content_manifest(&s.kind, c)?;
        if c.original_sha256 != o.sha256 || c.content_revision != s.content_revision {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        if let content::EvidenceAnchor::Text {
            start_byte,
            end_byte,
        } = c.anchor
            && (u64::from(end_byte) > o.bytes
                || (c.method == content::ContentMethod::OriginalText
                    && (start_byte != 0 || u64::from(end_byte) != o.bytes)))
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
    }
    if let Some(c) = &s.correction {
        revision(c.revision)?;
        timestamp(c.recorded_at_ms)?;
        if !body_valid(&c.body)
            || c.base_content_revision != s.content_revision
            || s.content.is_none()
            || c.recorded_at_ms < s.first_observed_at_ms
            || c.recorded_at_ms > s.recorded_at_ms
        {
            return Err(ErrorCode::InvalidField.into());
        }
    }
    if let Some(t) = &s.source_declared_at {
        let expected =
            time::resolve_time_range(t.precision, &t.local, t.zone.as_deref(), t.resolution)?;
        if *t != expected {
            return Err(ErrorCode::InvalidField.into());
        }
    }
    Ok(())
}
/// NFKC + Unicode lowercase + separated tokens. Not a morphological analyzer or
/// full Unicode case fold; original UTF-8 and hashes never pass through this.
pub fn search_key(text: &str) -> String {
    let mut out = String::new();
    let mut separator = false;
    for c in text.nfkc().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            if separator && !out.is_empty() {
                out.push(' ');
            }
            out.push(c);
            separator = false;
        } else {
            separator = true;
        }
    }
    out
}
pub fn source_projection(s: &SourceDescriptor) -> CoreResult<SourceProjection> {
    validate_source(s)?;
    let indexable = matches!(s.status, SourceStatus::Active | SourceStatus::OriginMissing);
    let text = s
        .correction
        .as_ref()
        .map(|c| c.body.as_str())
        .or_else(|| s.content.as_ref().map(|c| c.body.as_str()));
    Ok(SourceProjection {
        source_id: s.id.clone(),
        row_revision: s.row_revision,
        content_revision: s.content_revision,
        source_epoch: s.source_epoch,
        lineage_group: s.original.as_ref().map(OriginalDescriptor::lineage_group),
        indexable,
        search_key: if indexable {
            text.map(search_key).unwrap_or_default()
        } else {
            String::new()
        },
        purpose: s.content.as_ref().map(|c| c.purpose),
        declared_start_utc_ms: s.source_declared_at.as_ref().and_then(|t| t.start_utc_ms),
    })
}
