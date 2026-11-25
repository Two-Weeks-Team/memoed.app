//! Transfer lifecycle. No I/O, inference, automatic retry or delivery claim.
use super::*;
use crate::{CoreResult, ErrorCode, MAX_REVISION, content::sha256};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferRunSpec {
    pub run_id: String,
    pub clock_domain: String,
    pub started_at_ms: u64,
    pub stop_at_ms: u64,
    pub consent_epoch: u64,
    pub intent: TransferIntent,
    pub sources: Vec<SourceDescriptor>,
    pub reviewed_sha256: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferRunIdentity {
    pub run_id: String,
    pub owner_id: String,
    pub clock_domain: String,
    pub started_at_ms: u64,
    pub stop_at_ms: u64,
    pub consent_epoch: u64,
    pub purpose: TransferPurpose,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferAuthority {
    pub owner_id: String,
    pub scope_digest: String,
    pub consent_epoch: u64,
    pub source_versions: Vec<SourceVersionRef>,
    pub sync: bool,
    pub share: bool,
    pub cloud_ai: bool,
    pub revoked: bool,
    pub observed_at_ms: u64,
    pub server_sequence: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferPhase {
    AwaitingOriginalCopy,
    AwaitingReview,
    AwaitingConsent,
    Ready,
    Sending,
    Cancelling,
    HandedOff,
    Synced,
    Cancelled,
    Unknown,
    Expired,
    Invalidated,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TransferEffect {
    DispatchTransfer {
        id: String,
        idempotency_key: String,
        purpose: TransferPurpose,
        payload_json: String,
        payload_sha256: String,
        source_versions: Vec<SourceVersionRef>,
        stop_at_ms: u64,
        attachments: Vec<PreparedOriginalCopy>,
    },
    PrepareOriginalCopy {
        id: String,
        idempotency_key: String,
        source: SourceVersionRef,
        original_sha256: String,
        original_bytes: u64,
        handle: String,
        remove_metadata: bool,
        stop_at_ms: u64,
    },
    QueryOriginalCopy {
        id: String,
        target_effect_id: String,
        idempotency_key: String,
    },
    CleanupPreparedCopies {
        id: String,
        handles: Vec<String>,
        copies: Vec<PreparedOriginalCopy>,
        require_no_active_readers: bool,
    },
    InspectPreparedCopies {
        id: String,
        handles: Vec<String>,
        copies: Vec<PreparedOriginalCopy>,
    },
    CancelOperation {
        id: String,
        target_effect_id: String,
    },
}
impl TransferEffect {
    pub fn id(&self) -> &str {
        match self {
            Self::DispatchTransfer { id, .. }
            | Self::CancelOperation { id, .. }
            | Self::PrepareOriginalCopy { id, .. }
            | Self::QueryOriginalCopy { id, .. }
            | Self::CleanupPreparedCopies { id, .. }
            | Self::InspectPreparedCopies { id, .. } => id,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferCommand {
    pub effect: TransferEffect,
    pub claimed: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferState {
    pub spec: TransferRunIdentity,
    pub revision: u64,
    pub last_now_ms: u64,
    pub phase: TransferPhase,
    pub reason: Option<String>,
    pub preview: TransferPreview,
    pub reviewed_sha256: Option<String>,
    pub pending: Option<TransferEffect>,
    pub outbox: Vec<TransferCommand>,
    pub dispatched: bool,
    pub receipt_id: Option<String>,
    pub last_server_sequence: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_dispatch_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_commit_sequence: Option<u64>,
    pub publication_veto: bool,
    pub prepared_copies: Vec<PreparedOriginalCopy>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub absent_copy_effect_ids: Vec<String>,
    pub cleanup_complete: bool,
    pub cleanup_failed: bool,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferView {
    pub phase: TransferPhase,
    pub current: bool,
    pub delivered: bool,
    pub can_retry: bool,
    pub reviewed: bool,
    pub reason: Option<String>,
    pub payload_sha256: String,
    pub payload_bytes: usize,
    pub cleanup_required: bool,
    pub cleanup_failed: bool,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResult {
    pub state: TransferState,
    pub view: TransferView,
    pub effect: Option<TransferEffect>,
    pub effects: Vec<TransferEffect>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TransferEvent {
    Tick {},
    Cancel {},
    Reviewed {
        payload_sha256: String,
    },
    HandoffAccepted {
        effect_id: String,
        payload_sha256: String,
        receipt_id: String,
    },
    /// The OS share UI was dismissed before any target received the payload.
    HandoffDeclined {
        effect_id: String,
    },
    SyncCommitted {
        effect_id: String,
        payload_sha256: String,
        receipt_id: String,
        server_sequence: u64,
    },
    EffectFailed {
        effect_id: String,
        error: crate::runtime::HostFailure,
    },
    CancellationFinished {
        effect_id: String,
    },
    OriginalCopyPrepared {
        effect_id: String,
        copy: PreparedOriginalCopy,
    },
    OriginalCopyAbsent {
        effect_id: String,
    },
    CleanupRequested {},
    CopiesCleaned {
        effect_id: String,
        removed_handles: Vec<String>,
    },
    CopyCleanupDeferred {
        effect_id: String,
        active_handles: Vec<String>,
    },
    CopyCleanupObserved {
        effect_id: String,
        remaining_handles: Vec<String>,
    },
}
fn bad() -> crate::CoreError {
    ErrorCode::InvalidState.into()
}
fn inc(n: u64) -> CoreResult<u64> {
    if n >= MAX_REVISION {
        Err(ErrorCode::RevisionExhausted.into())
    } else {
        Ok(n + 1)
    }
}
fn terminal(phase: TransferPhase) -> bool {
    matches!(
        phase,
        TransferPhase::HandedOff
            | TransferPhase::Synced
            | TransferPhase::Cancelled
            | TransferPhase::Unknown
            | TransferPhase::Expired
            | TransferPhase::Invalidated
    )
}
// A claimed share dispatch reaches `Cancelled` only through `HandoffDeclined`.
fn declined(s: &TransferState) -> bool {
    s.dispatched && s.phase == TransferPhase::Cancelled
}
fn unresolved_copy(s: &TransferState) -> Option<&TransferEffect> {
    let source = &s
        .preview
        .original_copies
        .get(s.prepared_copies.len())?
        .source;
    s.outbox.iter().rev().find(|c|c.claimed && !s.absent_copy_effect_ids.iter().any(|id|id==c.effect.id()) && matches!(&c.effect,TransferEffect::PrepareOriginalCopy{source:target,..} if target==source)).map(|c|&c.effect)
}
fn view(s: &TransferState) -> TransferView {
    TransferView {
        phase: s.phase,
        current: !s.publication_veto
            && matches!(s.phase, TransferPhase::HandedOff | TransferPhase::Synced),
        delivered: false,
        can_retry: false,
        reviewed: s.preview.ready
            && s.reviewed_sha256.as_deref() == Some(&s.preview.payload_sha256),
        reason: s.reason.clone(),
        payload_sha256: s.preview.payload_sha256.clone(),
        payload_bytes: s.preview.payload_bytes,
        cleanup_required: (!s.prepared_copies.is_empty() && !s.cleanup_complete)
            || unresolved_copy(s).is_some(),
        cleanup_failed: s.cleanup_failed,
    }
}
fn result(s: TransferState, effect: Option<TransferEffect>) -> TransferResult {
    TransferResult {
        view: view(&s),
        effects: effect.iter().cloned().collect(),
        effect,
        state: s,
    }
}
fn dispatch(s: &TransferState) -> TransferEffect {
    TransferEffect::DispatchTransfer {
        id: format!("{}:dispatch", s.spec.run_id),
        idempotency_key: sha256(
            serde_json::json!([
                "memoed-transfer@1",
                s.spec.owner_id,
                s.spec.run_id,
                s.preview.payload_sha256
            ])
            .to_string()
            .as_bytes(),
        ),
        purpose: s.spec.purpose,
        payload_json: s.preview.payload_json.clone(),
        payload_sha256: s.preview.payload_sha256.clone(),
        source_versions: s.preview.payload.sources.clone(),
        stop_at_ms: s.spec.stop_at_ms,
        attachments: s.prepared_copies.clone(),
    }
}
fn copy_effect(s: &TransferState, index: usize) -> CoreResult<TransferEffect> {
    let request = s.preview.original_copies.get(index).ok_or_else(bad)?;
    Ok(TransferEffect::PrepareOriginalCopy {
        id: format!("{}:copy:{index}", s.spec.run_id),
        idempotency_key: sha256(
            serde_json::json!([
                "memoed-export@1",
                s.spec.owner_id,
                s.spec.run_id,
                request.source,
                request.original.sha256
            ])
            .to_string()
            .as_bytes(),
        ),
        source: request.source.clone(),
        original_sha256: request.original.sha256.clone(),
        original_bytes: request.original.bytes,
        handle: request.original.handle.clone().ok_or_else(bad)?,
        remove_metadata: true,
        stop_at_ms: s.spec.stop_at_ms,
    })
}
fn enqueue_copy(s: &mut TransferState) -> CoreResult<()> {
    if s.outbox.len() >= 24 {
        s.pending = None;
        s.phase = TransferPhase::Unknown;
        s.reason = Some("local_command_limit".into());
        return Ok(());
    }
    let effect = copy_effect(s, s.prepared_copies.len())?;
    s.pending = Some(effect.clone());
    s.outbox.push(TransferCommand {
        effect,
        claimed: false,
    });
    s.phase = TransferPhase::AwaitingOriginalCopy;
    Ok(())
}
fn enqueue_copy_query(s: &mut TransferState, target: &TransferEffect) -> CoreResult<()> {
    if s.outbox.len() >= 24 {
        s.pending = None;
        s.phase = TransferPhase::Unknown;
        s.reason = Some("copy_receipt_attempt_limit".into());
        return Ok(());
    }
    let TransferEffect::PrepareOriginalCopy {
        id,
        idempotency_key,
        ..
    } = target
    else {
        return Err(bad());
    };
    let effect = TransferEffect::QueryOriginalCopy {
        id: format!("{}:copy-query:{}", s.spec.run_id, s.outbox.len()),
        target_effect_id: id.clone(),
        idempotency_key: idempotency_key.clone(),
    };
    s.pending = Some(effect.clone());
    s.outbox.push(TransferCommand {
        effect,
        claimed: false,
    });
    if !s.publication_veto {
        s.phase = TransferPhase::AwaitingOriginalCopy;
    }
    s.reason = Some("reconciling_local_copy_receipt".into());
    Ok(())
}
fn validate_copy(s: &TransferState, index: usize, copy: &PreparedOriginalCopy) -> CoreResult<()> {
    let request = s.preview.original_copies.get(index).ok_or_else(bad)?;
    opaque_id(&copy.handle)?;
    let mime_ok = match request.kind {
        crate::SourceKind::Note => copy.mime == "text/plain",
        crate::SourceKind::Photo => matches!(copy.mime.as_str(), "image/png" | "image/jpeg"),
        crate::SourceKind::Audio => matches!(copy.mime.as_str(), "audio/wav" | "audio/mp4"),
        crate::SourceKind::Video => copy.mime == "video/mp4",
        crate::SourceKind::Web => matches!(copy.mime.as_str(), "text/plain" | "application/pdf"),
        crate::SourceKind::Event | crate::SourceKind::Capture => copy.mime == "application/json",
    };
    if copy.source != request.source
        || copy.original_sha256 != request.original.sha256
        || !hash_valid(&copy.sha256)
        || copy.bytes == 0
        || copy.bytes > 100 * 1024 * 1024
        || copy.metadata_policy != "memoed-export@1"
        || !mime_ok
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    if matches!(
        request.kind,
        crate::SourceKind::Note | crate::SourceKind::Web
    ) && copy.mime == "text/plain"
        && (copy.sha256 != request.original.sha256 || copy.bytes != request.original.bytes)
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let already: u64 = s.prepared_copies.iter().take(index).map(|c| c.bytes).sum();
    if already + copy.bytes > 100 * 1024 * 1024 {
        return Err(ErrorCode::OutputTooLarge.into());
    }
    Ok(())
}
fn refresh_preview(s: &mut TransferState) -> CoreResult<()> {
    s.preview.payload_json = serde_json::to_string(&s.preview.payload).map_err(|_| bad())?;
    s.preview.payload_sha256 = sha256(s.preview.payload_json.as_bytes());
    s.preview.payload_bytes = s.preview.payload_json.len();
    if s.preview.payload_bytes > 256 * 1024 {
        return Err(ErrorCode::OutputTooLarge.into());
    }
    s.preview.ready = s
        .preview
        .payload
        .originals
        .iter()
        .all(|o| o.prepared.is_some());
    s.preview.reason = if s.preview.ready {
        None
    } else {
        Some("original_copy_required".into())
    };
    s.reviewed_sha256 = None;
    Ok(())
}
fn dispatch_command(s: &TransferState) -> Option<&TransferCommand> {
    s.outbox
        .iter()
        .find(|c| matches!(c.effect, TransferEffect::DispatchTransfer { .. }))
}
fn cleanup_handles(s: &TransferState) -> Vec<String> {
    s.prepared_copies.iter().map(|c| c.handle.clone()).collect()
}
fn enqueue_cleanup(s: &mut TransferState) -> CoreResult<()> {
    if s.cleanup_complete || s.prepared_copies.is_empty() {
        return Ok(());
    }
    if s.pending.as_ref().is_some_and(|p| {
        matches!(
            p,
            TransferEffect::CleanupPreparedCopies { .. }
                | TransferEffect::InspectPreparedCopies { .. }
        )
    }) {
        return Ok(());
    }
    if s.outbox.len() >= 24 {
        s.cleanup_failed = true;
        s.reason = Some("cleanup_attempt_limit".into());
        return Ok(());
    }
    let effect = TransferEffect::CleanupPreparedCopies {
        id: format!("{}:cleanup:{}", s.spec.run_id, s.outbox.len()),
        handles: cleanup_handles(s),
        copies: s.prepared_copies.clone(),
        require_no_active_readers: true,
    };
    s.pending = Some(effect.clone());
    s.outbox.push(TransferCommand {
        effect,
        claimed: false,
    });
    s.cleanup_failed = false;
    Ok(())
}
fn enqueue_cleanup_inspection(s: &mut TransferState) -> CoreResult<()> {
    if s.outbox.len() >= 24 {
        s.pending = None;
        s.cleanup_failed = true;
        s.reason = Some("cleanup_inspection_limit".into());
        return Ok(());
    }
    let effect = TransferEffect::InspectPreparedCopies {
        id: format!("{}:inspect:{}", s.spec.run_id, s.outbox.len()),
        handles: cleanup_handles(s),
        copies: s.prepared_copies.clone(),
    };
    s.pending = Some(effect.clone());
    s.outbox.push(TransferCommand {
        effect,
        claimed: false,
    });
    Ok(())
}
fn enqueue(s: &mut TransferState) -> CoreResult<()> {
    if s.outbox.len() >= 24 {
        s.pending = None;
        s.phase = TransferPhase::Unknown;
        s.reason = Some("local_command_limit".into());
        return Ok(());
    }
    if s.publication_veto
        || dispatch_command(s).is_some()
        || !s.preview.ready
        || s.reviewed_sha256.as_deref() != Some(&s.preview.payload_sha256)
    {
        return Err(bad());
    }
    let effect = dispatch(s);
    s.pending = Some(effect.clone());
    s.outbox.push(TransferCommand {
        effect,
        claimed: false,
    });
    s.phase = TransferPhase::Ready;
    Ok(())
}
fn validate(s: &TransferState) -> CoreResult<()> {
    opaque_id(&s.spec.run_id)?;
    opaque_id(&s.spec.owner_id)?;
    opaque_id(&s.spec.clock_domain)?;
    revision(s.revision)?;
    revision(s.spec.consent_epoch)?;
    if s.spec.started_at_ms >= s.spec.stop_at_ms
        || s.spec.stop_at_ms > MAX_REVISION
        || s.spec.stop_at_ms - s.spec.started_at_ms > 120_000
        || s.last_now_ms < s.spec.started_at_ms
        || s.last_now_ms > MAX_REVISION
        || s.last_server_sequence > MAX_REVISION
        || s.sync_dispatch_sequence.is_some_and(|sequence| {
            s.spec.purpose != TransferPurpose::Sync
                || !s.dispatched
                || sequence > s.last_server_sequence
        })
        || s.sync_commit_sequence.is_some_and(|sequence| {
            s.spec.purpose != TransferPurpose::Sync
                || s.receipt_id.is_none()
                || !s.dispatched
                || sequence == 0
                || sequence < s.sync_dispatch_sequence.unwrap_or(0)
                || sequence > s.last_server_sequence
        })
        || s.outbox.len() > 24
    {
        return Err(bad());
    }
    let encoded = serde_json::to_string(&s.preview.payload).map_err(|_| bad())?;
    if encoded != s.preview.payload_json
        || encoded.len() > 256 * 1024
        || sha256(encoded.as_bytes()) != s.preview.payload_sha256
        || encoded.len() != s.preview.payload_bytes
        || s.preview.payload.owner_id != s.spec.owner_id
        || s.preview.payload.purpose != s.spec.purpose
        || s.preview.payload.schema_version != 1
        || s.preview.payload.policy_version != "memoed-transfer@1"
        || s.preview.payload.sources.is_empty()
        || s.preview.payload.sources.len() > 8
        || s.preview.ready
            != s.preview
                .payload
                .originals
                .iter()
                .all(|o| o.prepared.is_some())
    {
        return Err(bad());
    }
    if let Some(reviewed) = &s.reviewed_sha256
        && reviewed != &s.preview.payload_sha256
    {
        return Err(bad());
    }
    if s.absent_copy_effect_ids.len()>8 || s.absent_copy_effect_ids.iter().enumerate().any(|(i,id)|s.absent_copy_effect_ids[..i].contains(id) || !s.outbox.iter().any(|c|c.claimed && matches!(&c.effect,TransferEffect::PrepareOriginalCopy{id:target,..} if target==id)))
        || s.prepared_copies.len() > s.preview.original_copies.len()
        || s.preview.original_copies.len() > 8
    {
        return Err(bad());
    }
    for (index, copy) in s.prepared_copies.iter().enumerate() {
        validate_copy(s, index, copy)?;
        if !s
            .preview
            .payload
            .originals
            .iter()
            .any(|o| o.source == copy.source && o.prepared == Some(copy.metadata()))
        {
            return Err(bad());
        }
    }
    let mut copied = 0;
    let mut dispatched = false;
    let mut cancelled = false;
    for (ordinal, c) in s.outbox.iter().enumerate() {
        match &c.effect {
   TransferEffect::PrepareOriginalCopy{..}=>{if dispatched||c.effect!=copy_effect(s,copied)?{return Err(bad());}copied+=1;},
   TransferEffect::DispatchTransfer{..}=>{if dispatched||c.effect!=dispatch(s)||!s.preview.ready||s.reviewed_sha256.is_none()||s.dispatched!=c.claimed{return Err(bad());}dispatched=true;},
   TransferEffect::CancelOperation{..}=>{if (!dispatched&&copied==0)||cancelled||c.effect!=cancel_effect(s){return Err(bad());}cancelled=true;},
   TransferEffect::CleanupPreparedCopies{id,handles,copies,require_no_active_readers}=>{
    let owned=cleanup_handles(s);let unique:std::collections::BTreeSet<_>=handles.iter().collect();
    if *id!=format!("{}:cleanup:{ordinal}",s.spec.run_id)||handles.is_empty()||unique.len()!=handles.len()||!*require_no_active_readers||handles.iter().any(|h|!owned.contains(h))||copies.iter().map(|c|c.handle.clone()).collect::<Vec<_>>()!=*handles||copies.iter().any(|c|!s.prepared_copies.contains(c)){return Err(bad());}
   },
   TransferEffect::InspectPreparedCopies{id,handles,copies}=>{
    let unique:std::collections::BTreeSet<_>=handles.iter().collect();
    if *id!=format!("{}:inspect:{ordinal}",s.spec.run_id)||handles.is_empty()||unique.len()!=handles.len()||copies.iter().map(|c|c.handle.clone()).collect::<Vec<_>>()!=*handles||copies.iter().any(|c|!s.prepared_copies.contains(c)){return Err(bad());}
   },
   TransferEffect::QueryOriginalCopy{id,target_effect_id,idempotency_key}=>{
    if !id.starts_with(&format!("{}:copy-query:",s.spec.run_id))||!s.outbox.iter().any(|old|old.claimed&&matches!(&old.effect,TransferEffect::PrepareOriginalCopy{id:target,idempotency_key:key,..} if target==target_effect_id&&key==idempotency_key)){return Err(bad());}
   },
  }
    }
    if s.dispatched != dispatch_command(s).is_some_and(|c| c.claimed) {
        return Err(bad());
    }
    if declined(s)
        && (s.spec.purpose != TransferPurpose::Share || s.receipt_id.is_some() || cancelled)
    {
        return Err(bad());
    }
    if let Some(p) = &s.pending
        && (!s.outbox.iter().any(|c| c.effect == *p)
            || terminal(s.phase)
                && !matches!(
                    p,
                    TransferEffect::CleanupPreparedCopies { .. }
                        | TransferEffect::InspectPreparedCopies { .. }
                        | TransferEffect::QueryOriginalCopy { .. }
                ))
    {
        return Err(bad());
    }
    Ok(())
}
fn check(s: &TransferState, expected: u64, now: u64, clock: &str) -> CoreResult<()> {
    validate(s)?;
    if expected != s.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if now > MAX_REVISION || (clock == s.spec.clock_domain && now < s.last_now_ms) {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
fn authority_matches(s: &TransferState, a: &TransferAuthority, now: u64) -> bool {
    a.owner_id == s.spec.owner_id
        && a.scope_digest == s.preview.payload_sha256
        && a.consent_epoch == s.spec.consent_epoch
        && a.source_versions == s.preview.payload.sources
        && !a.revoked
        && a.observed_at_ms <= now
        && now - a.observed_at_ms <= 5000
        && a.server_sequence >= s.last_server_sequence
        && a.server_sequence <= MAX_REVISION
}
fn gate(s: &mut TransferState, now: u64, clock: &str, a: &TransferAuthority) {
    let purpose_allowed = match s.spec.purpose {
        TransferPurpose::Sync => a.sync,
        TransferPurpose::Share => a.share,
    };
    if !authority_matches(s, a, now) || (!purpose_allowed && (s.dispatched || terminal(s.phase))) {
        s.publication_veto = true;
    }
    if s.phase == TransferPhase::Cancelling {
        return;
    }
    if terminal(s.phase) {
        return;
    }
    if clock != s.spec.clock_domain || now >= s.spec.stop_at_ms {
        s.publication_veto = true;
        s.phase = if s.dispatched {
            TransferPhase::Unknown
        } else {
            TransferPhase::Expired
        };
        s.reason = Some("deadline_or_clock_changed".into());
        s.pending = None;
    } else if !authority_matches(s, a, now) {
        s.phase = if s.dispatched {
            TransferPhase::Unknown
        } else {
            TransferPhase::Invalidated
        };
        s.reason = Some("transfer_authority_changed".into());
        s.pending = None;
    } else {
        s.last_server_sequence = a.server_sequence;
        let permitted = match s.spec.purpose {
            TransferPurpose::Sync => a.sync,
            TransferPurpose::Share => a.share,
        };
        if !permitted && s.phase != TransferPhase::AwaitingOriginalCopy {
            s.phase = if s.dispatched {
                TransferPhase::Unknown
            } else {
                TransferPhase::AwaitingConsent
            };
            s.reason = Some("purpose_consent_required".into());
            if s.dispatched {
                s.pending = None;
            }
        } else if s.phase == TransferPhase::AwaitingConsent {
            s.phase = if s.reviewed_sha256.is_none() {
                TransferPhase::AwaitingReview
            } else if !s.preview.ready {
                TransferPhase::AwaitingOriginalCopy
            } else {
                TransferPhase::Ready
            };
            s.reason = None;
        }
    }
}
pub fn begin_transfer(spec: TransferRunSpec) -> CoreResult<TransferResult> {
    opaque_id(&spec.run_id)?;
    opaque_id(&spec.clock_domain)?;
    revision(spec.consent_epoch)?;
    if spec.started_at_ms >= spec.stop_at_ms
        || spec.stop_at_ms > MAX_REVISION
        || spec.stop_at_ms - spec.started_at_ms > 120_000
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let preview = transfer_preview(spec.intent, spec.sources)?;
    if spec
        .reviewed_sha256
        .as_ref()
        .is_some_and(|h| h != &preview.payload_sha256)
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let identity = TransferRunIdentity {
        run_id: spec.run_id,
        owner_id: preview.payload.owner_id.clone(),
        clock_domain: spec.clock_domain,
        started_at_ms: spec.started_at_ms,
        stop_at_ms: spec.stop_at_ms,
        consent_epoch: spec.consent_epoch,
        purpose: preview.payload.purpose,
    };
    let mut s = TransferState {
        spec: identity,
        revision: 1,
        last_now_ms: spec.started_at_ms,
        phase: if preview.ready {
            TransferPhase::AwaitingReview
        } else {
            TransferPhase::AwaitingOriginalCopy
        },
        reason: preview.reason.clone(),
        preview,
        reviewed_sha256: spec.reviewed_sha256,
        pending: None,
        outbox: vec![],
        dispatched: false,
        receipt_id: None,
        last_server_sequence: 0,
        sync_dispatch_sequence: None,
        sync_commit_sequence: None,
        publication_veto: false,
        prepared_copies: vec![],
        absent_copy_effect_ids: vec![],
        cleanup_complete: false,
        cleanup_failed: false,
    };
    if s.preview.ready && s.reviewed_sha256.is_some() {
        enqueue(&mut s)?;
    } else if s.preview.reason.as_deref() == Some("original_copy_required") {
        s.reviewed_sha256 = None;
        enqueue_copy(&mut s)?;
    }
    Ok(result(s, None))
}
fn cancel_effect(s: &TransferState) -> TransferEffect {
    TransferEffect::CancelOperation {
        id: format!("{}:cancel", s.spec.run_id),
        target_effect_id: if s.dispatched {
            format!("{}:dispatch", s.spec.run_id)
        } else {
            s.outbox
                .iter()
                .rev()
                .find(|c| {
                    c.claimed && matches!(c.effect, TransferEffect::PrepareOriginalCopy { .. })
                })
                .map(|c| c.effect.id().to_owned())
                .unwrap_or_default()
        },
    }
}
// Cancellation may be queued behind an owned cleanup command. Activate it
// only after that command settles; a known historical receipt needs no cancel.
fn resume_queued_cancel(s: &mut TransferState) {
    if s.pending.is_none()
        && s.receipt_id.is_none()
        && !declined(s)
        && let Some(command) = s
            .outbox
            .iter()
            .find(|c| !c.claimed && matches!(c.effect, TransferEffect::CancelOperation { .. }))
    {
        s.pending = Some(command.effect.clone());
        s.phase = TransferPhase::Cancelling;
        s.reason = Some("cancellation_requested".into());
    }
}
pub fn withhold_transfer_view(s: &TransferState) -> CoreResult<TransferView> {
    validate(s)?;
    let mut v = view(s);
    v.current = false;
    v.reviewed = false;
    v.reason = Some("refreshing_authority".into());
    Ok(v)
}
pub fn prepare_transfer_effect(
    mut s: TransferState,
    expected: u64,
    now: u64,
    clock: &str,
    a: TransferAuthority,
) -> CoreResult<TransferResult> {
    check(&s, expected, now, clock)?;
    gate(&mut s, now, clock, &a);
    let effect = if matches!(
        s.pending,
        Some(
            TransferEffect::CleanupPreparedCopies { .. }
                | TransferEffect::InspectPreparedCopies { .. }
                | TransferEffect::QueryOriginalCopy { .. }
        )
    ) {
        let pending = s.pending.as_ref().ok_or_else(bad)?;
        let command = s
            .outbox
            .iter_mut()
            .find(|c| c.effect == *pending)
            .ok_or_else(bad)?;
        if command.claimed {
            None
        } else {
            command.claimed = true;
            Some(command.effect.clone())
        }
    } else if s.phase == TransferPhase::Ready && s.pending.is_some() && !s.dispatched {
        let command = s
            .outbox
            .iter_mut()
            .find(|c| matches!(c.effect, TransferEffect::DispatchTransfer { .. }))
            .ok_or_else(bad)?;
        if command.claimed {
            return Err(bad());
        }
        command.claimed = true;
        s.dispatched = true;
        if s.spec.purpose == TransferPurpose::Sync {
            s.sync_dispatch_sequence = Some(s.last_server_sequence);
        }
        s.phase = TransferPhase::Sending;
        Some(command.effect.clone())
    } else if s.phase == TransferPhase::Cancelling {
        let c = s
            .outbox
            .iter_mut()
            .find(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }))
            .ok_or_else(bad)?;
        if c.claimed {
            None
        } else {
            c.claimed = true;
            Some(c.effect.clone())
        }
    } else if s.phase == TransferPhase::AwaitingOriginalCopy && s.pending.is_some() {
        let pending = s.pending.as_ref().ok_or_else(bad)?;
        let c = s
            .outbox
            .iter_mut()
            .find(|c| c.effect == *pending)
            .ok_or_else(bad)?;
        if c.claimed {
            None
        } else {
            c.claimed = true;
            Some(c.effect.clone())
        }
    } else {
        None
    };
    s.revision = inc(s.revision)?;
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, effect))
}
pub fn advance_transfer(
    mut s: TransferState,
    expected: u64,
    now: u64,
    clock: &str,
    a: TransferAuthority,
    event: TransferEvent,
) -> CoreResult<TransferResult> {
    check(&s, expected, now, clock)?;
    let previous_server_sequence = s.last_server_sequence;
    gate(&mut s, now, clock, &a);
    match event {
        TransferEvent::Tick {} => {}
        TransferEvent::OriginalCopyPrepared { effect_id, copy }
            if s.prepared_copies
                .iter()
                .any(|known| known.source == copy.source) =>
        {
            let index = s
                .prepared_copies
                .iter()
                .position(|known| known.source == copy.source)
                .ok_or_else(bad)?;
            if s.prepared_copies[index] != copy
                || copy_effect(&s, index)?.id() != effect_id
                || !s
                    .outbox
                    .iter()
                    .any(|c| c.claimed && c.effect.id() == effect_id)
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            // A receipt query can report the same copy after its original ACK.
            // That historical observation must not replace the next operation.
        }
        TransferEvent::OriginalCopyPrepared { effect_id, copy } => {
            let index = s.prepared_copies.len();
            if !s.outbox.iter().any(|c| {
                matches!(c.effect, TransferEffect::PrepareOriginalCopy { .. })
                    && c.effect.id() == effect_id
                    && c.claimed
            }) || copy_effect(&s, index)?.id() != effect_id
            {
                return Err(bad());
            }
            validate_copy(&s, index, &copy)?;
            let original = s
                .preview
                .payload
                .originals
                .iter_mut()
                .find(|o| o.source == copy.source && o.original_sha256 == copy.original_sha256)
                .ok_or_else(bad)?;
            original.prepared = Some(copy.metadata());
            s.prepared_copies.push(copy);
            s.absent_copy_effect_ids.retain(|id| id != &effect_id);
            s.cleanup_complete = false;
            let cleanup_pending = s.pending.clone().filter(|p| {
                matches!(
                    p,
                    TransferEffect::CleanupPreparedCopies { .. }
                        | TransferEffect::InspectPreparedCopies { .. }
                )
            });
            s.pending = cleanup_pending;
            refresh_preview(&mut s)?;
            if s.phase == TransferPhase::AwaitingOriginalCopy && !s.publication_veto {
                if s.preview.ready {
                    s.phase = TransferPhase::AwaitingReview;
                    s.reason = None;
                } else {
                    enqueue_copy(&mut s)?;
                }
            } else if !s.dispatched {
                enqueue_cleanup(&mut s)?;
            }
        }
        TransferEvent::OriginalCopyAbsent { effect_id } => {
            let target = s
                .outbox
                .iter()
                .find_map(|c| match &c.effect {
                    TransferEffect::QueryOriginalCopy {
                        id,
                        target_effect_id,
                        ..
                    } if id == &effect_id && c.claimed => Some(target_effect_id.clone()),
                    _ => None,
                })
                .ok_or_else(bad)?;
            if s.pending.as_ref().map(TransferEffect::id) == Some(effect_id.as_str()) {
                if unresolved_copy(&s).map(TransferEffect::id) != Some(target.as_str()) {
                    return Err(bad());
                }
                s.absent_copy_effect_ids.push(target);
                s.pending = None;
                if s.phase == TransferPhase::Cancelled {
                    s.reason = Some("cancelled_copy_not_found".into());
                } else {
                    s.phase = TransferPhase::Unknown;
                    s.reason = Some("copy_absent_requires_new_explicit_transfer".into());
                }
            }
        }
        TransferEvent::Reviewed { payload_sha256 } => {
            if terminal(s.phase)
                || s.publication_veto
                || s.dispatched
                || !s.preview.ready
                || payload_sha256 != s.preview.payload_sha256
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            s.reviewed_sha256 = Some(payload_sha256);
            if dispatch_command(&s).is_none() {
                enqueue(&mut s)?;
            }
            gate(&mut s, now, clock, &a);
        }
        // A declined share is closed and owns no remote operation to cancel.
        TransferEvent::Cancel {} if declined(&s) => {}
        TransferEvent::Cancel {} => {
            let cancellation_requested = s
                .outbox
                .iter()
                .any(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }));
            let cleaning = s.pending.as_ref().is_some_and(|p| {
                matches!(
                    p,
                    TransferEffect::CleanupPreparedCopies { .. }
                        | TransferEffect::InspectPreparedCopies { .. }
                )
            });
            if cleaning && !matches!(s.phase, TransferPhase::HandedOff | TransferPhase::Synced) {
                // Keep the in-flight cleanup/inspection identity while recording
                // the first cancellation, including its publication veto.
                s.publication_veto = true;
                if s.dispatched && s.receipt_id.is_none() && !cancellation_requested {
                    if s.outbox.len() < 24 {
                        s.outbox.push(TransferCommand {
                            effect: cancel_effect(&s),
                            claimed: false,
                        });
                    } else {
                        s.reason = Some("local_command_limit_cancel_not_dispatched".into());
                    }
                }
            }
            if !matches!(
                s.phase,
                TransferPhase::HandedOff
                    | TransferPhase::Synced
                    | TransferPhase::Cancelled
                    | TransferPhase::Cancelling
            ) && !(terminal(s.phase) && cancellation_requested)
                && !cleaning
            {
                s.publication_veto = true;
                let active_copy = s.pending.as_ref().is_some_and(|p| {
                    matches!(p, TransferEffect::PrepareOriginalCopy { .. })
                        && s.outbox.iter().any(|c| c.effect == *p && c.claimed)
                });
                if s.dispatched || active_copy {
                    s.phase = TransferPhase::Cancelling;
                    s.reason = Some("cancellation_requested".into());
                    if !s
                        .outbox
                        .iter()
                        .any(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }))
                    {
                        if s.outbox.len() >= 24 {
                            s.phase = TransferPhase::Unknown;
                            s.reason = Some("local_command_limit_cancel_not_dispatched".into());
                            s.pending = None;
                        } else {
                            let effect = cancel_effect(&s);
                            s.pending = Some(effect.clone());
                            s.outbox.push(TransferCommand {
                                effect,
                                claimed: false,
                            });
                        }
                    }
                } else {
                    s.phase = TransferPhase::Cancelled;
                    s.reason = Some("cancelled".into());
                    s.pending = None;
                    enqueue_cleanup(&mut s)?;
                }
            }
        }
        TransferEvent::EffectFailed {
            effect_id,
            error: _,
        } => {
            let effect = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(bad)?
                .effect
                .clone();
            if matches!(
                effect,
                TransferEffect::CleanupPreparedCopies { .. }
                    | TransferEffect::InspectPreparedCopies { .. }
            ) {
                if s.pending.as_ref().map(TransferEffect::id) != Some(effect_id.as_str()) {
                    return Err(bad());
                }
                s.cleanup_failed = true;
                s.reason = Some("owned_copy_cleanup_failed".into());
                s.pending = None;
            } else if s.receipt_id.is_none()
                && s.pending.as_ref().map(TransferEffect::id) == Some(effect_id.as_str())
            {
                // An old copy failure cannot displace a newer dispatch/query.
                // A known delivery/handoff receipt also dominates cancel errors.
                s.phase = TransferPhase::Unknown;
                s.reason = Some("transfer_outcome_unknown".into());
                s.pending = None;
                if matches!(effect, TransferEffect::PrepareOriginalCopy { .. })
                    && !s.publication_veto
                {
                    enqueue_copy_query(&mut s, &effect)?;
                }
            } else if s.receipt_id.is_none()
                && !matches!(effect, TransferEffect::PrepareOriginalCopy { .. })
            {
                return Err(bad());
            }
        }
        TransferEvent::HandoffAccepted {
            effect_id,
            payload_sha256,
            receipt_id,
        } => {
            opaque_id(&receipt_id)?;
            // One dispatch has one OS handoff fact: an exact replay is
            // idempotent, a different receipt or a declared decline is not.
            if s.spec.purpose != TransferPurpose::Share
                || !s.dispatched
                || dispatch_command(&s).map(|c| c.effect.id()) != Some(effect_id.as_str())
                || payload_sha256 != s.preview.payload_sha256
                || s.receipt_id
                    .as_ref()
                    .is_some_and(|previous| previous != &receipt_id)
                || declined(&s)
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            // An exact replay records nothing new and keeps the current reason.
            if s.receipt_id.is_none() {
                s.receipt_id = Some(receipt_id);
                if !s.pending.as_ref().is_some_and(|p| {
                    matches!(
                        p,
                        TransferEffect::CleanupPreparedCopies { .. }
                            | TransferEffect::InspectPreparedCopies { .. }
                    )
                }) {
                    s.pending = None;
                }
                s.phase = TransferPhase::HandedOff;
                s.reason = Some("os_handoff_delivery_unconfirmed".into());
            }
        }
        // An exact replay of the recorded decline is idempotent.
        TransferEvent::HandoffDeclined { effect_id }
            if declined(&s)
                && dispatch_command(&s).map(|c| c.effect.id()) == Some(effect_id.as_str()) => {}
        TransferEvent::HandoffDeclined { effect_id } => {
            // Only a host-observed dismissal before any target was chosen.
            // A compose UI already opened is a handoff, not a decline.
            if s.spec.purpose != TransferPurpose::Share
                || !s.dispatched
                || s.receipt_id.is_some()
                || !matches!(s.phase, TransferPhase::Sending | TransferPhase::Unknown)
                || dispatch_command(&s).map(|c| c.effect.id()) != Some(effect_id.as_str())
                || s.outbox
                    .iter()
                    .any(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }))
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            if !s.pending.as_ref().is_some_and(|p| {
                matches!(
                    p,
                    TransferEffect::CleanupPreparedCopies { .. }
                        | TransferEffect::InspectPreparedCopies { .. }
                )
            }) {
                s.pending = None;
            }
            s.phase = TransferPhase::Cancelled;
            s.reason = Some("handoff_declined_before_target".into());
            enqueue_cleanup(&mut s)?;
        }
        TransferEvent::SyncCommitted {
            effect_id,
            payload_sha256,
            receipt_id,
            server_sequence,
        } => {
            opaque_id(&receipt_id)?;
            if s.spec.purpose != TransferPurpose::Sync
                || !s.dispatched
                || dispatch_command(&s).map(|c| c.effect.id()) != Some(effect_id.as_str())
                || payload_sha256 != s.preview.payload_sha256
                || server_sequence == 0
                || server_sequence < s.sync_dispatch_sequence.unwrap_or(previous_server_sequence)
                || server_sequence > MAX_REVISION
                || s.receipt_id.as_ref().is_some_and(|previous| {
                    previous != &receipt_id
                        || s.sync_commit_sequence.unwrap_or(previous_server_sequence)
                            != server_sequence
                })
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            // An exact replay records nothing new and keeps the current reason;
            // a legacy journal without its commit sequence regains it.
            if s.receipt_id.is_none() {
                s.receipt_id = Some(receipt_id);
                if !s.pending.as_ref().is_some_and(|p| {
                    matches!(
                        p,
                        TransferEffect::CleanupPreparedCopies { .. }
                            | TransferEffect::InspectPreparedCopies { .. }
                    )
                }) {
                    s.pending = None;
                }
                s.phase = TransferPhase::Synced;
                s.reason = None;
            }
            s.sync_commit_sequence.get_or_insert(server_sequence);
            s.last_server_sequence = s.last_server_sequence.max(server_sequence);
        }
        TransferEvent::CleanupRequested {} => {
            if !terminal(s.phase) {
                return Err(bad());
            }
            if let Some(target) = unresolved_copy(&s).cloned() {
                if !s.pending.as_ref().is_some_and(|p| {
                    matches!(
                        p,
                        TransferEffect::QueryOriginalCopy { .. }
                            | TransferEffect::CleanupPreparedCopies { .. }
                            | TransferEffect::InspectPreparedCopies { .. }
                    )
                }) {
                    enqueue_copy_query(&mut s, &target)?;
                }
            } else {
                enqueue_cleanup(&mut s)?;
            }
        }
        TransferEvent::CopiesCleaned {
            effect_id,
            removed_handles,
        } => {
            if s.pending.as_ref().map(TransferEffect::id) != Some(effect_id.as_str()) {
                return Err(bad());
            }
            let effect = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(bad)?;
            let TransferEffect::CleanupPreparedCopies { handles, .. } = &effect.effect else {
                return Err(bad());
            };
            if *handles != removed_handles {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            s.cleanup_complete = *handles == cleanup_handles(&s);
            s.cleanup_failed = false;
            s.pending = None;
        }
        TransferEvent::CopyCleanupDeferred {
            effect_id,
            active_handles,
        } => {
            if s.pending.as_ref().map(TransferEffect::id) != Some(effect_id.as_str()) {
                return Err(bad());
            }
            let effect = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(bad)?;
            let TransferEffect::CleanupPreparedCopies { handles, .. } = &effect.effect else {
                return Err(bad());
            };
            if active_handles.is_empty() || active_handles.iter().any(|h| !handles.contains(h)) {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            s.cleanup_complete = false;
            s.pending = None;
            s.reason = Some("owned_copy_has_active_readers".into());
        }
        TransferEvent::CopyCleanupObserved {
            effect_id,
            remaining_handles,
        } => {
            if s.pending.as_ref().map(TransferEffect::id) != Some(effect_id.as_str()) {
                return Err(bad());
            }
            let effect = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(bad)?;
            let TransferEffect::InspectPreparedCopies { handles, .. } = &effect.effect else {
                return Err(bad());
            };
            let unique: std::collections::BTreeSet<_> = remaining_handles.iter().collect();
            if unique.len() != remaining_handles.len()
                || remaining_handles.iter().any(|h| !handles.contains(h))
            {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            s.cleanup_complete = remaining_handles.is_empty() && *handles == cleanup_handles(&s);
            s.cleanup_failed = false;
            s.pending = None;
            s.reason = if s.cleanup_complete {
                None
            } else {
                Some("owned_copies_remain_explicit_cleanup_required".into())
            };
        }
        TransferEvent::CancellationFinished { effect_id } => {
            if !s.outbox.iter().any(|c| {
                matches!(c.effect, TransferEffect::CancelOperation { .. })
                    && c.effect.id() == effect_id
                    && c.claimed
            }) {
                return Err(bad());
            }
            if s.pending.as_ref().map(TransferEffect::id) == Some(effect_id.as_str()) {
                s.pending = None;
            }
            if !matches!(s.phase, TransferPhase::HandedOff | TransferPhase::Synced) {
                if s.dispatched {
                    s.phase = TransferPhase::Unknown;
                    s.reason = Some("cancel_attempt_finished_remote_outcome_unknown".into());
                } else {
                    s.phase = TransferPhase::Cancelled;
                    let target = unresolved_copy(&s).cloned();
                    if let Some(target) = target {
                        enqueue_copy_query(&mut s, &target)?;
                    } else {
                        enqueue_cleanup(&mut s)?;
                    }
                }
            }
        }
    }
    resume_queued_cancel(&mut s);
    s.revision = inc(s.revision)?;
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, None))
}
pub fn restore_transfer(
    mut s: TransferState,
    expected: u64,
    now: u64,
    clock: &str,
    a: TransferAuthority,
) -> CoreResult<TransferResult> {
    check(&s, expected, now, clock)?;
    gate(&mut s, now, clock, &a);
    if s.phase == TransferPhase::Cancelling
        && !s
            .outbox
            .iter()
            .any(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }) && !c.claimed)
    {
        s.phase = TransferPhase::Unknown;
        s.reason = Some("cancel_outcome_unknown_explicit_reconciliation_required".into());
        if matches!(s.pending, Some(TransferEffect::CancelOperation { .. })) {
            s.pending = None;
        }
    }
    if s.pending.as_ref().is_some_and(|p| {
        matches!(
            p,
            TransferEffect::CleanupPreparedCopies { .. }
                | TransferEffect::InspectPreparedCopies { .. }
        ) && s.outbox.iter().any(|c| c.effect == *p && c.claimed)
    }) {
        enqueue_cleanup_inspection(&mut s)?;
    }
    if !s.dispatched {
        let pending_claimed = s
            .pending
            .as_ref()
            .is_some_and(|p| s.outbox.iter().any(|c| c.effect == *p && c.claimed));
        if pending_claimed || s.phase == TransferPhase::Unknown {
            let target = unresolved_copy(&s).cloned();
            if let Some(target) = target {
                enqueue_copy_query(&mut s, &target)?;
            }
        }
    }
    if s.dispatched
        && !matches!(s.phase, TransferPhase::HandedOff | TransferPhase::Synced)
        && !declined(&s)
        && !matches!(
            s.pending,
            Some(
                TransferEffect::CleanupPreparedCopies { .. }
                    | TransferEffect::InspectPreparedCopies { .. }
            )
        )
        && !(s.phase == TransferPhase::Cancelling
            && s.outbox
                .iter()
                .any(|c| matches!(c.effect, TransferEffect::CancelOperation { .. }) && !c.claimed))
    {
        s.phase = TransferPhase::Unknown;
        s.reason = Some("restored_dispatched_transfer_requires_reconciliation".into());
        s.pending = None;
    }
    resume_queued_cancel(&mut s);
    s.revision = inc(s.revision)?;
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, None))
}
