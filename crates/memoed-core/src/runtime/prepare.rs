//! Preparing a collection is a Core-owned projection over actual Store reads.
//! Model planning may select reads, but cannot invent experience/completion,
//! erase a hold reason or choose dependency revisions.
use super::{ExplainPacket, SourceVersion};
use crate::{CoreResult, ErrorCode, SourceRef, content::ContentPurpose};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareKind {
    Experience,
    Reference,
    Plan,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareCoverage {
    ContentExcerpt,
    MetadataOnly,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareItem {
    pub kind: PrepareKind,
    /// Independent of `kind`: a reference stays a reference even when the
    /// user separately confirmed the visit.
    #[serde(default)]
    pub confirmed_visit: bool,
    pub source: SourceRef,
    pub evidence_ids: Vec<String>,
    pub depends_on: SourceVersion,
    pub coverage: PrepareCoverage,
    pub hold_reason: Option<String>,
    pub body: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareArtifact {
    pub schema_version: u32,
    pub packet_sha256: Option<String>,
    pub items: Vec<PrepareItem>,
    pub omitted_candidates: usize,
    pub hold_reason: Option<String>,
}
pub fn build_prepare(
    spec: &super::RunSpec,
    artifact: &super::RuntimeArtifact,
    packet: Option<&ExplainPacket>,
) -> CoreResult<PrepareArtifact> {
    let mut items = Vec::new();
    for source in artifact.sources.iter().take(8) {
        let record = artifact
            .read_results
            .iter()
            .rev()
            .flat_map(|r| &r.records)
            .find(|r| r.original.id == source.original_id && r.revision == source.revision)
            .ok_or(ErrorCode::UnknownSource)?;
        let projection = crate::project(record, source.revision)?;
        let card = packet.and_then(|p| p.cards.iter().find(|c| c.source == *source));
        let purpose = record
            .content
            .as_ref()
            .map(|c| c.purpose)
            .unwrap_or_default();
        let confirmed_visit = projection.confirmed_visit_place_id.is_some();
        let kind = if purpose == ContentPurpose::Plan {
            PrepareKind::Plan
        } else if purpose == ContentPurpose::Reference {
            PrepareKind::Reference
        } else if confirmed_visit {
            PrepareKind::Experience
        } else {
            PrepareKind::Reference
        };
        let evidence = card.and_then(|c| c.evidence.as_ref());
        let hold_reason = if evidence.is_none() {
            Some("source_text_unavailable_or_unsafe".into())
        } else if kind == PrepareKind::Plan {
            Some("plan_not_completed".into())
        } else if purpose == ContentPurpose::OwnRecord && kind != PrepareKind::Experience {
            Some("visit_unconfirmed".into())
        } else {
            None
        };
        let depends_on = spec
            .scope
            .source_versions
            .iter()
            .find(|v| {
                v.source_id == source.original_id
                    && v.judgment_revision.unwrap_or(v.row_revision) == source.revision
            })
            .ok_or(ErrorCode::StaleRevision)?
            .clone();
        items.push(PrepareItem {
            kind,
            confirmed_visit,
            source: source.clone(),
            evidence_ids: evidence
                .map(|e| vec![e.stable_id.clone()])
                .unwrap_or_default(),
            depends_on,
            coverage: if evidence.is_some() {
                PrepareCoverage::ContentExcerpt
            } else {
                PrepareCoverage::MetadataOnly
            },
            hold_reason,
            body: card.map(|c| c.allowed_body.clone()).unwrap_or_else(|| {
                super::explain::card_prefix(
                    spec.locale,
                    confirmed_visit,
                    record.content.as_ref().map(|c| c.purpose),
                )
                .into()
            }),
        });
    }
    Ok(PrepareArtifact {
        schema_version: 1,
        packet_sha256: packet.map(|p| p.packet_sha256.clone()),
        omitted_candidates: artifact.sources.len().saturating_sub(8),
        hold_reason: items.is_empty().then(|| "no_read_sources".into()),
        items,
    })
}
