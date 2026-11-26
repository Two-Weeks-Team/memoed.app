//! Local Source writes. File publication, canonical TX and cache/index TX are
//! separate effects. Only Source + invalidation outbox share the canonical TX.
use super::*;
use crate::{
    CoreResult, ErrorCode, MAX_REVISION,
    content::{ContentMethod, SourceContent, sha256},
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceVersion {
    pub row_revision: u64,
    pub content_revision: u64,
    pub source_epoch: u64,
}
impl From<&SourceDescriptor> for SourceVersion {
    fn from(s: &SourceDescriptor) -> Self {
        Self {
            row_revision: s.row_revision,
            content_revision: s.content_revision,
            source_epoch: s.source_epoch,
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SourceMutation {
    Ingest {
        source: Box<SourceDescriptor>,
    },
    /// Publish the first ASR/OCR extraction after the original was saved.
    /// Original bytes and the reserved content revision remain unchanged.
    AttachDerivedContent {
        source: Box<SourceDescriptor>,
        content: SourceContent,
        recorded_at_ms: i64,
    },
    CorrectText {
        source: Box<SourceDescriptor>,
        body: String,
        recorded_at_ms: i64,
    },
    SetHidden {
        source: Box<SourceDescriptor>,
        hidden: bool,
        recorded_at_ms: i64,
    },
    Delete {
        source: Box<SourceDescriptor>,
        recorded_at_ms: i64,
    },
    Revoke {
        source: Box<SourceDescriptor>,
        recorded_at_ms: i64,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRunSpec {
    pub run_id: String,
    pub clock_domain: String,
    pub started_at_ms: u64,
    pub stop_at_ms: u64,
    pub mutation: SourceMutation,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRunIdentity {
    pub run_id: String,
    pub owner_id: String,
    pub clock_domain: String,
    pub started_at_ms: u64,
    pub stop_at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAuthority {
    pub owner_id: String,
    pub source_id: String,
    pub row_revision: u64,
    pub content_revision: u64,
    pub source_epoch: u64,
    pub deleted: bool,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PurgeScope {
    Original,
    DerivedText,
    Evidence,
    Index,
    Artifacts,
    Corrections,
    Temporary,
    Journal,
    Notifications,
}
fn purge_scopes(removed: bool) -> Vec<PurgeScope> {
    if removed {
        vec![
            PurgeScope::Original,
            PurgeScope::DerivedText,
            PurgeScope::Evidence,
            PurgeScope::Index,
            PurgeScope::Artifacts,
            PurgeScope::Corrections,
            PurgeScope::Temporary,
            PurgeScope::Journal,
            PurgeScope::Notifications,
        ]
    } else {
        vec![]
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexOutbox {
    pub source_id: String,
    pub version: SourceVersion,
    pub projection: SourceProjection,
    pub invalidate_through_row_revision: Option<u64>,
    pub remove_original: bool,
    pub purge_scopes: Vec<PurgeScope>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SourceEffect {
    StageOriginal {
        id: String,
        idempotency_key: String,
        original: OriginalDescriptor,
    },
    CommitSource {
        id: String,
        idempotency_key: String,
        base_version: Option<SourceVersion>,
        source: Box<SourceDescriptor>,
        source_json: String,
        source_sha256: String,
        outbox: IndexOutbox,
        outbox_json: String,
        outbox_sha256: String,
    },
    ApplyIndex {
        id: String,
        idempotency_key: String,
        source_id: String,
        version: SourceVersion,
        projection: SourceProjection,
        projection_json: String,
        projection_sha256: String,
        invalidate_through_row_revision: Option<u64>,
        remove_original: bool,
        purge_scopes: Vec<PurgeScope>,
    },
    QueryReceipt {
        id: String,
        idempotency_key: String,
        target_id: String,
        target_key: String,
    },
}
impl SourceEffect {
    pub fn id(&self) -> &str {
        match self {
            Self::StageOriginal { id, .. }
            | Self::CommitSource { id, .. }
            | Self::ApplyIndex { id, .. }
            | Self::QueryReceipt { id, .. } => id,
        }
    }
    fn key(&self) -> &str {
        match self {
            Self::StageOriginal {
                idempotency_key, ..
            }
            | Self::CommitSource {
                idempotency_key, ..
            }
            | Self::ApplyIndex {
                idempotency_key, ..
            }
            | Self::QueryReceipt {
                idempotency_key, ..
            } => idempotency_key,
        }
    }
    fn renew_id(&mut self, id: String) {
        match self {
            Self::StageOriginal { id: old, .. }
            | Self::CommitSource { id: old, .. }
            | Self::ApplyIndex { id: old, .. }
            | Self::QueryReceipt { id: old, .. } => *old = id,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SourceReceipt {
    OriginalStaged {
        sha256: String,
        bytes: u64,
        handle: Option<String>,
        receipt_id: String,
    },
    SourceCommitted {
        source_sha256: String,
        outbox_sha256: String,
        version: SourceVersion,
        receipt_id: String,
    },
    IndexApplied {
        projection_sha256: String,
        version: SourceVersion,
        receipt_id: String,
        #[serde(default)]
        purged_scopes: Vec<PurgeScope>,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SourceEvent {
    Tick {},
    Cancel {},
    Retry {},
    Receipt {
        effect_id: String,
        receipt: SourceReceipt,
    },
    ReceiptFound {
        effect_id: String,
        receipt: SourceReceipt,
    },
    ReceiptAbsent {
        effect_id: String,
    },
    EffectFailed {
        effect_id: String,
        error: crate::runtime::HostFailure,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourcePhase {
    Running,
    Paused,
    Complete,
    Cancelled,
    Expired,
    Invalidated,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceCommand {
    pub effect: SourceEffect,
    pub claimed: bool,
    pub acknowledged: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceState {
    pub spec: SourceRunIdentity,
    pub revision: u64,
    pub last_now_ms: u64,
    pub source: SourceDescriptor,
    pub version: SourceVersion,
    pub base_version: Option<SourceVersion>,
    pub phase: SourcePhase,
    pub reason: Option<String>,
    pub committed: bool,
    pub indexed: bool,
    pub original_staged: bool,
    pub pending: Option<SourceEffect>,
    pub uncertain: Option<SourceEffect>,
    pub retry: Option<SourceEffect>,
    pub outbox: Vec<SourceCommand>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    pub phase: SourcePhase,
    pub saved: bool,
    pub indexed: bool,
    pub purged: bool,
    pub can_retry: bool,
    pub recovery_required: bool,
    pub reason: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceResult {
    pub state: SourceState,
    pub view: SourceView,
    pub effect: Option<SourceEffect>,
    pub effects: Vec<SourceEffect>,
}
fn invalid() -> crate::CoreError {
    ErrorCode::InvalidState.into()
}
fn inc(n: u64) -> CoreResult<u64> {
    if n >= MAX_REVISION {
        Err(ErrorCode::RevisionExhausted.into())
    } else {
        Ok(n + 1)
    }
}
fn json<T: Serialize>(v: &T) -> CoreResult<String> {
    serde_json::to_string(v).map_err(|_| invalid())
}
fn removed(s: &SourceDescriptor) -> bool {
    matches!(
        s.status,
        SourceStatus::Deleted | SourceStatus::AccessRevoked
    )
}
fn view(s: &SourceState) -> SourceView {
    SourceView {
        phase: s.phase,
        saved: s.committed,
        indexed: s.indexed && s.phase == SourcePhase::Complete,
        purged: s.indexed && removed(&s.source),
        can_retry: s.pending.is_none()
            && s.outbox.len() < 24
            && ((s.phase == SourcePhase::Paused && s.retry.is_some() && s.uncertain.is_none())
                || (tombstone_cleanup(s) && (s.retry.is_some() || s.uncertain.is_some()))),
        recovery_required: s.uncertain.is_some()
            || (s.committed && !s.indexed)
            || tombstone_cleanup(s),
        reason: s.reason.clone(),
    }
}
fn result(s: SourceState, effect: Option<SourceEffect>) -> SourceResult {
    SourceResult {
        view: view(&s),
        effects: effect.iter().cloned().collect(),
        effect,
        state: s,
    }
}
fn next_id(s: &SourceState) -> String {
    format!("{}:{}", s.spec.run_id, s.outbox.len() + 1)
}
fn key(s: &SourceState, stage: &str) -> String {
    sha256(
        serde_json::json!([
            s.spec.owner_id,
            s.spec.run_id,
            s.source.id,
            s.source.row_revision,
            stage
        ])
        .to_string()
        .as_bytes(),
    )
}
fn enqueue(s: &mut SourceState, effect: SourceEffect) -> CoreResult<()> {
    if s.outbox.len() >= 24 {
        if matches!(s.phase, SourcePhase::Running | SourcePhase::Paused) {
            s.phase = SourcePhase::Paused;
            s.reason = Some("local_attempt_limit".into());
        }
        s.pending = None;
        return Ok(());
    }
    s.outbox.push(SourceCommand {
        effect: effect.clone(),
        claimed: false,
        acknowledged: false,
    });
    s.pending = Some(effect);
    Ok(())
}
fn index_outbox(s: &SourceState) -> CoreResult<IndexOutbox> {
    Ok(IndexOutbox {
        source_id: s.source.id.clone(),
        version: s.version.clone(),
        projection: source_projection(&s.source)?,
        invalidate_through_row_revision: s.base_version.as_ref().map(|v| v.row_revision),
        remove_original: removed(&s.source),
        purge_scopes: purge_scopes(removed(&s.source)),
    })
}
fn commit_effect(s: &SourceState) -> CoreResult<SourceEffect> {
    let source_json = json(&s.source)?;
    let outbox = index_outbox(s)?;
    let outbox_json = json(&outbox)?;
    Ok(SourceEffect::CommitSource {
        id: next_id(s),
        idempotency_key: key(s, "commit"),
        base_version: s.base_version.clone(),
        source: Box::new(s.source.clone()),
        source_sha256: sha256(source_json.as_bytes()),
        source_json,
        outbox_sha256: sha256(outbox_json.as_bytes()),
        outbox_json,
        outbox,
    })
}
fn index_effect(s: &SourceState) -> CoreResult<SourceEffect> {
    let o = index_outbox(s)?;
    let projection_json = json(&o.projection)?;
    let projection_sha256 = sha256(projection_json.as_bytes());
    Ok(SourceEffect::ApplyIndex {
        id: next_id(s),
        idempotency_key: key(s, "index"),
        source_id: o.source_id,
        version: o.version,
        projection: o.projection,
        projection_json,
        projection_sha256,
        invalidate_through_row_revision: o.invalidate_through_row_revision,
        remove_original: o.remove_original,
        purge_scopes: o.purge_scopes,
    })
}
// A dispatched tombstone TX may need only receipt inspection and deletion of
// its owned derived data after the user's business operation has ended.
fn tombstone_cleanup(s: &SourceState) -> bool {
    removed(&s.source)
        && !s.indexed
        && s.outbox
            .iter()
            .any(|c| c.claimed && matches!(c.effect, SourceEffect::CommitSource { .. }))
}
fn cleanup_effect(s: &SourceState, effect: &SourceEffect) -> bool {
    tombstone_cleanup(s)
        && match effect {
            SourceEffect::ApplyIndex {
                remove_original, ..
            } => *remove_original,
            SourceEffect::QueryReceipt { target_id, .. } => s.outbox.iter().any(|c| {
                c.effect.id() == target_id
                    && c.claimed
                    && matches!(
                        c.effect,
                        SourceEffect::CommitSource { .. } | SourceEffect::ApplyIndex { .. }
                    )
            }),
            _ => false,
        }
}
fn retain_tombstone_target(s: &mut SourceState) {
    if tombstone_cleanup(s) && s.uncertain.is_none() {
        s.uncertain = s.retry.take().or_else(|| {
            s.outbox
                .iter()
                .rev()
                .find(|c| {
                    c.claimed
                        && !c.acknowledged
                        && matches!(
                            c.effect,
                            SourceEffect::CommitSource { .. } | SourceEffect::ApplyIndex { .. }
                        )
                })
                .map(|c| c.effect.clone())
        });
    } else {
        s.retry = None;
    }
}
fn ensure_tombstone_cleanup(
    s: &mut SourceState,
    a: &SourceAuthority,
    now: u64,
    recover_existing: bool,
    explicit_retry: bool,
) -> CoreResult<()> {
    // Also read older terminal journals whose retry pointer was lost: the
    // immutable claimed outbox still identifies the exact receipt to inspect.
    if tombstone_cleanup(s) && s.pending.is_none() && s.uncertain.is_none() && s.retry.is_none() {
        retain_tombstone_target(s);
    }
    if !tombstone_cleanup(s) || !authority_matches(s, a, now) || s.pending.is_some() {
        return Ok(());
    }
    if s.outbox.len() >= 24 {
        s.reason = Some("local_attempt_limit_cleanup_required".into());
        return Ok(());
    }
    // A failed write/read or negative receipt is not permission to retry it.
    // Restore may inspect a newly interrupted write once. Known negative
    // receipts and failed/previously claimed queries require explicit Retry;
    // foreground refresh must not spend the cleanup command cap.
    if !recover_existing && (s.retry.is_some() || s.uncertain.is_some()) {
        return Ok(());
    }
    if s.uncertain.is_none()
        && let Some(retry) = &s.retry
    {
        if matches!(retry, SourceEffect::ApplyIndex { .. }) {
            if !explicit_retry {
                return Ok(());
            }
            s.retry = None;
        } else if recover_existing {
            s.uncertain = s.retry.take();
        } else {
            return Ok(());
        }
    }
    if !explicit_retry
        && let Some(target) = s.uncertain.as_ref()
        && s.outbox.iter().any(|c| {
            c.claimed
                && matches!(&c.effect,
            SourceEffect::QueryReceipt { target_id, .. } if target_id == target.id())
        })
    {
        if s.phase == SourcePhase::Running {
            s.phase = SourcePhase::Paused;
            s.reason = Some("receipt_query_explicit_retry_required".into());
        }
        return Ok(());
    }
    let effect = if let Some(target) = s.uncertain.as_ref() {
        SourceEffect::QueryReceipt {
            id: next_id(s),
            idempotency_key: key(s, "receipt"),
            target_id: target.id().into(),
            target_key: target.key().into(),
        }
    } else if s.committed {
        index_effect(s)?
    } else {
        return Ok(());
    };
    enqueue(s, effect)
}
fn validate_state(s: &SourceState) -> CoreResult<()> {
    validate_source(&s.source)?;
    opaque_id(&s.spec.run_id)?;
    opaque_id(&s.spec.clock_domain)?;
    revision(s.revision)?;
    if s.spec.owner_id != s.source.owner_id
        || s.version != SourceVersion::from(&s.source)
        || s.outbox.len() > 24
        || s.spec.started_at_ms >= s.spec.stop_at_ms
        || s.spec.stop_at_ms > MAX_REVISION
        || s.spec.stop_at_ms - s.spec.started_at_ms > 120_000
        || s.last_now_ms < s.spec.started_at_ms
        || s.indexed && !s.committed
        || s.phase == SourcePhase::Complete && !s.indexed
        || s.phase == SourcePhase::Running && s.pending.is_none()
    {
        return Err(invalid());
    }
    if let Some(base) = &s.base_version {
        for n in [base.row_revision, base.content_revision, base.source_epoch] {
            revision(n)?;
        }
        if s.version.row_revision != inc(base.row_revision)?
            || s.version.content_revision != base.content_revision
            || s.version.source_epoch
                != if removed(&s.source) {
                    inc(base.source_epoch)?
                } else {
                    base.source_epoch
                }
        {
            return Err(invalid());
        }
    } else if s.version.row_revision != 1 || s.version.content_revision != 1 || removed(&s.source) {
        return Err(invalid());
    }
    let mut ids = std::collections::BTreeSet::new();
    for (ordinal, command) in s.outbox.iter().enumerate() {
        if !ids.insert(command.effect.id())
            || command.acknowledged && !command.claimed
            || command.effect.id() != format!("{}:{}", s.spec.run_id, ordinal + 1)
        {
            return Err(invalid());
        }
        let expected = match &command.effect {
            SourceEffect::StageOriginal { .. } => SourceEffect::StageOriginal {
                id: command.effect.id().into(),
                idempotency_key: key(s, "original"),
                original: s.source.original.clone().ok_or_else(invalid)?,
            },
            SourceEffect::CommitSource { .. } => {
                let mut e = commit_effect(s)?;
                e.renew_id(command.effect.id().into());
                e
            }
            SourceEffect::ApplyIndex { .. } => {
                let mut e = index_effect(s)?;
                e.renew_id(command.effect.id().into());
                e
            }
            SourceEffect::QueryReceipt {
                target_id,
                target_key,
                ..
            } => {
                if !s.outbox[..ordinal].iter().any(|c| {
                    c.effect.id() == target_id
                        && c.effect.key() == target_key
                        && c.claimed
                        && !matches!(c.effect, SourceEffect::QueryReceipt { .. })
                }) {
                    return Err(invalid());
                }
                SourceEffect::QueryReceipt {
                    id: command.effect.id().into(),
                    idempotency_key: key(s, "receipt"),
                    target_id: target_id.clone(),
                    target_key: target_key.clone(),
                }
            }
        };
        if command.effect != expected {
            return Err(invalid());
        }
    }
    if s.committed
        != s.outbox
            .iter()
            .any(|c| c.acknowledged && matches!(c.effect, SourceEffect::CommitSource { .. }))
        || s.indexed
            != s.outbox
                .iter()
                .any(|c| c.acknowledged && matches!(c.effect, SourceEffect::ApplyIndex { .. }))
        || s.original_staged
            != s.outbox
                .iter()
                .any(|c| c.acknowledged && matches!(c.effect, SourceEffect::StageOriginal { .. }))
    {
        return Err(invalid());
    }
    for e in [s.uncertain.as_ref(), s.retry.as_ref()]
        .into_iter()
        .flatten()
    {
        if !s
            .outbox
            .iter()
            .any(|c| c.effect == *e && c.claimed && !c.acknowledged)
            || matches!(e, SourceEffect::QueryReceipt { .. })
        {
            return Err(invalid());
        }
    }
    if let Some(p) = &s.pending
        && (!s.outbox.iter().any(|c| c.effect == *p && !c.acknowledged)
            || (s.phase != SourcePhase::Running && !cleanup_effect(s, p)))
    {
        return Err(invalid());
    }
    Ok(())
}
fn check(s: &SourceState, expected: u64, now: u64, clock: &str) -> CoreResult<()> {
    validate_state(s)?;
    if s.revision != expected {
        return Err(ErrorCode::StaleRevision.into());
    }
    if (clock == s.spec.clock_domain && now < s.last_now_ms) || now > MAX_REVISION {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
fn authority_matches(s: &SourceState, a: &SourceAuthority, now: u64) -> bool {
    if a.owner_id != s.spec.owner_id
        || a.source_id != s.source.id
        || a.observed_at_ms > now
        || now - a.observed_at_ms > 5000
    {
        return false;
    }
    let v = SourceVersion {
        row_revision: a.row_revision,
        content_revision: a.content_revision,
        source_epoch: a.source_epoch,
    };
    let base = s.base_version.clone().unwrap_or(SourceVersion {
        row_revision: 0,
        content_revision: 0,
        source_epoch: s.version.source_epoch,
    });
    let current = v == s.version && a.deleted == removed(&s.source);
    if s.committed {
        current
    } else {
        (v == base && !a.deleted)
            || (current
                && (matches!(
                    s.pending,
                    Some(SourceEffect::CommitSource { .. })
                        | Some(SourceEffect::QueryReceipt { .. })
                ) || matches!(s.uncertain, Some(SourceEffect::CommitSource { .. }))
                    || matches!(s.retry, Some(SourceEffect::CommitSource { .. }))))
    }
}
fn gate(s: &mut SourceState, now: u64, clock: &str, a: &SourceAuthority) {
    if s.phase == SourcePhase::Complete {
        if !authority_matches(s, a, now) {
            s.phase = SourcePhase::Invalidated;
            s.reason = Some("source_authority_changed".into());
        }
        return;
    }
    if s.phase != SourcePhase::Running && s.phase != SourcePhase::Paused {
        return;
    }
    let stop = if clock != s.spec.clock_domain || now >= s.spec.stop_at_ms {
        Some((SourcePhase::Expired, "deadline_or_clock_changed"))
    } else if !authority_matches(s, a, now) {
        Some((SourcePhase::Invalidated, "source_authority_changed"))
    } else {
        None
    };
    if let Some((phase, reason)) = stop {
        if let Some(p) = s.pending.take()
            && s.outbox
                .iter()
                .any(|c| c.effect == p && c.claimed && !c.acknowledged)
            && !matches!(p, SourceEffect::QueryReceipt { .. })
        {
            s.uncertain = Some(p);
        }
        s.phase = phase;
        s.reason = Some(reason.into());
        retain_tombstone_target(s);
    }
}
pub fn begin_source(spec: SourceRunSpec) -> CoreResult<SourceResult> {
    opaque_id(&spec.run_id)?;
    opaque_id(&spec.clock_domain)?;
    if spec.started_at_ms >= spec.stop_at_ms
        || spec.stop_at_ms > MAX_REVISION
        || spec.stop_at_ms - spec.started_at_ms > 120_000
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let (source, base, ingest) = match spec.mutation {
        SourceMutation::Ingest { source } => {
            validate_source(&source)?;
            if source.row_revision != 1 || source.content_revision != 1 || removed(&source) {
                return Err(ErrorCode::InvalidField.into());
            }
            (*source, None, true)
        }
        SourceMutation::AttachDerivedContent {
            mut source,
            content,
            recorded_at_ms,
        } => {
            validate_source(&source)?;
            if source.status != SourceStatus::Active
                || source.content.is_some()
                || source.correction.is_some()
                || recorded_at_ms < source.recorded_at_ms
                || content.content_revision != source.content_revision
                || !matches!(content.method, ContentMethod::Asr | ContentMethod::Ocr)
                || !source.original.as_ref().is_some_and(|original| {
                    original.availability == OriginalAvailability::Local
                        && original.sha256 == content.original_sha256
                })
            {
                return Err(invalid());
            }
            let base = SourceVersion::from(source.as_ref());
            source.row_revision = inc(source.row_revision)?;
            source.recorded_at_ms = recorded_at_ms;
            source.content = Some(content);
            // The existing commit CAS and invalidation outbox publish the new
            // searchable projection. No StageOriginal effect is needed.
            (*source, Some(base), false)
        }
        mutation => {
            let (mut source, body, hidden, delete, revoke, at) = match mutation {
                SourceMutation::CorrectText {
                    source,
                    body,
                    recorded_at_ms,
                } => (*source, Some(body), None, false, false, recorded_at_ms),
                SourceMutation::SetHidden {
                    source,
                    hidden,
                    recorded_at_ms,
                } => (*source, None, Some(hidden), false, false, recorded_at_ms),
                SourceMutation::Delete {
                    source,
                    recorded_at_ms,
                } => (*source, None, None, true, false, recorded_at_ms),
                SourceMutation::Revoke {
                    source,
                    recorded_at_ms,
                } => (*source, None, None, false, true, recorded_at_ms),
                SourceMutation::Ingest { .. } | SourceMutation::AttachDerivedContent { .. } => {
                    return Err(invalid());
                }
            };
            validate_source(&source)?;
            if removed(&source) {
                return Err(ErrorCode::Deleted.into());
            }
            if at < source.recorded_at_ms {
                return Err(ErrorCode::InvalidField.into());
            }
            let base = SourceVersion::from(&source);
            source.row_revision = inc(source.row_revision)?;
            source.recorded_at_ms = at;
            if let Some(body) = body {
                source.correction = Some(TextCorrection {
                    body,
                    revision: source
                        .correction
                        .as_ref()
                        .map(|c| inc(c.revision))
                        .transpose()?
                        .unwrap_or(1),
                    base_content_revision: source.content_revision,
                    recorded_at_ms: at,
                });
            }
            if let Some(hidden) = hidden {
                source.status = if hidden {
                    SourceStatus::Hidden
                } else if source
                    .original
                    .as_ref()
                    .is_some_and(|o| o.availability == OriginalAvailability::Missing)
                {
                    SourceStatus::OriginMissing
                } else {
                    SourceStatus::Active
                };
            }
            if delete || revoke {
                source.status = if delete {
                    SourceStatus::Deleted
                } else {
                    SourceStatus::AccessRevoked
                };
                source.source_epoch = inc(source.source_epoch)?;
                source.original = None;
                source.content = None;
                source.correction = None;
                source.source_declared_at = None;
                source.upload_status = UploadStatus::Purging;
            }
            (source, Some(base), false)
        }
    };
    validate_source(&source)?;
    let version = SourceVersion::from(&source);
    let identity = SourceRunIdentity {
        run_id: spec.run_id,
        owner_id: source.owner_id.clone(),
        clock_domain: spec.clock_domain,
        started_at_ms: spec.started_at_ms,
        stop_at_ms: spec.stop_at_ms,
    };
    let original = source.original.clone();
    let mut s = SourceState {
        spec: identity,
        revision: 1,
        last_now_ms: spec.started_at_ms,
        source,
        version,
        base_version: base,
        phase: SourcePhase::Running,
        reason: None,
        committed: false,
        indexed: false,
        original_staged: false,
        pending: None,
        uncertain: None,
        retry: None,
        outbox: vec![],
    };
    let effect = if ingest
        && original
            .as_ref()
            .is_some_and(|o| o.availability == OriginalAvailability::Local)
    {
        SourceEffect::StageOriginal {
            id: next_id(&s),
            idempotency_key: key(&s, "original"),
            original: original.ok_or_else(invalid)?,
        }
    } else {
        commit_effect(&s)?
    };
    enqueue(&mut s, effect)?;
    Ok(result(s, None))
}
pub fn withhold_source_view(s: &SourceState) -> CoreResult<SourceView> {
    validate_state(s)?;
    let mut v = view(s);
    v.indexed = false;
    v.purged = false;
    v.reason = Some("refreshing_authority".into());
    Ok(v)
}
pub fn prepare_source_effect(
    mut s: SourceState,
    expected: u64,
    now: u64,
    clock: &str,
    a: SourceAuthority,
) -> CoreResult<SourceResult> {
    check(&s, expected, now, clock)?;
    gate(&mut s, now, clock, &a);
    ensure_tombstone_cleanup(&mut s, &a, now, false, false)?;
    let executable = s.phase == SourcePhase::Running
        || (authority_matches(&s, &a, now)
            && s.pending.as_ref().is_some_and(|p| cleanup_effect(&s, p)));
    let effect = if let Some(p) = s.pending.as_ref().filter(|_| executable) {
        let c = s
            .outbox
            .iter_mut()
            .find(|c| c.effect == *p)
            .ok_or_else(invalid)?;
        if c.claimed {
            None
        } else {
            c.claimed = true;
            Some(p.clone())
        }
    } else {
        None
    };
    if effect.is_some() || s.phase != SourcePhase::Running {
        s.revision = inc(s.revision)?;
    }
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, effect))
}
fn acknowledge(
    s: &mut SourceState,
    effect: &SourceEffect,
    receipt: &SourceReceipt,
) -> CoreResult<()> {
    let matches = match (effect, receipt) {
        (
            SourceEffect::StageOriginal { original, .. },
            SourceReceipt::OriginalStaged {
                sha256,
                bytes,
                handle,
                receipt_id,
            },
        ) => {
            opaque_id(receipt_id)?;
            original.sha256 == *sha256 && original.bytes == *bytes && original.handle == *handle
        }
        (
            SourceEffect::CommitSource {
                source_sha256,
                outbox_sha256,
                ..
            },
            SourceReceipt::SourceCommitted {
                source_sha256: actual,
                outbox_sha256: outbox,
                version,
                receipt_id,
            },
        ) => {
            opaque_id(receipt_id)?;
            source_sha256 == actual && outbox_sha256 == outbox && *version == s.version
        }
        (
            SourceEffect::ApplyIndex {
                projection_sha256,
                version,
                purge_scopes,
                ..
            },
            SourceReceipt::IndexApplied {
                projection_sha256: actual,
                version: actual_version,
                receipt_id,
                purged_scopes,
            },
        ) => {
            opaque_id(receipt_id)?;
            projection_sha256 == actual
                && version == actual_version
                && purge_scopes == purged_scopes
        }
        _ => false,
    };
    if !matches {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let c = s
        .outbox
        .iter_mut()
        .find(|c| c.effect == *effect && c.claimed)
        .ok_or_else(invalid)?;
    if c.acknowledged {
        return Ok(());
    }
    c.acknowledged = true;
    for command in &mut s.outbox {
        if command.claimed && command.effect.key() == effect.key() {
            command.acknowledged = true;
        }
    }
    // A failed transport leaves the write uncertain, not undone. A matching
    // receipt resolves that pause after the authority/deadline gate above.
    if s.phase == SourcePhase::Paused
        && (s
            .uncertain
            .as_ref()
            .is_some_and(|e| e.key() == effect.key())
            || s.retry.as_ref().is_some_and(|e| e.key() == effect.key()))
    {
        s.phase = SourcePhase::Running;
        s.reason = None;
    }
    s.pending = None;
    s.retry = None;
    s.uncertain = None;
    match effect {
        SourceEffect::StageOriginal { .. } => s.original_staged = true,
        SourceEffect::CommitSource { .. } => s.committed = true,
        SourceEffect::ApplyIndex { .. } => s.indexed = true,
        SourceEffect::QueryReceipt { .. } => return Err(invalid()),
    };
    if s.indexed && matches!(s.phase, SourcePhase::Running | SourcePhase::Paused) {
        s.phase = SourcePhase::Complete;
        s.reason = None;
    } else if s.phase == SourcePhase::Running {
        let next = if s.committed {
            index_effect(s)?
        } else {
            commit_effect(s)?
        };
        enqueue(s, next)?;
    }
    if s.indexed && s.reason.as_deref() == Some("local_attempt_limit_cleanup_required") {
        s.reason = match s.phase {
            SourcePhase::Cancelled => Some("cancelled".into()),
            SourcePhase::Expired => Some("deadline_or_clock_changed".into()),
            SourcePhase::Invalidated => Some("source_authority_changed".into()),
            _ => None,
        };
    }
    Ok(())
}
pub fn advance_source(
    mut s: SourceState,
    expected: u64,
    now: u64,
    clock: &str,
    a: SourceAuthority,
    event: SourceEvent,
) -> CoreResult<SourceResult> {
    check(&s, expected, now, clock)?;
    // Record a matching completed I/O even if cancellation/authority won the race.
    // The gate then prevents any newly emitted work or latest-result publication.
    let old_phase = s.phase;
    match event {
        SourceEvent::Receipt { effect_id, receipt } => {
            let effect = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(invalid)?
                .effect
                .clone();
            gate(&mut s, now, clock, &a);
            acknowledge(&mut s, &effect, &receipt)?;
        }
        SourceEvent::ReceiptFound { effect_id, receipt } => {
            let command = s
                .outbox
                .iter_mut()
                .find(|c| c.effect.id() == effect_id && c.claimed)
                .ok_or_else(invalid)?;
            let SourceEffect::QueryReceipt { target_id, .. } = &command.effect else {
                return Err(invalid());
            };
            let target_id = target_id.clone();
            command.acknowledged = true;
            let target = s
                .outbox
                .iter()
                .find(|c| c.effect.id() == target_id && c.claimed)
                .ok_or_else(invalid)?
                .effect
                .clone();
            gate(&mut s, now, clock, &a);
            acknowledge(&mut s, &target, &receipt)?;
        }
        SourceEvent::ReceiptAbsent { effect_id } => {
            let current =
                matches!(&s.pending,Some(SourceEffect::QueryReceipt{id,..}) if id==&effect_id);
            let command = s
                .outbox
                .iter_mut()
                .find(|c| {
                    c.effect.id() == effect_id
                        && c.claimed
                        && matches!(c.effect, SourceEffect::QueryReceipt { .. })
                })
                .ok_or_else(invalid)?;
            command.acknowledged = true;
            gate(&mut s, now, clock, &a);
            if current {
                s.pending = None;
            }
            if current && (s.phase == SourcePhase::Running || tombstone_cleanup(&s)) {
                s.retry = s.uncertain.take();
                if s.phase == SourcePhase::Running {
                    s.phase = SourcePhase::Paused;
                    s.reason = Some("receipt_absent_explicit_retry_required".into());
                }
            }
        }
        SourceEvent::EffectFailed {
            effect_id,
            error: _,
        } => {
            let p = s
                .pending
                .clone()
                .filter(|p| p.id() == effect_id)
                .ok_or_else(invalid)?;
            if !s
                .outbox
                .iter()
                .any(|c| c.effect == p && c.claimed && !c.acknowledged)
            {
                return Err(invalid());
            }
            gate(&mut s, now, clock, &a);
            s.pending = None;
            if !matches!(p, SourceEffect::QueryReceipt { .. }) {
                s.uncertain = Some(p);
            }
            if s.phase == SourcePhase::Running {
                s.phase = SourcePhase::Paused;
                s.reason = Some("io_outcome_unknown".into());
            }
        }
        SourceEvent::Cancel {} => {
            if let Some(p) = s.pending.take()
                && s.outbox
                    .iter()
                    .any(|c| c.effect == p && c.claimed && !c.acknowledged)
                && !matches!(p, SourceEffect::QueryReceipt { .. })
            {
                s.uncertain = Some(p);
            }
            if s.phase != SourcePhase::Complete {
                s.phase = SourcePhase::Cancelled;
                s.reason = Some("cancelled".into());
                retain_tombstone_target(&mut s);
            }
        }
        SourceEvent::Retry {} => {
            gate(&mut s, now, clock, &a);
            if tombstone_cleanup(&s) {
                if s.pending.is_some()
                    || !authority_matches(&s, &a, now)
                    || s.outbox.len() >= 24
                    || (s.retry.is_none() && s.uncertain.is_none())
                {
                    return Err(invalid());
                }
                ensure_tombstone_cleanup(&mut s, &a, now, true, true)?;
            } else {
                if s.phase != SourcePhase::Paused || s.uncertain.is_some() {
                    return Err(invalid());
                }
                let mut effect = s.retry.take().ok_or_else(invalid)?;
                effect.renew_id(next_id(&s));
                s.phase = SourcePhase::Running;
                s.reason = None;
                enqueue(&mut s, effect)?;
            }
        }
        SourceEvent::Tick {} => gate(&mut s, now, clock, &a),
    }
    // A terminal state cannot resume business writes. Its already-dispatched
    // tombstone may still require bounded receipt inspection and local purge.
    if matches!(
        old_phase,
        SourcePhase::Cancelled | SourcePhase::Expired | SourcePhase::Invalidated
    ) {
        s.phase = old_phase;
        if !s.pending.as_ref().is_some_and(|p| cleanup_effect(&s, p)) {
            s.pending = None;
        }
    }
    ensure_tombstone_cleanup(&mut s, &a, now, false, false)?;
    s.revision = inc(s.revision)?;
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, None))
}
pub fn restore_source(
    mut s: SourceState,
    expected: u64,
    now: u64,
    clock: &str,
    a: SourceAuthority,
) -> CoreResult<SourceResult> {
    check(&s, expected, now, clock)?;
    gate(&mut s, now, clock, &a);
    if s.phase == SourcePhase::Running
        || s.phase == SourcePhase::Paused
        || (tombstone_cleanup(&s) && authority_matches(&s, &a, now))
    {
        if let Some(p) = &s.pending
            && s.outbox
                .iter()
                .any(|c| c.effect == *p && c.claimed && !c.acknowledged)
            && matches!(p, SourceEffect::QueryReceipt { .. })
        {
            s.pending = None;
        }
        if let Some(p) = &s.pending
            && s.outbox
                .iter()
                .any(|c| c.effect == *p && c.claimed && !c.acknowledged)
            && !matches!(p, SourceEffect::QueryReceipt { .. })
        {
            s.uncertain = Some(p.clone());
            s.pending = None;
        }
        if s.pending.is_none()
            && !tombstone_cleanup(&s)
            && let Some(target) = s.uncertain.clone()
        {
            if matches!(s.phase, SourcePhase::Running | SourcePhase::Paused) {
                s.phase = SourcePhase::Running;
                s.reason = Some("reconciling_receipt".into());
            }
            let effect = SourceEffect::QueryReceipt {
                id: next_id(&s),
                idempotency_key: key(&s, "receipt"),
                target_id: target.id().into(),
                target_key: target.key().into(),
            };
            enqueue(&mut s, effect)?;
        }
    }
    ensure_tombstone_cleanup(&mut s, &a, now, true, false)?;
    s.revision = inc(s.revision)?;
    if clock == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    Ok(result(s, None))
}
