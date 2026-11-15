//! Read-only bridge from canonical Source snapshots to the inference protocol.
//! An existing judgment retains its own revision. Without a judgment, the
//! ephemeral Record projection uses rowRevision; neither case writes a counter.
use super::*;
use crate::{
    CoreResult, ErrorCode, Original, Record, SourceRef,
    content::{ContentMethod, EvidenceAnchor, content_manifest},
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceSourceTime {
    pub source_id: String,
    pub declared_at: Option<crate::time::TimeRange>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceSourceSnapshot {
    pub records: Vec<Record>,
    pub sources: Vec<SourceRef>,
    pub source_versions: Vec<crate::runtime::SourceVersion>,
    pub source_times: Vec<InferenceSourceTime>,
}
pub fn inference_snapshot(
    owner_id: &str,
    mut sources: Vec<SourceDescriptor>,
    judgments: Vec<Record>,
) -> CoreResult<InferenceSourceSnapshot> {
    opaque_id(owner_id)?;
    if sources.is_empty() || sources.len() > 8 {
        return Err(ErrorCode::InvalidField.into());
    }
    if judgments.len() > sources.len() {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut judgment_map = BTreeMap::new();
    for judgment in judgments {
        judgment.validate()?;
        if judgment.deleted
            || judgment_map
                .insert(judgment.original.id.clone(), judgment)
                .is_some()
        {
            return Err(ErrorCode::InvalidField.into());
        }
    }
    sources.sort_by(|a, b| a.id.cmp(&b.id));
    let mut seen = BTreeSet::new();
    let mut original_hashes = BTreeSet::new();
    let mut result = InferenceSourceSnapshot {
        records: vec![],
        sources: vec![],
        source_versions: vec![],
        source_times: vec![],
    };
    for s in sources {
        validate_source(&s)?;
        if s.owner_id != owner_id
            || !matches!(s.status, SourceStatus::Active | SourceStatus::OriginMissing)
        {
            return Err(ErrorCode::InvalidField.into());
        }
        if !seen.insert(s.id.clone()) {
            return Err(ErrorCode::DuplicateSource.into());
        }
        let mut content = s.content.clone().ok_or(ErrorCode::InvalidField)?;
        if !original_hashes.insert(content.original_sha256.clone()) {
            return Err(ErrorCode::DuplicateSource.into());
        }
        if let Some(c) = &s.correction {
            content.body = c.body.clone();
            content.method = ContentMethod::UserCorrection;
            content.method_version = "user-text-v1".into();
            content.anchor = EvidenceAnchor::UserCorrection {
                correction_revision: c.revision,
                base_content_revision: c.base_content_revision,
                original_anchor: Box::new(content.anchor),
            };
        }
        let manifest = content_manifest(&s.kind, &content)?;
        let judgment = judgment_map.remove(&s.id);
        let judgment_revision = judgment.as_ref().map(|r| r.revision);
        if let Some(j) = &judgment {
            if j.original.kind != s.kind || (s.is_sample && j.visit.is_some()) {
                return Err(ErrorCode::InvalidField.into());
            }
            if let Some(c) = &j.content
                && (c.content_revision != s.content_revision
                    || c.original_sha256 != content.original_sha256)
            {
                return Err(ErrorCode::InvalidField.into());
            }
        }
        let mut record = judgment.unwrap_or_else(|| Record {
            original: Original {
                id: s.id.clone(),
                kind: s.kind.clone(),
                captured_at: "unknown".into(),
            },
            revision: s.row_revision,
            deleted: false,
            interpretation: None,
            correction: None,
            visit: None,
            content: None,
        });
        record.original.captured_at = s
            .source_declared_at
            .as_ref()
            .map(|t| t.local.clone())
            .unwrap_or_else(|| "unknown".into());
        record.content = Some(content);
        record.validate()?;
        result.sources.push(SourceRef {
            original_id: s.id.clone(),
            revision: record.revision,
        });
        result.source_versions.push(crate::runtime::SourceVersion {
            source_id: s.id.clone(),
            content_revision: s.content_revision,
            row_revision: s.row_revision,
            content_digest: manifest.content_digest,
            tombstone_generation: 0,
            access_epoch: Some(s.source_epoch),
            judgment_revision,
        });
        result.source_times.push(InferenceSourceTime {
            source_id: s.id,
            declared_at: s.source_declared_at,
        });
        result.records.push(record);
    }
    if !judgment_map.is_empty() {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(result)
}
