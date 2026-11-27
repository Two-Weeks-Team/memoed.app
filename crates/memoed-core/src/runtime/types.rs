//! Host-executed effects; authenticated current snapshots and durable CAS are required.
use super::BoundPayload;
use super::{
    InferenceMode, InputEnvelope, MediaInputs, ModelProfile, PolicyDecision, PolicyInput, Surface,
    Task,
};
use super::{ReadCommand, RuntimeArtifact};
use crate::{Record, SourceRef};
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
    pub server_sequence: u64,
    pub source_versions: Vec<SourceVersion>,
    #[serde(default)]
    pub sources: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceVersion {
    pub source_id: String,
    pub content_revision: u64,
    pub row_revision: u64,
    pub content_digest: String,
    pub tombstone_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judgment_revision: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lease {
    pub generation: u64,
    pub expires_at_ms: u64,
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
    pub lease_generation: u64,
    pub server_sequence: u64,
    pub source_versions: Vec<SourceVersion>,
    /// Current revision of each memo target of the run (D5). Required exactly
    /// when the spec names memo targets; absent from other authorities.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memo_targets: Vec<super::TargetRevision>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunSpec {
    #[serde(default)]
    pub locale: super::Locale,
    pub run_id: String,
    pub owner_id: String,
    pub kind: WorkflowKind,
    pub lease: Lease,
    pub scope: Scope,
    pub now_ms: u64,
    pub deadline_ms: u64,
    pub stop_at_ms: u64,
    pub input_ref: String,
    #[serde(default)]
    pub input_text: Option<String>,
    #[serde(default)]
    pub policies: Vec<PolicyInput>,
    #[serde(default)]
    pub records: Vec<Record>,
    #[serde(default)]
    pub audio_chunks: u8,
    #[serde(default)]
    pub include_vision: bool,
    /// Extract selected media for a Source index without requesting a memo draft.
    /// Existing Capture callers retain their final memo stage by default.
    #[serde(default, skip_serializing_if = "is_false")]
    pub analysis_only: bool,
    #[serde(default)]
    pub media: Option<MediaInputs>,
    /// Capture memo targets with the revision fixed when the run started
    /// (`memo-draft@2` base revision, D5). Without targets the ContextSet
    /// input ref is the only target and no user-edit revision is bound.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memo_targets: Vec<super::MemoTarget>,
    /// Requester-owned idempotency key of one Goal (A3). A new request or a
    /// recovery carrying the same key resumes the run bound to it through
    /// `request_redelivered`; it never opens a fresh budget, deadline, lease
    /// or W. A durable requester journal binds the key to one run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_key: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    AwaitingAuthority,
    AwaitingInputMeasurement,
    AwaitingReservation,
    InFlight,
    AwaitingHost,
    Completed,
    Partial,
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
    MeasureInput {
        id: String,
        task: Task,
        mode: InferenceMode,
        input_ref: String,
        request: Box<RequestIdentity>,
    },
    ReserveAttempts {
        id: String,
        attempts: u16,
        cloud_attempts: u16,
        permit_expires_at_ms: u64,
        intent: Box<ReservationIntent>,
    },
    InvokeSdk {
        id: String,
        input_verified: bool,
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
        request: Box<RequestIdentity>,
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
        #[serde(default)]
        reservation_id: String,
        #[serde(default)]
        disposition: ReservationDisposition,
    },
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReservationDisposition {
    VerifiedUnused,
    #[default]
    UnknownConsumption,
}
impl Effect {
    pub fn id(&self) -> &str {
        match self {
            Self::RefreshAuthority { id }
            | Self::MeasureInput { id, .. }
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
    InputMeasured {
        effect_id: String,
        measurements: Vec<super::InputMeasurement>,
    },
    InputMeasurementFailed {
        effect_id: String,
        error: SdkFailure,
        #[serde(default, skip_serializing_if = "is_false")]
        local_unavailable: bool,
    },
    EffectFailed {
        effect_id: String,
        error: HostFailure,
    },
    SdkCompleted {
        effect_id: String,
        provenance: Provenance,
        observed_local: u16,
        observed_cloud: u16,
        verified_unused: u16,
        finish_reason: FinishReason,
        output: serde_json::Value,
        request: Box<RequestIdentity>,
        observation: Box<InferenceObservation>,
    },
    SdkReturned {
        effect_id: String,
        provenance: Provenance,
        observed_local: u16,
        observed_cloud: u16,
        verified_unused: u16,
        finish_reason: FinishReason,
        raw_output: String,
        request: Box<RequestIdentity>,
        observation: Box<InferenceObservation>,
    },
    SdkTypedPlanReturnedV1 {
        effect_id: String,
        typed_object: Option<serde_json::Value>,
        typed_receipt: TypedPlanReceiptV1,
        request: Box<RequestIdentity>,
        observation: Box<InferenceObservation>,
    },
    /// Android PREFER/its cloud subset: the SDK source is observed, while
    /// dispatch/unused accounting is derived by Core, never supplied by a host.
    SdkTypedPlanReturnedV2 {
        effect_id: String,
        provenance: Provenance,
        typed_object: Option<serde_json::Value>,
        typed_receipt: TypedPlanReceiptV1,
        request: Box<RequestIdentity>,
        observation: Box<InferenceObservation>,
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
    PttQueryEdited {
        effect_id: String,
        query: String,
        #[serde(default)]
        register_with_server: bool,
        #[serde(default)]
        withhold: bool,
    },
    PttQueryRegistrationSettled {
        query_digest: String,
        withheld: bool,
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
    Cancel {},
    Tick {},
    RetryCleanup {},
    /// Continue remaining capture stages; never re-dispatch the failed stage.
    ContinuePartial {},
    ReconcileReservation {
        reservation_id: String,
        receipt_id: String,
        observed_local: u16,
        observed_cloud: u16,
        verified_unused: u16,
    },
    CleanupFinished {
        effect_id: String,
        success: bool,
    },
    /// The requester re-sent the request bound to the run's `requestKey`.
    /// Core resumes the existing run only when the whole bound identity
    /// matches; any difference is `InvalidState`. `configuration`, when
    /// present, is applied to `spec` exactly as `runtime_begin` does.
    RequestRedelivered {
        spec: Box<RunSpec>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        configuration: Option<Box<super::RuntimeConfiguration>>,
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
    InputRejected,
    Deadline,
    Unsupported,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingPttQuery {
    pub query_digest: String,
    pub prior_query_digest: Option<String>,
    pub withhold: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunState {
    pub spec: RunSpec,
    /// The current PTT query leaves the original run request and ASR record intact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ptt_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ptt_query_draft: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_ptt_query: Option<PendingPttQuery>,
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
    pub traces: Vec<InferenceTrace>,
    pub last_server_sequence: u64,
    pub reservations: Vec<ReservationRecord>,
    pub host_failures: Vec<HostFailureRecord>,
    /// Completed host I/O is durable even when its result cannot be published.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub host_completions: Vec<HostCompletionRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_host_effect_id: Option<String>,
    /// Original kind of `interrupted_host_effect_id`, so a restarted host can
    /// match its journaled outcome exactly (`loadOutcome(id, kind)`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_host_effect_kind: Option<RecoveryKind>,
    #[serde(default)]
    pub input_request: Option<Box<RequestIdentity>>,
    #[serde(default)]
    pub input_measurements: Vec<super::InputMeasurement>,
    /// A failed local tokenizer may narrow subsequent admission to cloud; it
    /// never supplies a fabricated local token count or authorizes generation.
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_input_unavailable: bool,
    /// Latest memo target revisions Core accepted (D5). A later authority
    /// below this value is a regression, not a new edit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memo_target_observed: Vec<super::TargetRevision>,
    /// Contract class of the latest classified inference failure or veto.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inference_error: Option<super::InferenceError>,
    /// SDK outcomes Core received for its InvokeSdk effects (A3): the one
    /// applied outcome, and at most one late outcome that arrived after
    /// cancellation, expiry or an UNKNOWN result. A late outcome is kept
    /// here and never applied; it changes no ledger count.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sdk_outcomes: Vec<SdkOutcomeRecord>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SdkOutcomeRecord {
    pub effect_id: String,
    /// SHA-256 of the received event JSON, so a redelivery is idempotent only
    /// when every field, including the bound request identity, is equal.
    pub event_sha256: String,
    pub applied: bool,
    pub observed_at_ms: u64,
    pub provenance: Provenance,
    pub observed_local: u16,
    pub observed_cloud: u16,
    pub verified_unused: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<SdkFailure>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub no_dispatch_verified: bool,
}
fn is_false(value: &bool) -> bool {
    !*value
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostFailure {
    Unavailable,
    PermissionDenied,
    Conflict,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostFailureRecord {
    pub effect_id: String,
    pub error: HostFailure,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCompletionRecord {
    pub effect_id: String,
    pub receipt_id: String,
    pub observed_at_ms: u64,
}
/// Constructed by Rust and echoed by the Shell. The host must bind its actual
/// request bytes/configuration and durable outbox to this identity before I/O.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestIdentity {
    pub run_id: String,
    pub effect_id: String,
    pub step_index: u16,
    pub lease_generation: u64,
    pub scope_digest: String,
    pub epoch: u64,
    pub source_versions: Vec<SourceVersion>,
    pub surface: Surface,
    pub sdk_version: String,
    pub model_profile: ModelProfile,
    pub transport_id: String,
    pub mode: InferenceMode,
    pub task: Task,
    pub dispatched_at_ms: u64,
    pub deadline_ms: u64,
    pub media: Option<MediaInputs>,
    pub reservation_id: String,
    pub payload: BoundPayload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_digest: Option<String>,
    pub envelope: InputEnvelope,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_api_unavailable: bool,
    /// Versioned task schema id; also inside the hashed payload content.
    /// Empty only in requests stored before schema ids existed.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schema_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<super::Locale>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<u64>,
    /// Memo target base revisions (D5); empty for other tasks.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub base_revisions: Vec<super::MemoTarget>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReservationRecord {
    pub id: String,
    pub receipt_id: Option<String>,
    pub maximum: u16,
    pub cloud_maximum: u16,
    pub reserved: u16,
    pub unknown: u16,
    pub observed_local: u16,
    pub observed_cloud: u16,
    pub verified_unused: u16,
    pub reconciliations: Vec<Reconciliation>,
    pub intent: ReservationIntent,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReservationIntent {
    pub run_id: String,
    pub owner_id: String,
    pub step_index: u16,
    pub task: Task,
    pub mode: InferenceMode,
    pub lease_generation: u64,
    pub scope_digest: String,
    pub epoch: u64,
    pub source_versions: Vec<SourceVersion>,
    pub sdk_version: String,
    pub surface: Surface,
    pub model_profile_id: String,
    pub model_config_digest: String,
    pub transport_id: String,
    pub payload_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_digest: Option<String>,
    pub media_sha256: Option<String>,
    pub deadline_ms: u64,
    pub envelope: InputEnvelope,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_api_unavailable: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reconciliation {
    pub receipt_id: String,
    pub observed_local: u16,
    pub observed_cloud: u16,
    pub verified_unused: u16,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceObservation {
    pub sdk_version: String,
    pub model_id: String,
    pub started_at_ms: u64,
    pub finished_at_ms: u64,
    pub usage: Option<TokenUsage>,
    pub trace_id: String,
    #[serde(default)]
    pub raw_sha256: Option<String>,
    #[serde(default)]
    pub returned_model_id: Option<String>,
    #[serde(default)]
    pub output_token_upper_bound: Option<OutputTokenUpperBound>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputMeasurementMethod {
    ChromePromptMeasureOutputUpper,
}
/// A tokenizer observation of returned text, not provider usage or a physical
/// generation cap. The Prompt API user-message measurement includes role overhead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputTokenUpperBound {
    pub method: OutputMeasurementMethod,
    pub raw_sha256: String,
    pub payload_sha256: String,
    pub model_config_digest: String,
    pub total_tokens: u64,
    pub started_at_ms: u64,
    pub finished_at_ms: u64,
    pub response_sha256: String,
}
/// Provider token categories are retained verbatim. No absent field is zero;
/// overlapping output/thinking categories must be reconciled before pricing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub thinking_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceTrace {
    pub request: TraceRequest,
    pub observation: Option<InferenceObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typed_plan_receipt_v1: Option<TypedPlanReceiptV1>,
    pub provenance: Provenance,
    pub observed_local: u16,
    pub observed_cloud: u16,
    pub verified_unused: u16,
    pub finish_reason: Option<FinishReason>,
    pub error: Option<SdkFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypedPlanReceiptV1 {
    pub typed_object_sha256: Option<String>,
    pub candidate_count: u32,
    pub sdk_finish: Option<i32>,
}
/// Request bodies belong to the host's protected outbox/evidence, addressed by
/// hash. Keeping each full prompt in cumulative core state would multiply size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraceRequest {
    pub run_id: String,
    pub effect_id: String,
    pub reservation_id: String,
    pub task: Task,
    pub mode: InferenceMode,
    pub lease_generation: u64,
    pub scope_digest: String,
    pub epoch: u64,
    pub sdk_version: String,
    pub model_profile_id: String,
    pub model_config_digest: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub typed_plan_v1: bool,
    pub payload_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_digest: Option<String>,
    pub dispatched_at_ms: u64,
    pub deadline_ms: u64,
    pub media: Option<MediaInputs>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schema_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<super::Locale>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub base_revisions: Vec<super::MemoTarget>,
}
impl From<&RequestIdentity> for TraceRequest {
    fn from(r: &RequestIdentity) -> Self {
        Self {
            run_id: r.run_id.clone(),
            effect_id: r.effect_id.clone(),
            reservation_id: r.reservation_id.clone(),
            task: r.task,
            mode: r.mode,
            lease_generation: r.lease_generation,
            scope_digest: r.scope_digest.clone(),
            epoch: r.epoch,
            sdk_version: r.sdk_version.clone(),
            model_profile_id: r.model_profile.id.clone(),
            model_config_digest: r.model_profile.config_digest.clone(),
            typed_plan_v1: super::request::is_typed_plan(r),
            payload_sha256: r.payload.sha256.clone(),
            query_digest: r.query_digest.clone(),
            dispatched_at_ms: r.dispatched_at_ms,
            deadline_ms: r.deadline_ms,
            media: r.media.clone(),
            schema_id: r.schema_id.clone(),
            locale: r.locale,
            source_revision: r.source_revision,
            base_revisions: r.base_revisions.clone(),
        }
    }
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
    pub can_continue: bool,
    pub can_cancel: bool,
    pub can_retry_cleanup: bool,
    pub can_reconcile: bool,
    pub current_task: Option<Task>,
    pub processed_steps: u16,
    pub total_steps: u16,
    pub ledger: Ledger,
    /// Publishable content is unavailable until the final Store commit ACK.
    pub artifact: Option<RuntimeArtifact>,
    pub verified_at_ms: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeResult {
    pub state: RunState,
    pub effect: Option<Effect>,
    pub view: RuntimeView,
    /// Already dispatched, non-pending effects whose single journaled outcome
    /// Core still accepts. A host applies at most one stored outcome per entry;
    /// it never re-executes them. The current outbox is excluded (`effect`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovery_effects: Vec<RecoveryEffect>,
}
/// Kind of an effect whose late outcome may be re-applied after a restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryKind {
    ReserveAttempts,
    ReadTool,
    SearchSources,
    StoreOriginal,
    StoreContext,
    Synchronize,
    Export,
    CommitArtifact,
    /// An InvokeSdk interrupted by cancellation or expiry: its late outcome
    /// is recorded once in `sdkOutcomes` and never applied.
    InvokeSdk,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryEffect {
    pub effect_id: String,
    pub kind: RecoveryKind,
    pub accepted_event_types: Vec<String>,
}
