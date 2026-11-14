//! Host-executed effects; authenticated current snapshots and durable CAS are required.
use super::{InferenceMode, PolicyDecision, PolicyInput, PolicyStatus, Task, select_policy};
use super::{ReadCommand, RuntimeArtifact, TaskOutput, validate_output};
use crate::{CoreResult, ErrorCode, MAX_REVISION, Record, SourceRef, validate_dependencies};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowKind {
    TextGoal,
    PttGoal,
    Capture,
    Extract,
    Search,
    Prepare,
    Ingest,
    Sync,
    Export,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scope {
    pub digest: String,
    pub epoch: u64,
    pub source_revision: u64,
    pub cloud_ai: bool,
    pub sync: bool,
    pub share: bool,
    #[serde(default)]
    pub sources: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Authority {
    pub owner_id: String,
    pub scope_digest: String,
    pub epoch: u64,
    pub source_revision: u64,
    pub cloud_ai: bool,
    pub sync: bool,
    pub share: bool,
    pub deleted: bool,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunSpec {
    pub run_id: String,
    pub owner_id: String,
    pub kind: WorkflowKind,
    pub scope: Scope,
    pub now_ms: u64,
    pub deadline_ms: u64,
    pub stop_at_ms: u64,
    pub input_ref: String,
    pub policies: Vec<PolicyInput>,
    #[serde(default)]
    pub records: Vec<Record>,
    #[serde(default)]
    pub audio_chunks: u8,
    #[serde(default)]
    pub include_vision: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    AwaitingAuthority,
    AwaitingReservation,
    InFlight,
    AwaitingHost,
    Completed,
    Deferred,
    Failed,
    Expired,
    Invalidated,
    Cancelling,
    Cancelled,
    CleanupFailed,
    PrivacyViolation,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ledger {
    pub limit: u16,
    pub reserved: u16,
    pub committed: u16,
    pub unknown: u16,
    pub cloud_reserved: u16,
    pub observed_local: u16,
    pub observed_cloud: u16,
    pub logical_calls: u16,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Effect {
    RefreshAuthority {
        id: String,
    },
    ReserveAttempts {
        id: String,
        attempts: u16,
        cloud_attempts: u16,
        permit_expires_at_ms: u64,
    },
    InvokeSdk {
        id: String,
        task: Task,
        mode: InferenceMode,
        input_ref: String,
        deadline_ms: u64,
        stop_at_ms: u64,
        reservation_receipt: String,
        scope_digest: String,
        epoch: u64,
        source_revision: u64,
        context: Box<RuntimeArtifact>,
    },
    SearchSources {
        id: String,
        input_ref: String,
    },
    StoreOriginal {
        id: String,
        input_ref: String,
    },
    Synchronize {
        id: String,
        input_ref: String,
    },
    Export {
        id: String,
        input_ref: String,
    },
    CommitArtifact {
        id: String,
        input_ref: String,
        artifact: Box<RuntimeArtifact>,
    },
    ReadTool {
        id: String,
        command: ReadCommand,
    },
    CancelOperation {
        id: String,
        target_effect_id: String,
    },
    ReleaseReservation {
        id: String,
        receipt_id: String,
    },
}
impl Effect {
    pub fn id(&self) -> &str {
        match self {
            Self::RefreshAuthority { id }
            | Self::ReadTool { id, .. }
            | Self::ReserveAttempts { id, .. }
            | Self::InvokeSdk { id, .. }
            | Self::SearchSources { id, .. }
            | Self::StoreOriginal { id, .. }
            | Self::Synchronize { id, .. }
            | Self::Export { id, .. }
            | Self::CommitArtifact { id, .. }
            | Self::CancelOperation { id, .. }
            | Self::ReleaseReservation { id, .. } => id,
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
pub enum RuntimeEvent {
    SdkCompleted {
        effect_id: String,
        provenance: Provenance,
        observed_local: u16,
        observed_cloud: u16,
        verified_unused: u16,
        finish_reason: FinishReason,
        output: TaskOutput,
    },
    SdkFailed {
        effect_id: String,
        error: SdkFailure,
        no_dispatch_verified: bool,
    },
    HostCompleted {
        effect_id: String,
        success: bool,
        receipt_id: String,
        records: Vec<Record>,
    },
    AuthorityRefreshed {
        effect_id: String,
    },
    ReservationCommitted {
        effect_id: String,
        receipt_id: String,
    },
    ReservationRejected {
        effect_id: String,
    },
    Cancel,
    Tick,
    RetryCleanup,
    CleanupFinished {
        effect_id: String,
        success: bool,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provenance {
    OnDevice,
    InCloud,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Stop,
    MaxTokens,
    Safety,
    Other,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SdkFailure {
    RateLimited,
    Safety,
    Network,
    AppCheck,
    Unavailable,
    PermissionDenied,
    InvalidResponse,
    Deadline,
    Unsupported,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunState {
    pub spec: RunSpec,
    pub revision: u64,
    pub last_now_ms: u64,
    pub status: RunStatus,
    pub ledger: Ledger,
    pub step_index: u16,
    pub pending: Option<Effect>,
    pub selection: Option<PolicyDecision>,
    pub permit_expires_at_ms: Option<u64>,
    pub reservation_receipt: Option<String>,
    pub terminal_after_cleanup: Option<RunStatus>,
    pub reason: Option<String>,
    pub artifact: RuntimeArtifact,
    pub read_queue: Vec<ReadCommand>,
    pub read_count: u8,
    pub cleanup_target: Option<Effect>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeView {
    pub run_id: String,
    pub status: RunStatus,
    pub revision: u64,
    pub remaining_attempts: u16,
    pub cleanup_required: bool,
    pub reason: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeResult {
    pub state: RunState,
    pub effect: Option<Effect>,
    pub view: RuntimeView,
}
fn field(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn valid_number(v: u64) -> bool {
    v <= MAX_REVISION
}
fn step_tasks(s: &RunSpec) -> Vec<Task> {
    match s.kind {
        WorkflowKind::TextGoal | WorkflowKind::Prepare => vec![Task::Plan, Task::Explain],
        WorkflowKind::PttGoal => vec![Task::PttAsr, Task::Plan, Task::Explain],
        WorkflowKind::Capture => {
            let mut tasks = vec![Task::CaptureAsr; usize::from(s.audio_chunks)];
            if s.include_vision {
                tasks.push(Task::Vision)
            }
            tasks.push(Task::Memo);
            tasks
        }
        WorkflowKind::Extract => vec![Task::Extract],
        _ => vec![],
    }
}
fn goal_limit(kind: WorkflowKind) -> u16 {
    match kind {
        WorkflowKind::TextGoal | WorkflowKind::Prepare => 2,
        WorkflowKind::PttGoal => 3,
        WorkflowKind::Capture => 14,
        WorkflowKind::Extract => 1,
        _ => 0,
    }
}
fn validate_spec(s: &RunSpec) -> CoreResult<()> {
    if ![&s.run_id, &s.owner_id, &s.scope.digest, &s.input_ref]
        .iter()
        .all(|s| field(s))
        || ![
            s.scope.epoch,
            s.scope.source_revision,
            s.now_ms,
            s.deadline_ms,
            s.stop_at_ms,
        ]
        .into_iter()
        .all(valid_number)
        || s.scope.source_revision == 0
        || s.policies.len() > 8
        || s.audio_chunks > 12
        || (s.kind != WorkflowKind::Capture && (s.audio_chunks != 0 || s.include_vision))
        || s.policies
            .iter()
            .enumerate()
            .any(|(n, p)| s.policies[..n].iter().any(|q| q.task == p.task))
        || step_tasks(s)
            .iter()
            .any(|t| !s.policies.iter().any(|p| p.task == *t))
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if s.records.len() > 128 || s.scope.sources.len() > 128 {
        return Err(ErrorCode::InvalidField.into());
    }
    if !s.scope.sources.is_empty() {
        validate_dependencies(&s.records, &s.scope.sources)?;
    }
    Ok(())
}
impl RunState {
    fn id(&self) -> String {
        format!("{}:{}", self.spec.run_id, self.revision)
    }
    fn deadline(&self) -> u64 {
        self.spec.deadline_ms.min(self.spec.stop_at_ms)
    }
    fn remaining(&self) -> u16 {
        self.ledger
            .limit
            .saturating_sub(self.ledger.reserved + self.ledger.committed + self.ledger.unknown)
    }
    fn current_task(&self) -> Option<Task> {
        step_tasks(&self.spec)
            .get(usize::from(self.step_index))
            .copied()
    }
    fn authority_matches(&self, a: &Authority, now: u64) -> bool {
        a.owner_id == self.spec.owner_id
            && a.scope_digest == self.spec.scope.digest
            && a.epoch == self.spec.scope.epoch
            && a.source_revision == self.spec.scope.source_revision
            && a.cloud_ai == self.spec.scope.cloud_ai
            && a.sync == self.spec.scope.sync
            && a.share == self.spec.scope.share
            && !a.deleted
            && a.observed_at_ms <= now
            && now - a.observed_at_ms <= 30_000
    }
    fn cleanup_pending(&self) -> bool {
        matches!(
            self.pending,
            Some(Effect::CancelOperation { .. } | Effect::ReleaseReservation { .. })
        )
    }
    fn terminal(&self) -> bool {
        matches!(
            self.status,
            RunStatus::Completed
                | RunStatus::Deferred
                | RunStatus::Failed
                | RunStatus::Expired
                | RunStatus::Invalidated
                | RunStatus::Cancelled
                | RunStatus::CleanupFailed
                | RunStatus::PrivacyViolation
        )
    }
    fn finish(mut self) -> RuntimeResult {
        if self.cleanup_pending() {
            self.cleanup_target = self.pending.clone();
        }
        let view = RuntimeView {
            run_id: self.spec.run_id.clone(),
            status: self.status,
            revision: self.revision,
            remaining_attempts: self.remaining(),
            cleanup_required: self.cleanup_pending() || self.cleanup_target.is_some(),
            reason: self.reason.clone(),
        };
        RuntimeResult {
            effect: self.pending.clone(),
            state: self,
            view,
        }
    }
    fn stop(&mut self, terminal: RunStatus) {
        self.terminal_after_cleanup = Some(terminal);
        if let Some(Effect::InvokeSdk { id, .. }) = &self.pending {
            let target = id.clone();
            self.ledger.unknown += self.ledger.reserved;
            self.ledger.reserved = 0;
            self.ledger.cloud_reserved = 0;
            self.status = RunStatus::Cancelling;
            self.pending = Some(Effect::CancelOperation {
                id: self.id(),
                target_effect_id: target,
            });
        } else if let Some(receipt) = &self.reservation_receipt {
            self.status = terminal;
            self.pending = Some(Effect::ReleaseReservation {
                id: self.id(),
                receipt_id: receipt.clone(),
            });
        } else if self.ledger.reserved > 0 {
            // Host reservation outcome not yet reconciled; never silently reuse it.
            self.ledger.unknown += self.ledger.reserved;
            self.ledger.reserved = 0;
            self.ledger.cloud_reserved = 0;
            self.status = terminal;
            self.pending = None;
        } else {
            self.status = terminal;
            self.pending = None;
        }
    }
    fn next_effect(&mut self) {
        if !self.read_queue.is_empty() {
            self.status = RunStatus::AwaitingHost;
            let command = self.read_queue.remove(0);
            self.read_count += 1;
            self.pending = Some(Effect::ReadTool {
                id: self.id(),
                command,
            });
            return;
        }
        if self.current_task().is_some() {
            self.status = RunStatus::AwaitingAuthority;
            self.pending = Some(Effect::RefreshAuthority { id: self.id() });
            return;
        }
        let id = self.id();
        let input_ref = self.spec.input_ref.clone();
        self.status = RunStatus::AwaitingHost;
        self.pending = Some(match self.spec.kind {
            WorkflowKind::Search => Effect::SearchSources { id, input_ref },
            WorkflowKind::Ingest => Effect::StoreOriginal { id, input_ref },
            WorkflowKind::Sync => Effect::Synchronize { id, input_ref },
            WorkflowKind::Export => Effect::Export { id, input_ref },
            _ => Effect::CommitArtifact {
                id,
                input_ref,
                artifact: Box::new(self.artifact.clone()),
            },
        });
    }
}
/// Begin a bounded run. No SDK invocation can be returned by this operation.
pub fn start_run(spec: RunSpec) -> CoreResult<RuntimeResult> {
    validate_spec(&spec)?;
    let limit = goal_limit(spec.kind);
    let now = spec.now_ms;
    let mut state = RunState {
        spec,
        revision: 1,
        last_now_ms: now,
        status: RunStatus::AwaitingAuthority,
        ledger: Ledger {
            limit,
            reserved: 0,
            committed: 0,
            unknown: 0,
            cloud_reserved: 0,
            observed_local: 0,
            observed_cloud: 0,
            logical_calls: 0,
        },
        step_index: 0,
        pending: None,
        selection: None,
        permit_expires_at_ms: None,
        reservation_receipt: None,
        terminal_after_cleanup: None,
        reason: None,
        artifact: RuntimeArtifact::default(),
        read_queue: vec![],
        read_count: 0,
        cleanup_target: None,
    };
    if now >= state.deadline() {
        state.status = RunStatus::Expired;
    } else if (state.spec.kind == WorkflowKind::Sync && !state.spec.scope.sync)
        || (state.spec.kind == WorkflowKind::Export && !state.spec.scope.share)
    {
        state.status = RunStatus::Deferred;
        state.reason = Some("purpose_not_allowed".into());
    } else {
        state.pending = Some(Effect::RefreshAuthority { id: state.id() });
    }
    Ok(state.finish())
}
fn validate_state(s: &RunState) -> CoreResult<()> {
    validate_spec(&s.spec)?;
    if s.revision == 0
        || s.revision >= MAX_REVISION
        || s.last_now_ms < s.spec.now_ms
        || s.pending
            .as_ref()
            .is_some_and(|effect| effect.id() != s.id())
        || s.ledger.limit != goal_limit(s.spec.kind)
        || u32::from(s.ledger.reserved)
            + u32::from(s.ledger.committed)
            + u32::from(s.ledger.unknown)
            > u32::from(s.ledger.limit)
        || s.ledger.logical_calls > s.ledger.limit
        || u32::from(s.ledger.observed_local) + u32::from(s.ledger.observed_cloud)
            > u32::from(s.ledger.limit)
        || s.read_count > 4
        || s.read_queue.len() > 4
        || usize::from(s.read_count) + s.read_queue.len() > 4
        || s.ledger.cloud_reserved > s.ledger.reserved
        || usize::from(s.step_index) > step_tasks(&s.spec).len()
        || s.reservation_receipt.as_deref().is_some_and(|v| !field(v))
    {
        return Err(ErrorCode::InvalidState.into());
    }
    Ok(())
}
/// Advance only a host's current CAS-protected run. Effects are returned as data.
pub fn advance_run(
    state: &RunState,
    expected: u64,
    now: u64,
    authority: &Authority,
    event: RuntimeEvent,
) -> CoreResult<RuntimeResult> {
    validate_state(state)?;
    if expected != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if !valid_number(now) || now < state.last_now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut s = state.clone();
    s.revision += 1;
    s.last_now_ms = now;
    if let RuntimeEvent::CleanupFinished { effect_id, success } = event {
        if !s.cleanup_pending() || s.pending.as_ref().map(Effect::id) != Some(effect_id.as_str()) {
            return Err(ErrorCode::InvalidState.into());
        }
        s.pending = None;
        if success {
            s.cleanup_target = None;
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.status = s
                .terminal_after_cleanup
                .take()
                .unwrap_or(RunStatus::Cancelled);
        } else {
            s.status = RunStatus::CleanupFailed;
        }
        return Ok(s.finish());
    }
    if matches!(event, RuntimeEvent::RetryCleanup) {
        if s.status != RunStatus::CleanupFailed {
            return Err(ErrorCode::InvalidState.into());
        }
        let target = s.cleanup_target.as_ref().ok_or(ErrorCode::InvalidState)?;
        let id = s.id();
        s.pending = Some(match target {
            Effect::CancelOperation {
                target_effect_id, ..
            } => Effect::CancelOperation {
                id,
                target_effect_id: target_effect_id.clone(),
            },
            Effect::ReleaseReservation { receipt_id, .. } => Effect::ReleaseReservation {
                id,
                receipt_id: receipt_id.clone(),
            },
            _ => return Err(ErrorCode::InvalidState.into()),
        });
        s.status = RunStatus::Cancelling;
        return Ok(s.finish());
    }
    if s.cleanup_pending() || s.terminal() {
        return Err(ErrorCode::InvalidState.into());
    }
    if matches!(event, RuntimeEvent::Cancel) {
        s.stop(RunStatus::Cancelled);
        return Ok(s.finish());
    }
    if now >= s.deadline() {
        s.stop(RunStatus::Expired);
        return Ok(s.finish());
    }
    if !s.authority_matches(authority, now) {
        s.stop(RunStatus::Invalidated);
        return Ok(s.finish());
    }
    match event {
        RuntimeEvent::SdkCompleted {
            effect_id,
            provenance,
            observed_local,
            observed_cloud,
            verified_unused,
            finish_reason,
            output,
        } => {
            if !matches!(&s.pending,Some(Effect::InvokeSdk{id,..}) if id==&effect_id) {
                return Err(ErrorCode::InvalidState.into());
            }
            let task = s.current_task().ok_or(ErrorCode::InvalidState)?;
            let reserved = s.ledger.reserved;
            let cloud_reserved = s.ledger.cloud_reserved;
            let total =
                u32::from(observed_local) + u32::from(observed_cloud) + u32::from(verified_unused);
            let valid_counts = total <= u32::from(reserved);
            let observed = (u32::from(observed_local) + u32::from(observed_cloud))
                .min(u32::from(reserved)) as u16;
            s.ledger.committed += observed;
            s.ledger.unknown +=
                reserved - observed - if valid_counts { verified_unused } else { 0 };
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.reservation_receipt = None;
            s.permit_expires_at_ms = None;
            s.pending = None;
            if valid_counts {
                s.ledger.observed_local += observed_local;
                s.ledger.observed_cloud += observed_cloud;
            }
            if observed_cloud > cloud_reserved
                || (provenance == Provenance::InCloud && !s.spec.scope.cloud_ai)
            {
                s.status = RunStatus::PrivacyViolation;
                s.reason = Some("unexpected_cloud_inference".into());
                return Ok(s.finish());
            }
            if !valid_counts
                || observed == 0
                || provenance == Provenance::Unknown
                || (provenance == Provenance::OnDevice && observed_local == 0)
                || (provenance == Provenance::InCloud && observed_cloud == 0)
                || finish_reason != FinishReason::Stop
            {
                s.status = RunStatus::Failed;
                s.reason = Some("unverifiable_or_incomplete_inference".into());
                return Ok(s.finish());
            }
            match validate_output(
                task,
                output,
                &s.spec.input_ref,
                &s.spec.scope.sources,
                &s.spec.records,
                &mut s.artifact,
            ) {
                Ok(reads) => s.read_queue = reads,
                Err(_) => {
                    s.status = RunStatus::Failed;
                    s.reason = Some("invalid_task_output".into());
                    return Ok(s.finish());
                }
            }
            s.step_index += 1;
            s.next_effect();
        }
        RuntimeEvent::SdkFailed {
            effect_id,
            error,
            no_dispatch_verified,
        } => {
            if !matches!(&s.pending,Some(Effect::InvokeSdk{id,..}) if id==&effect_id) {
                return Err(ErrorCode::InvalidState.into());
            }
            if !no_dispatch_verified {
                s.ledger.unknown += s.ledger.reserved;
            }
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.reservation_receipt = None;
            s.pending = None;
            s.status = RunStatus::Failed;
            s.reason = Some(format!(
                "sdk_{}",
                serde_json::to_value(error)
                    .map_err(|_| ErrorCode::InternalError)?
                    .as_str()
                    .ok_or(ErrorCode::InternalError)?
            ));
        }
        RuntimeEvent::HostCompleted {
            effect_id,
            success,
            receipt_id,
            records,
        } => {
            if s.pending.as_ref().map(Effect::id) != Some(effect_id.as_str())
                || !field(&receipt_id)
                || !matches!(
                    &s.pending,
                    Some(
                        Effect::ReadTool { .. }
                            | Effect::SearchSources { .. }
                            | Effect::StoreOriginal { .. }
                            | Effect::Synchronize { .. }
                            | Effect::Export { .. }
                            | Effect::CommitArtifact { .. }
                    )
                )
            {
                return Err(ErrorCode::InvalidState.into());
            }
            if !success {
                s.pending = None;
                s.status = RunStatus::Failed;
                s.reason = Some("host_effect_failed".into());
                return Ok(s.finish());
            }
            if records.len() > 128
                || records.iter().enumerate().any(|(i, r)| {
                    !s.spec.scope.sources.contains(&SourceRef {
                        original_id: r.original.id.clone(),
                        revision: r.revision,
                    }) || records[..i].iter().any(|q| q.original.id == r.original.id)
                })
            {
                s.pending = None;
                s.status = RunStatus::Failed;
                s.reason = Some("unscoped_tool_result".into());
                return Ok(s.finish());
            }
            if !records.is_empty() {
                let dependencies = records
                    .iter()
                    .map(|r| SourceRef {
                        original_id: r.original.id.clone(),
                        revision: r.revision,
                    })
                    .collect::<Vec<_>>();
                if validate_dependencies(&records, &dependencies).is_err() {
                    s.pending = None;
                    s.status = RunStatus::Failed;
                    s.reason = Some("stale_tool_result".into());
                    return Ok(s.finish());
                }
            }
            if matches!(&s.pending, Some(Effect::ReadTool { .. })) {
                s.next_effect();
            } else {
                s.pending = None;
                s.status = RunStatus::Completed;
            }
        }
        RuntimeEvent::AuthorityRefreshed { effect_id } => {
            if !matches!(&s.pending,Some(Effect::RefreshAuthority{id}) if id==&effect_id) {
                return Err(ErrorCode::InvalidState.into());
            }
            let Some(task) = s.current_task() else {
                s.next_effect();
                return Ok(s.finish());
            };
            let mut p = s
                .spec
                .policies
                .iter()
                .find(|p| p.task == task)
                .ok_or(ErrorCode::InvalidState)?
                .clone();
            p.cloud_allowed &= s.spec.scope.cloud_ai;
            p.remaining_goal_attempts = p.remaining_goal_attempts.min(s.remaining());
            p.remaining_stage_attempts = p.remaining_stage_attempts.min(1);
            let selection = select_policy(&p);
            if selection.status != PolicyStatus::Ready {
                s.status = RunStatus::Deferred;
                s.reason = Some(
                    serde_json::to_value(selection.reason)
                        .map_err(|_| ErrorCode::InternalError)?
                        .as_str()
                        .ok_or(ErrorCode::InternalError)?
                        .into(),
                );
                s.selection = Some(selection);
                s.pending = None;
                return Ok(s.finish());
            }
            let expires = now.saturating_add(30_000).min(s.deadline());
            s.ledger.reserved = selection.reserved_attempts;
            s.ledger.cloud_reserved = selection.reserved_cloud_attempts;
            s.pending = Some(Effect::ReserveAttempts {
                id: s.id(),
                attempts: selection.reserved_attempts,
                cloud_attempts: selection.reserved_cloud_attempts,
                permit_expires_at_ms: expires,
            });
            s.selection = Some(selection);
            s.permit_expires_at_ms = Some(expires);
            s.status = RunStatus::AwaitingReservation;
        }
        RuntimeEvent::ReservationCommitted {
            effect_id,
            receipt_id,
        } => {
            if !matches!(&s.pending,Some(Effect::ReserveAttempts{id,..}) if id==&effect_id)
                || !field(&receipt_id)
            {
                return Err(ErrorCode::InvalidState.into());
            }
            s.reservation_receipt = Some(receipt_id.clone());
            if now >= s.permit_expires_at_ms.ok_or(ErrorCode::InvalidState)? {
                s.stop(RunStatus::Expired);
                return Ok(s.finish());
            }
            let task = s.current_task().ok_or(ErrorCode::InvalidState)?;
            let mode = s
                .selection
                .as_ref()
                .and_then(|p| p.mode)
                .ok_or(ErrorCode::InvalidState)?;
            s.ledger.logical_calls += 1;
            s.status = RunStatus::InFlight;
            s.pending = Some(Effect::InvokeSdk {
                id: s.id(),
                task,
                mode,
                input_ref: s.spec.input_ref.clone(),
                deadline_ms: s.spec.deadline_ms,
                stop_at_ms: s.spec.stop_at_ms,
                reservation_receipt: receipt_id,
                scope_digest: s.spec.scope.digest.clone(),
                epoch: s.spec.scope.epoch,
                source_revision: s.spec.scope.source_revision,
                context: Box::new(s.artifact.clone()),
            });
        }
        RuntimeEvent::ReservationRejected { effect_id } => {
            if !matches!(&s.pending,Some(Effect::ReserveAttempts{id,..}) if id==&effect_id) {
                return Err(ErrorCode::InvalidState.into());
            }
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.pending = None;
            s.status = RunStatus::Deferred;
            s.reason = Some("reservation_rejected".into());
        }
        RuntimeEvent::Tick => {
            let mut result = state.clone().finish();
            result.effect = None;
            return Ok(result);
        }
        RuntimeEvent::Cancel
        | RuntimeEvent::RetryCleanup
        | RuntimeEvent::CleanupFinished { .. } => {
            return Err(ErrorCode::InvalidState.into());
        }
    }
    Ok(s.finish())
}
