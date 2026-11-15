//! Select C/q/S explicitly; exact previews are separate from transmission.
//! No preview operation performs I/O or grants Sync/AI/Share authority.
use super::*;
use crate::{
    CoreResult, ErrorCode,
    content::{TextRange, sha256},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferPurpose {
    Sync,
    Share,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceVersionRef {
    pub source_id: String,
    pub version: SourceVersion,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferTextSelection {
    pub range: TextRange,
    pub redactions: Vec<TextRange>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSelection {
    pub source_id: String,
    pub version: SourceVersion,
    pub excerpt: Option<TransferTextSelection>,
    pub include_original: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferCollection {
    pub id: String,
    pub body: String,
    pub sources: Vec<SourceVersionRef>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferIntent {
    pub owner_id: String,
    pub purpose: TransferPurpose,
    pub selections: Vec<SourceSelection>,
    pub collections: Vec<TransferCollection>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferExcerpt {
    pub source: SourceVersionRef,
    pub body: String,
    pub body_sha256: String,
    pub original_sha256: String,
    pub original_range: TextRange,
    pub redactions: Vec<TextRange>,
    pub user_corrected: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferOriginal {
    pub source: SourceVersionRef,
    pub original_sha256: String,
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared: Option<PreparedOriginalMetadata>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparedOriginalMetadata {
    pub sha256: String,
    pub bytes: u64,
    pub mime: String,
    pub metadata_policy: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparedOriginalCopy {
    pub source: SourceVersionRef,
    pub original_sha256: String,
    pub sha256: String,
    pub bytes: u64,
    pub mime: String,
    pub metadata_policy: String,
    pub handle: String,
}
impl PreparedOriginalCopy {
    pub fn metadata(&self) -> PreparedOriginalMetadata {
        PreparedOriginalMetadata {
            sha256: self.sha256.clone(),
            bytes: self.bytes,
            mime: self.mime.clone(),
            metadata_policy: self.metadata_policy.clone(),
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferPayload {
    pub schema_version: u32,
    pub policy_version: String,
    pub owner_id: String,
    pub purpose: TransferPurpose,
    pub sources: Vec<SourceVersionRef>,
    pub collections: Vec<TransferCollection>,
    pub excerpts: Vec<TransferExcerpt>,
    pub originals: Vec<TransferOriginal>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OriginalCopyRequest {
    pub source: SourceVersionRef,
    pub kind: crate::SourceKind,
    pub original: OriginalDescriptor,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferPreview {
    pub payload: TransferPayload,
    pub payload_json: String,
    pub payload_sha256: String,
    pub payload_bytes: usize,
    pub ready: bool,
    pub requires_review: bool,
    pub reason: Option<String>,
    pub original_copies: Vec<OriginalCopyRequest>,
}

fn redacted_excerpt(body: &str, selection: &TransferTextSelection) -> CoreResult<String> {
    let (start, end) = (
        selection.range.start_byte as usize,
        selection.range.end_byte as usize,
    );
    if start >= end
        || end > body.len()
        || !body.is_char_boundary(start)
        || !body.is_char_boundary(end)
        || selection.redactions.len() > 32
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut out = String::new();
    let mut cursor = start;
    for redaction in &selection.redactions {
        let (from, until) = (redaction.start_byte as usize, redaction.end_byte as usize);
        if from < cursor
            || from >= until
            || until > end
            || !body.is_char_boundary(from)
            || !body.is_char_boundary(until)
        {
            return Err(ErrorCode::InvalidField.into());
        }
        out.push_str(&body[cursor..from]);
        out.push_str("[redacted]");
        cursor = until;
    }
    out.push_str(&body[cursor..end]);
    Ok(out)
}
pub fn transfer_preview(
    intent: TransferIntent,
    sources: Vec<SourceDescriptor>,
) -> CoreResult<TransferPreview> {
    opaque_id(&intent.owner_id)?;
    if sources.len() > 128
        || intent.selections.is_empty()
        || intent.selections.len() > 8
        || intent.collections.len() > 8
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut current = BTreeMap::new();
    for source in &sources {
        validate_source(source)?;
        if source.owner_id != intent.owner_id {
            return Err(ErrorCode::InvalidField.into());
        }
        if current.insert(source.id.as_str(), source).is_some() {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    let mut refs = BTreeMap::new();
    let mut excerpts = vec![];
    let mut originals = vec![];
    let mut original_copies = vec![];
    let mut unavailable = false;
    for selection in intent.selections {
        opaque_id(&selection.source_id)?;
        let s = current
            .get(selection.source_id.as_str())
            .ok_or(ErrorCode::UnknownSource)?;
        if !matches!(s.status, SourceStatus::Active | SourceStatus::OriginMissing) {
            return Err(ErrorCode::Deleted.into());
        }
        if selection.version != SourceVersion::from(*s) {
            return Err(ErrorCode::StaleRevision.into());
        }
        let reference = SourceVersionRef {
            source_id: selection.source_id.clone(),
            version: selection.version,
        };
        if refs
            .insert(selection.source_id, reference.clone())
            .is_some()
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
        let original = s.original.as_ref().ok_or(ErrorCode::InvalidField)?;
        if let Some(excerpt) = selection.excerpt {
            let text = s
                .correction
                .as_ref()
                .map(|c| c.body.as_str())
                .or_else(|| s.content.as_ref().map(|c| c.body.as_str()))
                .ok_or(ErrorCode::InvalidField)?;
            let body = redacted_excerpt(text, &excerpt)?;
            excerpts.push(TransferExcerpt {
                source: reference.clone(),
                body_sha256: sha256(body.as_bytes()),
                body,
                original_sha256: original.sha256.clone(),
                original_range: excerpt.range,
                redactions: excerpt.redactions,
                user_corrected: s.correction.is_some(),
            });
        }
        if selection.include_original {
            originals.push(TransferOriginal {
                source: reference.clone(),
                original_sha256: original.sha256.clone(),
                bytes: original.bytes,
                prepared: None,
            });
            if original.availability == OriginalAvailability::Local {
                original_copies.push(OriginalCopyRequest {
                    source: reference,
                    kind: s.kind.clone(),
                    original: original.clone(),
                });
            } else {
                unavailable = true;
            }
        }
    }
    let mut collection_ids = BTreeSet::new();
    let mut collections = intent.collections;
    for collection in &mut collections {
        opaque_id(&collection.id)?;
        if !collection_ids.insert(collection.id.clone())
            || collection.body.trim().is_empty()
            || collection.body.len() > 32768
            || collection
                .body
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || collection.sources.is_empty()
            || collection.sources.len() > 8
        {
            return Err(ErrorCode::InvalidField.into());
        }
        let mut used = BTreeSet::new();
        for reference in &collection.sources {
            if refs.get(&reference.source_id) != Some(reference)
                || !used.insert(reference.source_id.as_str())
            {
                return Err(ErrorCode::StaleRevision.into());
            }
        }
        collection
            .sources
            .sort_by(|a, b| a.source_id.cmp(&b.source_id));
    }
    if originals.is_empty() && excerpts.is_empty() && collections.is_empty() {
        return Err(ErrorCode::InvalidField.into());
    }
    excerpts.sort_by(|a, b| a.source.source_id.cmp(&b.source.source_id));
    originals.sort_by(|a, b| a.source.source_id.cmp(&b.source.source_id));
    collections.sort_by(|a, b| a.id.cmp(&b.id));
    original_copies.sort_by(|a, b| a.source.source_id.cmp(&b.source.source_id));
    let ready = originals.is_empty();
    let payload = TransferPayload {
        schema_version: 1,
        policy_version: "memoed-transfer@1".into(),
        owner_id: intent.owner_id,
        purpose: intent.purpose,
        sources: refs.into_values().collect(),
        collections,
        excerpts,
        originals,
    };
    let payload_json = serde_json::to_string(&payload).map_err(|_| ErrorCode::InternalError)?;
    let payload_bytes = payload_json.len();
    if payload_bytes > 256 * 1024 {
        return Err(ErrorCode::OutputTooLarge.into());
    }
    Ok(TransferPreview {
        payload_sha256: sha256(payload_json.as_bytes()),
        payload_json,
        payload_bytes,
        payload,
        ready,
        requires_review: true,
        reason: if unavailable {
            Some("original_unavailable".into())
        } else if !ready {
            Some("original_copy_required".into())
        } else {
            None
        },
        original_copies,
    })
}
