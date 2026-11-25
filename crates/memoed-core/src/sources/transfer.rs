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

// Reviewed export handoff. Pure decisions over a Share dispatch: no OS call,
// mail send, resend, delivery claim or recall of an external copy.
pub const EXPORT_HANDOFF_POLICY: &str = "memoed-export-handoff@1";
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffRoute {
    MailCompose,
    ShareSheet,
    MailtoText,
    FileSave,
    CopyText,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffRouteCapability {
    pub route: HandoffRoute,
    /// The host verified that this route on this client carries file attachments.
    pub carries_attachments: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportPlanRequest {
    pub dispatch: super::TransferEffect,
    pub subject: String,
    pub routes: Vec<HandoffRouteCapability>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportAttachment {
    pub source: SourceVersionRef,
    pub handle: String,
    pub sha256: String,
    pub bytes: u64,
    pub mime: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRoutePlan {
    pub route: HandoffRoute,
    pub attachments: Vec<String>,
    pub missing_attachments: Vec<String>,
    pub mailto_uri: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportPlan {
    pub policy_version: String,
    pub export_id: String,
    pub idempotency_key: String,
    pub payload_sha256: String,
    pub stop_at_ms: u64,
    pub subject: String,
    pub body_text: String,
    pub body_sha256: String,
    pub body_bytes: usize,
    pub attachments: Vec<ExportAttachment>,
    pub routes: Vec<ExportRoutePlan>,
    pub complete_route: Option<HandoffRoute>,
    pub fallback_routes: Vec<HandoffRoute>,
    pub reason: Option<String>,
    pub sends_automatically: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OsHandoffOutcome {
    UiOpened,
    TargetChosen,
    Completed,
    FileSaved,
    TextCopied,
    Cancelled,
    Failed,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandedAttachment {
    pub handle: String,
    pub sha256: String,
    pub bytes: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffObservation {
    pub export_id: String,
    pub payload_sha256: String,
    pub route: HandoffRoute,
    pub attempt: u32,
    pub body_sha256: String,
    pub body_bytes: usize,
    pub attachments: Vec<HandedAttachment>,
    pub outcome: OsHandoffOutcome,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportHandoffStatus {
    ShareUiOpen,
    ComposeOpened,
    HandedToTarget,
    FileSaved,
    TextCopied,
    Cancelled,
    Failed,
    HandoffUnknown,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffVerdict {
    pub status: ExportHandoffStatus,
    pub route: HandoffRoute,
    pub handed_attachments: Vec<String>,
    pub missing_attachments: Vec<String>,
    pub needs_file_fallback: bool,
    pub late: bool,
    pub delivery_confirmed: bool,
    pub reason: String,
    pub flow_event: Option<super::TransferEvent>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRetentionInput {
    pub phase: super::TransferPhase,
    pub has_prepared_copies: bool,
    pub copy_accepted: bool,
    pub active_readers: bool,
    pub now_ms: u64,
    pub retain_until_ms: Option<u64>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportRetentionAction {
    NothingOwned,
    Keep,
    Defer,
    CleanupNow,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRetention {
    pub action: ExportRetentionAction,
    pub reason: String,
    pub external_copies_recalled: bool,
}

fn mailto_encode(text: &str, out: &mut String) {
    for b in text.replace("\r\n", "\n").bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            b'\n' => out.push_str("%0D%0A"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
}
/// Builds the exact reviewed text and attachment list handed to an OS route.
pub fn export_handoff_plan(request: ExportPlanRequest) -> CoreResult<ExportPlan> {
    let super::TransferEffect::DispatchTransfer {
        id,
        idempotency_key,
        purpose,
        payload_json,
        payload_sha256,
        source_versions,
        stop_at_ms,
        attachments,
    } = request.dispatch
    else {
        return Err(ErrorCode::InvalidState.into());
    };
    let payload: TransferPayload =
        serde_json::from_str(&payload_json).map_err(|_| ErrorCode::OriginalMismatch)?;
    if purpose != TransferPurpose::Share
        || payload.purpose != TransferPurpose::Share
        || sha256(payload_json.as_bytes()) != payload_sha256
        || payload.sources != source_versions
        || payload.originals.len() != attachments.len()
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    if request.subject.len() > 256 || request.subject.chars().any(char::is_control) {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut export_attachments = vec![];
    for copy in &attachments {
        opaque_id(&copy.handle)?;
        if !payload
            .originals
            .iter()
            .any(|o| o.source == copy.source && o.prepared.as_ref() == Some(&copy.metadata()))
            || export_attachments
                .iter()
                .any(|a: &ExportAttachment| a.handle == copy.handle)
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        export_attachments.push(ExportAttachment {
            source: copy.source.clone(),
            handle: copy.handle.clone(),
            sha256: copy.sha256.clone(),
            bytes: copy.bytes,
            mime: copy.mime.clone(),
        });
    }
    let body_text = payload
        .collections
        .iter()
        .map(|c| c.body.as_str())
        .chain(payload.excerpts.iter().map(|e| e.body.as_str()))
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut capabilities = request.routes;
    capabilities.sort_by_key(|c| c.route);
    if capabilities.len() > 5 || capabilities.windows(2).any(|w| w[0].route == w[1].route) {
        return Err(ErrorCode::InvalidField.into());
    }
    let handles: Vec<String> = export_attachments
        .iter()
        .map(|a| a.handle.clone())
        .collect();
    let mut routes = vec![];
    for capability in &capabilities {
        // mailto and the clipboard never carry files; a host claim otherwise is refused.
        if capability.carries_attachments
            && matches!(
                capability.route,
                HandoffRoute::MailtoText | HandoffRoute::CopyText
            )
        {
            return Err(ErrorCode::InvalidField.into());
        }
        let mailto_uri = (capability.route == HandoffRoute::MailtoText).then(|| {
            let mut uri = String::from("mailto:?");
            if !request.subject.is_empty() {
                uri.push_str("subject=");
                mailto_encode(&request.subject, &mut uri);
                uri.push('&');
            }
            uri.push_str("body=");
            mailto_encode(&body_text, &mut uri);
            uri
        });
        let (carried, missing) = if capability.carries_attachments {
            (handles.clone(), vec![])
        } else {
            (vec![], handles.clone())
        };
        routes.push(ExportRoutePlan {
            route: capability.route,
            attachments: carried,
            missing_attachments: missing,
            mailto_uri,
        });
    }
    // Only an OS compose/share UI that carries every reviewed file is complete.
    let complete_route = routes
        .iter()
        .find(|r| {
            matches!(
                r.route,
                HandoffRoute::MailCompose | HandoffRoute::ShareSheet
            ) && r.missing_attachments.is_empty()
        })
        .map(|r| r.route);
    let body_route = routes
        .iter()
        .find(|r| r.route != HandoffRoute::FileSave)
        .map(|r| r.route);
    let file_route = routes
        .iter()
        .find(|r| r.route == HandoffRoute::FileSave && r.missing_attachments.is_empty())
        .map(|r| r.route);
    let mut fallback_routes = vec![];
    let reason = if routes.is_empty() {
        Some("no_handoff_route")
    } else if complete_route.is_some() {
        None
    } else {
        fallback_routes.extend(body_route);
        if !handles.is_empty() || body_route.is_none() {
            fallback_routes.extend(file_route);
        }
        Some(if handles.is_empty() {
            "compose_unavailable_text_fallback"
        } else if file_route.is_none() {
            "attachments_unavailable_on_this_client"
        } else {
            "attachments_need_separate_file_export"
        })
    }
    .map(str::to_owned);
    Ok(ExportPlan {
        policy_version: EXPORT_HANDOFF_POLICY.into(),
        export_id: id,
        idempotency_key,
        payload_sha256,
        stop_at_ms,
        subject: request.subject,
        body_sha256: sha256(body_text.as_bytes()),
        body_bytes: body_text.len(),
        body_text,
        attachments: export_attachments,
        routes,
        complete_route,
        fallback_routes,
        reason,
        sends_automatically: false,
    })
}
/// Checks what the host actually handed to the OS against the reviewed plan.
/// OS callbacks are UI/target observations, never SMTP acceptance or receipt.
pub fn check_export_handoff(
    plan: &ExportPlan,
    observation: HandoffObservation,
) -> CoreResult<HandoffVerdict> {
    if observation.export_id != plan.export_id || observation.payload_sha256 != plan.payload_sha256
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    if observation.attempt != 1 {
        // One explicit handoff per reviewed export; resend needs a new explicit transfer.
        return Err(ErrorCode::InvalidState.into());
    }
    let route = plan
        .routes
        .iter()
        .find(|r| r.route == observation.route)
        .ok_or(ErrorCode::InvalidField)?;
    if observation.body_sha256 != plan.body_sha256 || observation.body_bytes != plan.body_bytes {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let mut handed = vec![];
    for attachment in &observation.attachments {
        let known = plan
            .attachments
            .iter()
            .find(|a| a.handle == attachment.handle)
            .ok_or(ErrorCode::OriginalMismatch)?;
        if known.sha256 != attachment.sha256
            || known.bytes != attachment.bytes
            || handed.contains(&attachment.handle)
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        if !route.attachments.contains(&attachment.handle) {
            return Err(ErrorCode::InvalidField.into());
        }
        handed.push(attachment.handle.clone());
    }
    let status = match (observation.outcome, observation.route) {
        (OsHandoffOutcome::UiOpened, HandoffRoute::ShareSheet) => ExportHandoffStatus::ShareUiOpen,
        (OsHandoffOutcome::UiOpened, HandoffRoute::MailCompose | HandoffRoute::MailtoText) => {
            ExportHandoffStatus::ComposeOpened
        }
        (
            OsHandoffOutcome::TargetChosen | OsHandoffOutcome::Completed,
            HandoffRoute::MailCompose | HandoffRoute::ShareSheet | HandoffRoute::MailtoText,
        ) => ExportHandoffStatus::HandedToTarget,
        (OsHandoffOutcome::FileSaved, HandoffRoute::FileSave) => ExportHandoffStatus::FileSaved,
        (OsHandoffOutcome::TextCopied, HandoffRoute::CopyText) => ExportHandoffStatus::TextCopied,
        (OsHandoffOutcome::Cancelled, _) => ExportHandoffStatus::Cancelled,
        (OsHandoffOutcome::Failed, _) => ExportHandoffStatus::Failed,
        (OsHandoffOutcome::Unknown, _) => ExportHandoffStatus::HandoffUnknown,
        _ => return Err(ErrorCode::InvalidField.into()),
    };
    let reached = matches!(
        status,
        ExportHandoffStatus::ComposeOpened
            | ExportHandoffStatus::HandedToTarget
            | ExportHandoffStatus::FileSaved
            | ExportHandoffStatus::TextCopied
    );
    let missing: Vec<String> = plan
        .attachments
        .iter()
        .filter(|a| !handed.contains(&a.handle))
        .map(|a| a.handle.clone())
        .collect();
    let receipt = format!(
        "handoff-{}",
        &sha256(
            serde_json::json!([EXPORT_HANDOFF_POLICY, plan.export_id, observation.route])
                .to_string()
                .as_bytes()
        )[..32]
    );
    let flow_event = match status {
        ExportHandoffStatus::ShareUiOpen => None,
        _ if reached => Some(super::TransferEvent::HandoffAccepted {
            effect_id: plan.export_id.clone(),
            payload_sha256: plan.payload_sha256.clone(),
            receipt_id: receipt,
        }),
        _ => Some(super::TransferEvent::EffectFailed {
            effect_id: plan.export_id.clone(),
            error: if status == ExportHandoffStatus::Failed {
                crate::runtime::HostFailure::Unavailable
            } else {
                crate::runtime::HostFailure::Unknown
            },
        }),
    };
    let reason = match status {
        ExportHandoffStatus::ShareUiOpen => "share_ui_open_target_not_chosen",
        ExportHandoffStatus::ComposeOpened => "compose_ui_opened_user_sends_delivery_unconfirmed",
        ExportHandoffStatus::HandedToTarget => "os_handoff_delivery_unconfirmed",
        ExportHandoffStatus::FileSaved => "file_saved_user_attaches",
        ExportHandoffStatus::TextCopied => "text_copied_user_pastes",
        ExportHandoffStatus::Cancelled => "handoff_cancelled_no_resend",
        ExportHandoffStatus::Failed => "handoff_failed_no_resend",
        ExportHandoffStatus::HandoffUnknown => "handoff_outcome_unknown_no_resend",
    };
    Ok(HandoffVerdict {
        status,
        route: observation.route,
        needs_file_fallback: reached && !missing.is_empty(),
        handed_attachments: handed,
        missing_attachments: missing,
        late: observation.observed_at_ms >= plan.stop_at_ms,
        delivery_confirmed: false,
        reason: reason.into(),
        flow_event,
    })
}
/// Decides when Memoed's own protected temporary copies may be cleaned. It never
/// deletes before a terminal outcome, active readers end, the target accepts the
/// copy or the host-chosen retention deadline passes, and never recalls external copies.
pub fn export_copy_retention(input: ExportRetentionInput) -> CoreResult<ExportRetention> {
    use super::TransferPhase as P;
    let (action, reason) = if input.phase == P::Synced {
        return Err(ErrorCode::InvalidField.into());
    } else if !input.has_prepared_copies {
        (ExportRetentionAction::NothingOwned, "no_owned_copy")
    } else if input.active_readers {
        (
            ExportRetentionAction::Defer,
            "owned_copy_has_active_readers",
        )
    } else {
        match input.phase {
            P::Cancelled | P::Expired | P::Invalidated => {
                (ExportRetentionAction::CleanupNow, "never_handed_off")
            }
            P::HandedOff | P::Unknown if input.copy_accepted => {
                (ExportRetentionAction::CleanupNow, "target_accepted_copy")
            }
            P::HandedOff | P::Unknown => match input.retain_until_ms {
                Some(until) if input.now_ms >= until => (
                    ExportRetentionAction::CleanupNow,
                    "protected_copy_retention_expired",
                ),
                Some(_) => (ExportRetentionAction::Keep, "awaiting_target_copy"),
                None => (ExportRetentionAction::Keep, "retention_deadline_required"),
            },
            _ => (ExportRetentionAction::Keep, "transfer_in_progress"),
        }
    };
    Ok(ExportRetention {
        action,
        reason: reason.into(),
        external_copies_recalled: false,
    })
}
