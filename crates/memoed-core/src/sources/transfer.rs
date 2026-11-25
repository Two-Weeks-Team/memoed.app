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

// Reviewed export handoff. Pure decisions over a claimed Share dispatch in a
// transfer state: no OS call, mail send, resend, delivery claim or recall.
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
    /// Host-verified `mailto` URI byte limit of this client; Core never invents one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_mailto_uri_bytes: Option<usize>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportPlanRequest {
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
    pub usable: bool,
    pub attachments: Vec<String>,
    pub missing_attachments: Vec<String>,
    pub mailto_uri: Option<String>,
    pub mailto_uri_bytes: Option<usize>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportPlanReason {
    NoHandoffRoute,
    ComposeUnavailableTextFallback,
    AttachmentsUnavailableOnThisClient,
    AttachmentsNeedSeparateFileExport,
    MailtoBodyTooLong,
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
    pub capabilities: Vec<HandoffRouteCapability>,
    pub body_text: String,
    pub body_sha256: String,
    pub body_bytes: usize,
    pub attachments: Vec<ExportAttachment>,
    pub routes: Vec<ExportRoutePlan>,
    pub complete_route: Option<HandoffRoute>,
    pub fallback_routes: Vec<HandoffRoute>,
    pub reason: Option<ExportPlanReason>,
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffVerdictReason {
    ShareUiOpenTargetNotChosen,
    ComposeUiOpenedUserSendsDeliveryUnconfirmed,
    OsHandoffDeliveryUnconfirmed,
    FileSavedUserAttaches,
    TextCopiedUserPastes,
    HandoffCancelledNoResend,
    HandoffFailedNoResend,
    HandoffOutcomeUnknownNoResend,
    EarlierHandoffStands,
    FlowNoLongerAwaitsOutcome,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffVerdict {
    pub status: ExportHandoffStatus,
    pub route: HandoffRoute,
    /// Handles the host reports it handed over; Core checked their bytes/hash.
    pub handed_attachments: Vec<String>,
    pub missing_attachments: Vec<String>,
    pub needs_file_fallback: bool,
    pub late: bool,
    pub delivery_confirmed: bool,
    pub reason: HandoffVerdictReason,
    pub flow_event: Option<super::TransferEvent>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetentionDeadline {
    pub clock_domain: String,
    pub at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRetentionInput {
    pub phase: super::TransferPhase,
    pub has_prepared_copies: bool,
    /// Only a host observation that the target read the file into its own storage.
    pub copy_accepted: bool,
    pub active_readers: bool,
    pub clock_domain: String,
    pub now_ms: u64,
    pub retain_until: Option<RetentionDeadline>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportRetentionAction {
    NothingOwned,
    Keep,
    Defer,
    CleanupNow,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportRetentionReason {
    NoOwnedCopy,
    OwnedCopyHasActiveReaders,
    TransferInProgress,
    NeverHandedOff,
    TargetAcceptedCopy,
    ProtectedCopyRetentionExpired,
    AwaitingTargetCopy,
    RetentionDeadlineRequired,
    RetentionClockChanged,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRetention {
    pub action: ExportRetentionAction,
    pub reason: ExportRetentionReason,
    /// The deadline belongs to another clock: the host must set a new deadline in
    /// the current clock domain or offer the user a cleanup; Core never compares it.
    pub reanchor_required: bool,
    pub external_copies_recalled: bool,
}

const HEX: &[u8; 16] = b"0123456789ABCDEF";
/// RFC 6068 percent-encoding of LF-normalized text; LF is written as CRLF.
fn mailto_encode(text: &str, out: &mut String) {
    out.reserve(text.len() * 3);
    for b in text.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            b'\n' => out.push_str("%0D%0A"),
            _ => {
                out.push('%');
                out.push(HEX[usize::from(b >> 4)] as char);
                out.push(HEX[usize::from(b & 15)] as char);
            }
        }
    }
}
fn lf_normalized(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}
/// The claimed, reviewed Share dispatch of a transfer state. Mirrors
/// `transfer_flow::dispatch` so a host cannot substitute payload or copies.
fn claimed_share_dispatch(
    s: &super::TransferState,
) -> CoreResult<(&str, &str, &[PreparedOriginalCopy])> {
    let payload_json =
        serde_json::to_string(&s.preview.payload).map_err(|_| ErrorCode::InvalidState)?;
    let payload_sha256 = &s.preview.payload_sha256;
    if s.spec.purpose != TransferPurpose::Share
        || s.preview.payload.purpose != TransferPurpose::Share
        || !s.dispatched
        || !s.preview.ready
        || s.phase == super::TransferPhase::Cancelled
    {
        return Err(ErrorCode::InvalidState.into());
    }
    if payload_json != s.preview.payload_json
        || sha256(payload_json.as_bytes()) != *payload_sha256
        || s.reviewed_sha256.as_ref() != Some(payload_sha256)
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let key = sha256(
        serde_json::json!([
            "memoed-transfer@1",
            s.spec.owner_id,
            s.spec.run_id,
            payload_sha256
        ])
        .to_string()
        .as_bytes(),
    );
    let expected_id = format!("{}:dispatch", s.spec.run_id);
    for command in s.outbox.iter().filter(|c| c.claimed) {
        if let super::TransferEffect::DispatchTransfer {
            id,
            idempotency_key,
            purpose,
            payload_json: sent_json,
            payload_sha256: sent_sha256,
            source_versions,
            stop_at_ms,
            attachments,
        } = &command.effect
        {
            if *id != expected_id
                || *idempotency_key != key
                || *purpose != TransferPurpose::Share
                || *sent_json != payload_json
                || sent_sha256 != payload_sha256
                || *source_versions != s.preview.payload.sources
                || *stop_at_ms != s.spec.stop_at_ms
                || *attachments != s.prepared_copies
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            return Ok((id, idempotency_key, attachments));
        }
    }
    Err(ErrorCode::InvalidState.into())
}
/// Builds the exact reviewed text and attachment list handed to an OS route
/// from the claimed Share dispatch of `state`. A new plan is issued only while
/// the export is still current: no revocation/correction/deadline veto, the
/// dispatch is in flight or already handed off, and no owned copy is cleaned.
pub fn export_handoff_plan(
    state: &super::TransferState,
    request: ExportPlanRequest,
) -> CoreResult<ExportPlan> {
    if state.publication_veto
        || !matches!(
            state.phase,
            super::TransferPhase::Sending | super::TransferPhase::HandedOff
        )
    {
        return Err(ErrorCode::InvalidState.into());
    }
    // Owned copies that are being or were cleaned cannot be attached again.
    if !state.prepared_copies.is_empty()
        && (state.cleanup_complete
            || matches!(
                state.pending,
                Some(
                    super::TransferEffect::CleanupPreparedCopies { .. }
                        | super::TransferEffect::InspectPreparedCopies { .. }
                )
            ))
    {
        return Err(ErrorCode::InvalidState.into());
    }
    derive_plan(state, request)
}
/// The plan of a claimed Share dispatch regardless of later veto, so that an
/// observation made with an earlier plan can still be checked and recorded.
fn derive_plan(state: &super::TransferState, request: ExportPlanRequest) -> CoreResult<ExportPlan> {
    let (export_id, idempotency_key, copies) = claimed_share_dispatch(state)?;
    let payload = &state.preview.payload;
    if request.subject.chars().count() > 256 || request.subject.chars().any(char::is_control) {
        return Err(ErrorCode::InvalidField.into());
    }
    // Each reviewed original has exactly one prepared copy and vice versa.
    if copies.len() != payload.originals.len() {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let mut used = vec![false; copies.len()];
    for original in &payload.originals {
        let prepared = original
            .prepared
            .as_ref()
            .ok_or(ErrorCode::OriginalMismatch)?;
        let matches: Vec<usize> = copies
            .iter()
            .enumerate()
            .filter(|(_, c)| {
                c.source == original.source
                    && c.original_sha256 == original.original_sha256
                    && c.sha256 == prepared.sha256
                    && c.bytes == prepared.bytes
                    && c.mime == prepared.mime
                    && c.metadata_policy == prepared.metadata_policy
            })
            .map(|(i, _)| i)
            .collect();
        match matches.as_slice() {
            [only] if !used[*only] => used[*only] = true,
            _ => return Err(ErrorCode::OriginalMismatch.into()),
        }
    }
    let mut attachments: Vec<ExportAttachment> = Vec::with_capacity(copies.len());
    for copy in copies {
        opaque_id(&copy.handle)?;
        if attachments.iter().any(|a| a.handle == copy.handle) {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        attachments.push(ExportAttachment {
            source: copy.source.clone(),
            handle: copy.handle.clone(),
            sha256: copy.sha256.clone(),
            bytes: copy.bytes,
            mime: copy.mime.clone(),
        });
    }
    // Each part is LF-normalized before joining, so a lone CR at a part end keeps
    // its own line break. One body is hashed, counted and encoded for every route.
    let parts: Vec<String> = payload
        .collections
        .iter()
        .map(|c| c.body.as_str())
        .chain(payload.excerpts.iter().map(|e| e.body.as_str()))
        .map(lf_normalized)
        .collect();
    let body_text = parts.join("\n\n");
    let mut capabilities = request.routes;
    capabilities.sort_by_key(|c| c.route);
    if capabilities.len() > 5 || capabilities.windows(2).any(|w| w[0].route == w[1].route) {
        return Err(ErrorCode::InvalidField.into());
    }
    let handles: Vec<String> = attachments.iter().map(|a| a.handle.clone()).collect();
    let mut routes = Vec::with_capacity(capabilities.len());
    let mut mailto_too_long = false;
    for capability in &capabilities {
        let text_only = matches!(
            capability.route,
            HandoffRoute::MailtoText | HandoffRoute::CopyText
        );
        // mailto and the clipboard never carry files; a host claim otherwise is refused.
        if (capability.carries_attachments && text_only)
            || (capability.max_mailto_uri_bytes.is_some()
                && capability.route != HandoffRoute::MailtoText)
            || capability.max_mailto_uri_bytes == Some(0)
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
        let mailto_uri_bytes = mailto_uri.as_ref().map(String::len);
        let usable = match (mailto_uri_bytes, capability.max_mailto_uri_bytes) {
            (Some(bytes), Some(limit)) => bytes <= limit,
            _ => true,
        };
        mailto_too_long |= !usable;
        let (carried, missing) = if capability.carries_attachments {
            (handles.clone(), vec![])
        } else {
            (vec![], handles.clone())
        };
        routes.push(ExportRoutePlan {
            route: capability.route,
            usable,
            attachments: carried,
            missing_attachments: missing,
            mailto_uri,
            mailto_uri_bytes,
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
        .find(|r| r.usable && r.route != HandoffRoute::FileSave)
        .map(|r| r.route);
    let file_route = routes
        .iter()
        .find(|r| r.route == HandoffRoute::FileSave && r.missing_attachments.is_empty())
        .map(|r| r.route);
    let mut fallback_routes = vec![];
    let reason = if routes.is_empty() {
        Some(ExportPlanReason::NoHandoffRoute)
    } else if complete_route.is_some() {
        None
    } else {
        fallback_routes.extend(body_route);
        if !handles.is_empty() || body_route.is_none() {
            fallback_routes.extend(file_route);
        }
        Some(if mailto_too_long {
            ExportPlanReason::MailtoBodyTooLong
        } else if handles.is_empty() {
            ExportPlanReason::ComposeUnavailableTextFallback
        } else if file_route.is_none() {
            ExportPlanReason::AttachmentsUnavailableOnThisClient
        } else {
            ExportPlanReason::AttachmentsNeedSeparateFileExport
        })
    };
    Ok(ExportPlan {
        policy_version: EXPORT_HANDOFF_POLICY.into(),
        export_id: export_id.to_owned(),
        idempotency_key: idempotency_key.to_owned(),
        payload_sha256: state.preview.payload_sha256.clone(),
        stop_at_ms: state.spec.stop_at_ms,
        subject: request.subject,
        capabilities,
        body_sha256: sha256(body_text.as_bytes()),
        body_bytes: body_text.len(),
        body_text,
        attachments,
        routes,
        complete_route,
        fallback_routes,
        reason,
        sends_automatically: false,
    })
}
/// One OS handoff fact per export: every route of the same export reports the
/// same receipt, so a fallback route or a lost-ACK replay is idempotent.
fn export_receipt(export_id: &str) -> String {
    let digest = sha256(
        serde_json::json!([EXPORT_HANDOFF_POLICY, export_id])
            .to_string()
            .as_bytes(),
    );
    format!("handoff-{}", &digest[..32])
}
/// Checks what the host actually handed to the OS against the plan that
/// `state` derives. OS callbacks are UI/target observations, never SMTP
/// acceptance or receipt.
pub fn check_export_handoff(
    state: &super::TransferState,
    plan: &ExportPlan,
    observation: HandoffObservation,
) -> CoreResult<HandoffVerdict> {
    let derived = derive_plan(
        state,
        ExportPlanRequest {
            subject: plan.subject.clone(),
            routes: plan.capabilities.clone(),
        },
    )?;
    if derived != *plan
        || observation.export_id != plan.export_id
        || observation.payload_sha256 != plan.payload_sha256
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    if observation.attempt != 1 {
        // Host-reported; the flow's single dispatch claim and receipt are the defence.
        return Err(ErrorCode::InvalidState.into());
    }
    let route = plan
        .routes
        .iter()
        .find(|r| r.route == observation.route && r.usable)
        .ok_or(ErrorCode::InvalidField)?;
    if observation.body_sha256 != plan.body_sha256 || observation.body_bytes != plan.body_bytes {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let mut handed: Vec<String> = Vec::with_capacity(observation.attachments.len());
    for attachment in observation.attachments {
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
        handed.push(attachment.handle);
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
    let awaiting = state.receipt_id.is_none()
        && state.pending.as_ref().map(super::TransferEffect::id) == Some(plan.export_id.as_str());
    let (reason, flow_event) = match status {
        ExportHandoffStatus::ShareUiOpen => {
            (HandoffVerdictReason::ShareUiOpenTargetNotChosen, None)
        }
        _ if reached => (
            match status {
                ExportHandoffStatus::ComposeOpened => {
                    HandoffVerdictReason::ComposeUiOpenedUserSendsDeliveryUnconfirmed
                }
                ExportHandoffStatus::FileSaved => HandoffVerdictReason::FileSavedUserAttaches,
                ExportHandoffStatus::TextCopied => HandoffVerdictReason::TextCopiedUserPastes,
                _ => HandoffVerdictReason::OsHandoffDeliveryUnconfirmed,
            },
            Some(super::TransferEvent::HandoffAccepted {
                effect_id: plan.export_id.clone(),
                payload_sha256: plan.payload_sha256.clone(),
                receipt_id: export_receipt(&plan.export_id),
            }),
        ),
        // A later cancel/failure on another route never undoes a recorded handoff.
        _ if state.receipt_id.is_some() => (HandoffVerdictReason::EarlierHandoffStands, None),
        // After a deadline or cancel the flow no longer owes this outcome.
        _ if !awaiting => (HandoffVerdictReason::FlowNoLongerAwaitsOutcome, None),
        // A share sheet dismissed before any target: the flow closes it as declined
        // and owes cleanup of the protected copies at once.
        ExportHandoffStatus::Cancelled if observation.route == HandoffRoute::ShareSheet => (
            HandoffVerdictReason::HandoffCancelledNoResend,
            Some(super::TransferEvent::HandoffDeclined {
                effect_id: plan.export_id.clone(),
            }),
        ),
        _ => (
            match status {
                ExportHandoffStatus::Cancelled => HandoffVerdictReason::HandoffCancelledNoResend,
                ExportHandoffStatus::Failed => HandoffVerdictReason::HandoffFailedNoResend,
                _ => HandoffVerdictReason::HandoffOutcomeUnknownNoResend,
            },
            Some(super::TransferEvent::EffectFailed {
                effect_id: plan.export_id.clone(),
                error: if status == ExportHandoffStatus::Failed {
                    crate::runtime::HostFailure::Unavailable
                } else {
                    crate::runtime::HostFailure::Unknown
                },
            }),
        ),
    };
    Ok(HandoffVerdict {
        status,
        route: observation.route,
        needs_file_fallback: reached && !missing.is_empty(),
        handed_attachments: handed,
        missing_attachments: missing,
        late: observation.observed_at_ms >= plan.stop_at_ms,
        delivery_confirmed: false,
        reason,
        flow_event,
    })
}
/// Decides when Memoed's own protected temporary copies may be cleaned. It never
/// deletes before a terminal outcome, active readers end, the target accepts the
/// copy or a same-clock deadline passes, and never recalls external copies.
pub fn export_copy_retention(input: ExportRetentionInput) -> CoreResult<ExportRetention> {
    use super::TransferPhase as P;
    use ExportRetentionAction as A;
    use ExportRetentionReason as R;
    opaque_id(&input.clock_domain)?;
    if let Some(deadline) = &input.retain_until {
        opaque_id(&deadline.clock_domain)?;
    }
    let (action, reason) = if input.phase == P::Synced {
        return Err(ErrorCode::InvalidField.into());
    } else if !input.has_prepared_copies {
        (A::NothingOwned, R::NoOwnedCopy)
    } else if input.active_readers {
        (A::Defer, R::OwnedCopyHasActiveReaders)
    } else {
        match input.phase {
            P::Cancelled | P::Expired | P::Invalidated => (A::CleanupNow, R::NeverHandedOff),
            P::HandedOff | P::Unknown if input.copy_accepted => {
                (A::CleanupNow, R::TargetAcceptedCopy)
            }
            P::HandedOff | P::Unknown => match &input.retain_until {
                None => (A::Keep, R::RetentionDeadlineRequired),
                // A deadline from another clock cannot be compared safely.
                Some(d) if d.clock_domain != input.clock_domain => {
                    (A::Keep, R::RetentionClockChanged)
                }
                Some(d) if input.now_ms >= d.at_ms => {
                    (A::CleanupNow, R::ProtectedCopyRetentionExpired)
                }
                Some(_) => (A::Keep, R::AwaitingTargetCopy),
            },
            _ => (A::Keep, R::TransferInProgress),
        }
    };
    Ok(ExportRetention {
        action,
        reason,
        reanchor_required: reason == R::RetentionClockChanged,
        external_copies_recalled: false,
    })
}
