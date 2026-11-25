//! ContextSet acquisition policy. OS clocks, permission observations and Store
//! receipts are host-attested inputs; this module performs no I/O or inference.
use crate::{
    CoreResult, ErrorCode, MAX_REVISION,
    runtime::{RecoveryEffect, RecoveryKind},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

// Finite local acquisition/recovery work, separate from all inference budgets.
const MAX_FRAME_REQUESTS: usize = 60;
const MAX_STOP_ATTEMPTS: usize = 5;
const MAX_STORE_ATTEMPTS: usize = 3;
const MAX_COLLECTION_COMMANDS: usize = 128;
const MAX_OMISSIONS: usize = 128;
const RESERVED_OMISSIONS: usize = 8;
/// Serialized ContextManifest bound. A StoreContext response carries the
/// manifest up to 12 times (three attempts in the outbox, `pending`, `effect`
/// and `effects`, each as an object and as exact JSON text) besides the state's
/// own copies, so this keeps every collection response inside the 4 MiB
/// transport (`review_collection_regressions::c9_*` measures the maximum).
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
/// Header fields: four ≤128-byte ids, revisions, timestamps and end reason.
const MANIFEST_HEADER_BYTES: usize = 1024;
/// One omission: ids ≤128/≤149 bytes, reason ≤64 bytes, a u64 and JSON keys.
const OMISSION_BYTES: usize = 448;
const MANDATORY_OMISSIONS: [&str; 5] = [
    "frame_outcome_unknown",
    "audio_without_samples",
    "gesture_interrupted",
    "after_observed_cutoff_overflow",
    "observed_cutoff_out_of_range",
];
/// Every gate end reason the Core records (`state.reason`, manifest
/// `endReason`). The capture contract schema must list exactly these.
pub const COLLECTION_END_REASONS: [&str; 22] = [
    "released",
    "cancelled",
    "locked",
    "sleep",
    "input_lost",
    "key_up_lost",
    "device_disconnected",
    "device_error",
    "permission_changed",
    "inputs_unavailable",
    "start_failed",
    "stop_at",
    "duration_cap",
    "image_count_cap",
    "image_bytes_cap",
    "member_bytes_cap",
    "audio_chunk_cap",
    "event_count_cap",
    "manifest_size_cap",
    "command_count_cap",
    "crash_recovery",
    "stop_failed",
];
/// Every omission reason the Core records. The schema must list exactly these.
pub const COLLECTION_OMISSION_REASONS: [&str; 22] = [
    "outside_acquisition_interval",
    "received_after_store_sealed",
    "input_before_acquisition",
    "input_after_acquisition",
    "gesture_outside_acquisition",
    "gesture_interrupted",
    "frame_outcome_unknown",
    "audio_without_samples",
    "frame_failed",
    "empty_region_selection",
    "capture_already_pending",
    "image_storage_exceeded",
    "member_storage_exceeded",
    "audio_chunk_cap",
    "manifest_size_exceeded",
    "host_unavailable",
    "host_permission_denied",
    "host_conflict",
    "host_unknown",
    "after_observed_cutoff",
    "after_observed_cutoff_overflow",
    "observed_cutoff_out_of_range",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionSpec {
    pub run_id: String,
    pub owner_id: String,
    pub clock_domain: String,
    pub pressed_at_ms: u64,
    pub stop_at_ms: u64,
    pub scope_digest: String,
    pub permission_epoch: u64,
    pub targets: Vec<String>,
    pub audio_allowed: bool,
    pub images_allowed: bool,
    pub events_allowed: bool,
    /// A host Store's bound on the summed bytes of every admitted audio and
    /// image member. A member that would exceed it is omitted and closes the
    /// gate, so the events and the members already admitted are still saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_bytes_limit: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureAuthority {
    pub owner_id: String,
    pub scope_digest: String,
    pub permission_epoch: u64,
    pub targets: Vec<String>,
    pub audio_allowed: bool,
    pub images_allowed: bool,
    pub events_allowed: bool,
    pub observed_at_ms: u64,
    pub revoked: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollectionPhase {
    Arming,
    Active,
    AcquisitionEnded,
    Draining,
    Finalizing,
    Saved,
    SaveFailed,
    CleanupFailed,
    Dismissed,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CollectionEffect {
    StartAcquisition {
        id: String,
        context_id: String,
        clock_domain: String,
        gate_deadline_ms: u64,
        audio: bool,
        images: bool,
        events: bool,
        targets: Vec<String>,
        /// The spec's member byte limit, bound for the rest of the run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        member_bytes_limit: Option<u64>,
    },
    StopAcquisition {
        id: String,
        context_id: String,
        start_effect_id: String,
    },
    CaptureFrame {
        id: String,
        context_id: String,
        target_id: String,
        requested_at_ms: u64,
        region: Option<CaptureRegion>,
    },
    StoreContext {
        id: String,
        idempotency_key: String,
        manifest_sha256: String,
        /// Exact UTF-8 bytes to persist; do not reserialize the object in the host.
        manifest_json: String,
        manifest: Box<ContextManifest>,
    },
}
impl CollectionEffect {
    fn id(&self) -> &str {
        match self {
            Self::StartAcquisition { id, .. }
            | Self::StopAcquisition { id, .. }
            | Self::CaptureFrame { id, .. }
            | Self::StoreContext { id, .. } => id,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandStatus {
    Pending,
    Acknowledged,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionCommand {
    pub effect: CollectionEffect,
    pub status: CommandStatus,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionState {
    pub spec: CollectionSpec,
    /// Operational clock may change on restart. Acquisition anchors keep the
    /// original spec.clockDomain and are never rebased or relabelled.
    pub clock_domain: String,
    pub clock_now_ms: u64,
    pub revision: u64,
    pub last_now_ms: u64,
    pub phase: CollectionPhase,
    pub active_at_ms: Option<u64>,
    pub ended_at_ms: Option<u64>,
    pub ended_at_revision: Option<u64>,
    pub admissions: BTreeMap<String, u64>,
    pub reason: Option<String>,
    pub outbox: Vec<CollectionCommand>,
    pub pending: Option<CollectionEffect>,
    pub drain_deadline_ms: Option<u64>,
    pub images: Vec<CapturedImage>,
    pub audio: Vec<CapturedAsset>,
    pub omissions: Vec<CollectionOmission>,
    pub store_receipt: Option<String>,
    pub events: Vec<ObservedInput>,
    pub input_routing: InputRouting,
    pub gesture: Option<CaptureGesture>,
    pub cleanup_gesture: Option<CaptureGesture>,
    /// The OS observed the stop before the gate opened (a release or abort
    /// observed before activation). The OS start is still stopped, but the
    /// set is a no-collection cancel: it ends `dismissed` without a Store.
    #[serde(default, skip_serializing_if = "is_false")]
    pub no_collection: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionView {
    pub clock_domain: String,
    pub phase: CollectionPhase,
    pub collecting: bool,
    pub partial: bool,
    pub wake_at_ms: Option<u64>,
    pub omissions: Vec<CollectionOmission>,
    pub saved: bool,
    pub near_limit: bool,
    pub input_routing: InputRouting,
    pub cleanup_gesture: Option<CaptureGesture>,
    pub image_count: usize,
    pub audio_chunks: usize,
    pub cleanup_required: bool,
    pub can_retry_stop: bool,
    pub can_retry_save: bool,
    pub elapsed_ms: u64,
    pub hold_remaining_ms: u64,
    pub reason: Option<String>,
    pub missing_inputs: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CollectionResult {
    pub effect: Option<CollectionEffect>,
    pub state: CollectionState,
    pub view: CollectionView,
    pub effects: Vec<CollectionEffect>,
    #[serde(rename = "recoveryEffects", skip_serializing_if = "Vec::is_empty")]
    pub recovery_effects: Vec<RecoveryEffect>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CollectionEvent {
    // Empty struct variants so an internally tagged event without a payload
    // still rejects unknown fields (`{"type":"release","reason":…}`).
    Tick {},
    /// `observedAtMs` is the OS time of the key-up in the spec clock domain,
    /// when the host has it. The gate then closes at that instant instead of
    /// at the (later) processing time, so samples acquired after the actual
    /// release are judged late.
    /// Any JSON number is accepted so that a stop is never refused; a value
    /// that is not an integer in `[pressedAtMs, nowMs]` is discarded.
    Release {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        observed_at_ms: Option<serde_json::Number>,
    },
    Cancel {},
    EffectFailed {
        effect_id: String,
        error: crate::runtime::HostFailure,
    },
    SetRegionMode {
        enabled: bool,
    },
    InputObserved {
        input: ObservedInput,
    },
    RetrySave {},
    RetryStop {},
    Abort {
        reason: AcquisitionStop,
        /// OS time of the lock/sleep/loss/error notification, as for release.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        observed_at_ms: Option<serde_json::Number>,
    },
    RequestFrame {
        target_id: String,
    },
    FrameReceived {
        effect_id: String,
        asset: CapturedAsset,
    },
    AudioReceived {
        start_effect_id: String,
        asset: CapturedAsset,
    },
    CommandCompleted {
        effect_id: String,
        success: bool,
        receipt_id: String,
    },
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcquisitionStop {
    Cancelled,
    Locked,
    /// System sleep, kept distinct from a screen lock (plan G.1).
    Sleep,
    InputLost,
    KeyUpLost,
    DeviceDisconnected,
    /// A capture device or stream error that is not a disconnection.
    DeviceError,
}
impl AcquisitionStop {
    fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Locked => "locked",
            Self::Sleep => "sleep",
            Self::InputLost => "input_lost",
            Self::KeyUpLost => "key_up_lost",
            Self::DeviceDisconnected => "device_disconnected",
            Self::DeviceError => "device_error",
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcquisitionTiming {
    pub raw_clock_domain: String,
    pub raw_ticks: String,
    pub raw_unit: String,
    pub mapping_id: String,
    pub mapped_clock_domain: String,
    pub verified: bool,
    pub lower_ms: u64,
    pub upper_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapturedAsset {
    pub asset_id: String,
    pub handle: String,
    pub sha256: String,
    pub bytes: u64,
    pub mime_type: String,
    pub timing: AcquisitionTiming,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapturedImage {
    pub selection: Option<CaptureRegion>,
    pub request_id: String,
    pub target_id: String,
    pub requested_at_ms: u64,
    pub asset: CapturedAsset,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionOmission {
    pub observed_clock_domain: String,
    pub input_id: String,
    pub reason: String,
    pub observed_at_ms: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextManifest {
    pub context_id: String,
    pub owner_id: String,
    pub scope_digest: String,
    pub permission_epoch: u64,
    pub clock_domain: String,
    pub active_at_ms: u64,
    pub ended_at_ms: u64,
    pub ended_at_revision: u64,
    pub admissions: BTreeMap<String, u64>,
    pub end_reason: String,
    pub images: Vec<CapturedImage>,
    pub audio: Vec<CapturedAsset>,
    pub omissions: Vec<CollectionOmission>,
    pub events: Vec<ObservedInput>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputRouting {
    PassThrough,
    RegionSelection,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputAction {
    Down,
    Move,
    Up,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedInput {
    pub event_id: String,
    pub gesture_id: String,
    pub action: InputAction,
    pub routing: InputRouting,
    pub target_id: String,
    pub x: i64,
    pub y: i64,
    pub coordinate_space: String,
    pub timing: AcquisitionTiming,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureGesture {
    pub gesture_id: String,
    pub routing: InputRouting,
    pub target_id: String,
    pub coordinate_space: String,
    pub x: i64,
    pub y: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureRegion {
    pub x: i64,
    pub y: i64,
    pub width: u64,
    pub height: u64,
    pub coordinate_space: String,
}
fn is_false(value: &bool) -> bool {
    !*value
}
fn id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
/// Omission input ids are public identifiers: host ids (≤128) or Core effect
/// ids (`runId:revision`, ≤ 128 + 1 + 20). Never arbitrary text.
fn omission_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 149
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn validate_spec(s: &CollectionSpec) -> CoreResult<()> {
    if ![&s.run_id, &s.owner_id, &s.clock_domain, &s.scope_digest]
        .into_iter()
        .all(|v| id(v))
        || s.pressed_at_ms > MAX_REVISION.saturating_sub(121_000)
        || s.stop_at_ms > MAX_REVISION
        || s.stop_at_ms <= s.pressed_at_ms
        || s.permission_epoch == 0
        || s.permission_epoch > MAX_REVISION
        || s.targets.len() > 20
        || s.targets
            .iter()
            .enumerate()
            .any(|(i, t)| !id(t) || s.targets[..i].contains(t))
        || (s.images_allowed && s.targets.is_empty())
        || s.member_bytes_limit
            .is_some_and(|limit| limit == 0 || limit > MAX_REVISION)
    {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
impl CollectionState {
    fn effect_id(&self) -> String {
        format!("{}:{}", self.spec.run_id, self.revision)
    }
    fn push(&mut self, effect: CollectionEffect) {
        self.outbox.push(CollectionCommand {
            effect,
            status: CommandStatus::Pending,
        });
    }
    fn validate(&self) -> CoreResult<()> {
        validate_spec(&self.spec)?;
        if !id(&self.clock_domain)
            || self.clock_now_ms > MAX_REVISION
            || (self.clock_domain == self.spec.clock_domain
                && self.clock_now_ms != self.last_now_ms)
            || (matches!(
                self.phase,
                CollectionPhase::Arming | CollectionPhase::Active
            ) && self.clock_domain != self.spec.clock_domain)
            || self.revision == 0
            || self.revision >= MAX_REVISION
            || self.last_now_ms < self.spec.pressed_at_ms
            || self.last_now_ms > MAX_REVISION
            || self.outbox.len() > MAX_COLLECTION_COMMANDS
            || self.frame_requests() > MAX_FRAME_REQUESTS
            || self.stop_attempts() > MAX_STOP_ATTEMPTS
            || self.store_attempts() > MAX_STORE_ATTEMPTS
            || self.images.len() > 20
            || self.audio.len() > 12
            || self.omissions.len() > MAX_OMISSIONS
            || self.omissions.iter().any(|o| {
                !omission_id(&o.input_id)
                    || !id(&o.observed_clock_domain)
                    || o.reason.is_empty()
                    || o.reason.len() > 64
                    || !o
                        .reason
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b == b'_')
                    || o.observed_at_ms > MAX_REVISION
            })
            || self.image_bytes() > 100 * 1024 * 1024
            || self
                .spec
                .member_bytes_limit
                .is_some_and(|limit| self.member_bytes() > limit)
            || self
                .outbox
                .iter()
                .any(|c| !c.effect.id().starts_with(&format!("{}:", self.spec.run_id)))
            || self
                .active_at_ms
                .is_some_and(|a| a < self.spec.pressed_at_ms + 1000 || a > self.last_now_ms)
            || self
                .ended_at_ms
                .is_some_and(|e| self.active_at_ms.is_none_or(|a| e < a) || e > self.last_now_ms)
            || (self.phase == CollectionPhase::Arming
                && (self.active_at_ms.is_some() || !self.outbox.is_empty()))
            || (self.phase == CollectionPhase::Active
                && (self.active_at_ms.is_none() || self.ended_at_ms.is_some()))
            || (matches!(
                self.phase,
                CollectionPhase::AcquisitionEnded
                    | CollectionPhase::Draining
                    | CollectionPhase::Finalizing
                    | CollectionPhase::Saved
                    | CollectionPhase::SaveFailed
                    | CollectionPhase::CleanupFailed
            ) && self.ended_at_ms.is_none())
            || (self.phase == CollectionPhase::Saved
                && self.store_receipt.as_ref().is_none_or(|r| !id(r)))
            || self
                .images
                .iter()
                .any(|i| !self.asset_valid(&i.asset) || !self.spec.targets.contains(&i.target_id))
            || self.audio.iter().any(|a| !self.asset_valid(a))
        {
            return Err(ErrorCode::InvalidState.into());
        }
        if (self.phase == CollectionPhase::Draining) != self.drain_deadline_ms.is_some()
            || self.drain_deadline_ms.is_some_and(|d| d > MAX_REVISION)
        {
            return Err(ErrorCode::InvalidState.into());
        }
        // An open gate has no end reason; every closed phase has one the Core
        // can record. A restored state cannot smuggle an arbitrary reason into
        // the manifest or a re-close.
        let open = matches!(
            self.phase,
            CollectionPhase::Arming | CollectionPhase::Active
        );
        if self.reason.is_some() == open
            || self
                .reason
                .as_deref()
                .is_some_and(|r| !COLLECTION_END_REASONS.contains(&r))
        {
            return Err(ErrorCode::InvalidState.into());
        }
        if self.no_collection
            && (self.active_at_ms.is_none()
                || self.ended_at_ms != self.active_at_ms
                || !self.images.is_empty()
                || !self.audio.is_empty()
                || !self.events.is_empty()
                || matches!(
                    self.phase,
                    CollectionPhase::Arming
                        | CollectionPhase::Active
                        | CollectionPhase::Finalizing
                        | CollectionPhase::Saved
                        | CollectionPhase::SaveFailed
                )
                || self
                    .outbox
                    .iter()
                    .any(|c| matches!(c.effect, CollectionEffect::StoreContext { .. })))
        {
            return Err(ErrorCode::InvalidState.into());
        }
        let starts = self
            .outbox
            .iter()
            .filter_map(|c| match &c.effect {
                CollectionEffect::StartAcquisition { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        if starts.len() != usize::from(self.active_at_ms.is_some()) {
            return Err(ErrorCode::InvalidState.into());
        }
        for command in &self.outbox {
            let bound = match &command.effect {
                CollectionEffect::StartAcquisition {
                    context_id,
                    clock_domain,
                    gate_deadline_ms,
                    audio,
                    images,
                    events,
                    targets,
                    member_bytes_limit,
                    ..
                } => {
                    *context_id == self.spec.run_id
                        && *clock_domain == self.spec.clock_domain
                        && *audio == self.spec.audio_allowed
                        && *images == self.spec.images_allowed
                        && *events == self.spec.events_allowed
                        && *targets == self.spec.targets
                        && *member_bytes_limit == self.spec.member_bytes_limit
                        && self.active_at_ms.is_some_and(|a| {
                            *gate_deadline_ms == (a + 120_000).min(self.spec.stop_at_ms)
                        })
                }
                CollectionEffect::CaptureFrame {
                    context_id,
                    target_id,
                    requested_at_ms,
                    region,
                    ..
                } => {
                    *context_id == self.spec.run_id
                        && self.spec.images_allowed
                        && self.spec.targets.contains(target_id)
                        && self.active_at_ms.is_some_and(|a| *requested_at_ms >= a)
                        && *requested_at_ms <= self.last_now_ms
                        && region.as_ref().is_none_or(|r| {
                            id(&r.coordinate_space)
                                && r.width > 0
                                && r.height > 0
                                && r.width <= 2_000_000_000_000
                                && r.height <= 2_000_000_000_000
                                && r.x.unsigned_abs() <= 1_000_000_000_000
                                && r.y.unsigned_abs() <= 1_000_000_000_000
                        })
                }
                CollectionEffect::StopAcquisition {
                    context_id,
                    start_effect_id,
                    ..
                } => {
                    *context_id == self.spec.run_id
                        && starts.contains(&start_effect_id.as_str())
                        && self.ended_at_ms.is_some()
                }
                CollectionEffect::StoreContext { .. } => true,
            };
            if !bound {
                return Err(ErrorCode::InvalidState.into());
            }
        }
        for command in &self.outbox {
            let suffix = command
                .effect
                .id()
                .strip_prefix(&format!("{}:", self.spec.run_id));
            if suffix
                .and_then(|v| v.parse::<u64>().ok())
                .is_none_or(|r| r == 0 || r > self.revision)
            {
                return Err(ErrorCode::InvalidState.into());
            }
            if let CollectionEffect::StoreContext {
                manifest,
                manifest_sha256,
                manifest_json,
                idempotency_key,
                ..
            } = &command.effect
            {
                let bytes = serde_json::to_vec(manifest).map_err(|_| ErrorCode::InvalidState)?;
                let digest = Sha256::digest(&bytes)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                if bytes.as_slice() != manifest_json.as_bytes()
                    || digest != *manifest_sha256
                    || *idempotency_key != format!("{}:{}", self.spec.run_id, digest)
                    || manifest.context_id != self.spec.run_id
                    || manifest.owner_id != self.spec.owner_id
                    || manifest.scope_digest != self.spec.scope_digest
                    || manifest.permission_epoch != self.spec.permission_epoch
                    || manifest.clock_domain != self.spec.clock_domain
                    || Some(manifest.active_at_ms) != self.active_at_ms
                    || Some(manifest.ended_at_ms) != self.ended_at_ms
                    || Some(manifest.ended_at_revision) != self.ended_at_revision
                    || manifest.admissions != self.admissions
                    || manifest.images != self.images
                    || manifest.audio != self.audio
                    || manifest.events != self.events
                    || !self.omissions.starts_with(&manifest.omissions)
                {
                    return Err(ErrorCode::InvalidState.into());
                }
            }
        }
        if self.ended_at_ms.is_some() != self.ended_at_revision.is_some()
            || self
                .ended_at_revision
                .is_some_and(|r| r == 0 || r > self.revision)
            || self.admissions.len() != self.images.len() + self.audio.len() + self.events.len()
        {
            return Err(ErrorCode::InvalidState.into());
        }
        for key in self
            .images
            .iter()
            .map(|i| format!("asset:{}", i.asset.asset_id))
            .chain(self.audio.iter().map(|a| format!("asset:{}", a.asset_id)))
            .chain(self.events.iter().map(|e| format!("event:{}", e.event_id)))
        {
            if self
                .admissions
                .get(&key)
                .is_none_or(|r| *r == 0 || *r > self.revision)
            {
                return Err(ErrorCode::InvalidState.into());
            }
        }
        let pending = self
            .outbox
            .iter()
            .filter(|c| c.status == CommandStatus::Pending)
            .map(|c| c.effect.clone())
            .collect::<Vec<_>>();
        if pending.len() > 1 || self.pending != pending.first().cloned() {
            return Err(ErrorCode::InvalidState.into());
        }
        let assets = self
            .images
            .iter()
            .map(|i| &i.asset)
            .chain(self.audio.iter())
            .collect::<Vec<_>>();
        if assets
            .iter()
            .enumerate()
            .any(|(i, a)| assets[..i].iter().any(|b| a.asset_id == b.asset_id))
            || self.outbox.iter().enumerate().any(|(i, c)| {
                self.outbox[..i]
                    .iter()
                    .any(|b| b.effect.id() == c.effect.id())
            })
            || self.events.len() > 200
            || self.events.iter().enumerate().any(|(i, e)| {
                !self.input_valid(e) || self.events[..i].iter().any(|p| p.event_id == e.event_id)
            })
        {
            return Err(ErrorCode::InvalidState.into());
        }
        Ok(())
    }
    fn authority_matches(&self, a: &CaptureAuthority, now: u64) -> bool {
        !a.revoked
            && a.owner_id == self.spec.owner_id
            && a.scope_digest == self.spec.scope_digest
            && a.permission_epoch == self.spec.permission_epoch
            && a.observed_at_ms <= now
            && now - a.observed_at_ms <= 30_000
            && (!self.spec.audio_allowed || a.audio_allowed)
            && (!self.spec.images_allowed || a.images_allowed)
            && (!self.spec.events_allowed || a.events_allowed)
            && self.spec.targets.iter().all(|t| a.targets.contains(t))
    }
    fn close(&mut self, now: u64, reason: &str) {
        debug_assert!(COLLECTION_END_REASONS.contains(&reason), "{reason}");
        if !matches!(
            self.phase,
            CollectionPhase::Arming | CollectionPhase::Active
        ) {
            return;
        }
        self.reason = Some(reason.into());
        if let Some(g) = self.gesture.take() {
            self.omit(&g.gesture_id, "gesture_interrupted", self.clock_now_ms);
            self.cleanup_gesture = Some(g);
        }
        self.input_routing = InputRouting::PassThrough;
        if self.phase == CollectionPhase::Arming {
            self.phase = CollectionPhase::Dismissed;
            return;
        }
        if self.phase != CollectionPhase::Active {
            return;
        }
        self.phase = CollectionPhase::AcquisitionEnded;
        self.ended_at_ms = Some(now);
        self.ended_at_revision = Some(self.revision);
        let start = self
            .outbox
            .iter()
            .find_map(|c| {
                matches!(c.effect, CollectionEffect::StartAcquisition { .. })
                    .then(|| c.effect.id().to_owned())
            })
            .unwrap_or_default();
        for c in &mut self.outbox {
            if c.status == CommandStatus::Pending {
                c.status = CommandStatus::Unknown;
            }
        }
        if self.stop_attempts() >= MAX_STOP_ATTEMPTS {
            self.phase = CollectionPhase::CleanupFailed;
            return;
        }
        self.push(CollectionEffect::StopAcquisition {
            id: self.effect_id(),
            context_id: self.spec.run_id.clone(),
            start_effect_id: start,
        });
    }
    /// Closes the gate at an OS-observed stop time `t` (already checked to lie
    /// in `[pressedAtMs, now]`). A member admitted before this event whose
    /// interval ends after `t` was acquired after the actual stop: it is
    /// removed with an explicit `after_observed_cutoff` omission, so the
    /// result does not depend on whether it arrived before or after the stop
    /// event. The cutoff is `max(t, active)`. A stop observed before the
    /// 1-second threshold is a no-collection cancel: every member is removed
    /// and the set ends `dismissed` once the OS stop is acknowledged, without a
    /// Store.
    fn close_observed(&mut self, t: u64, reason: &str, now: u64) {
        let Some(active) = self
            .active_at_ms
            .filter(|_| self.phase == CollectionPhase::Active)
        else {
            self.close(t, reason);
            return;
        };
        let late_assets: Vec<String> = self
            .images
            .iter()
            .map(|i| &i.asset)
            .chain(self.audio.iter())
            .filter(|a| a.timing.upper_ms > t)
            .map(|a| a.asset_id.clone())
            .collect();
        let late_events: Vec<(String, String)> = self
            .events
            .iter()
            .filter(|e| e.timing.upper_ms > t)
            .map(|e| (e.event_id.clone(), e.gesture_id.clone()))
            .collect();
        self.images.retain(|i| i.asset.timing.upper_ms <= t);
        self.audio.retain(|a| a.timing.upper_ms <= t);
        self.events.retain(|e| e.timing.upper_ms <= t);
        let mut all_recorded = true;
        for asset in &late_assets {
            self.admissions.remove(&format!("asset:{asset}"));
            all_recorded &= self.omit(asset, "after_observed_cutoff", now);
        }
        for (event, gesture) in &late_events {
            self.admissions.remove(&format!("event:{event}"));
            all_recorded &= self.omit_once(gesture, "after_observed_cutoff", now);
        }
        if !all_recorded {
            // A full ordinary ledger still keeps one reserved record that
            // removals happened, so the Store can never look complete.
            self.omit("observed_cutoff", "after_observed_cutoff_overflow", now);
        }
        // Only a stop before the 1-second threshold is a no-collection cancel.
        // A later stop observed before a delayed activation keeps the empty
        // interval [active, active] and is stored like any other set.
        self.no_collection = t < self.spec.pressed_at_ms + 1000;
        self.close(t.max(active), reason);
    }
    fn frame_requests(&self) -> usize {
        self.outbox
            .iter()
            .filter(|c| matches!(c.effect, CollectionEffect::CaptureFrame { .. }))
            .count()
    }
    fn stop_attempts(&self) -> usize {
        self.outbox
            .iter()
            .filter(|c| matches!(c.effect, CollectionEffect::StopAcquisition { .. }))
            .count()
    }
    fn store_attempts(&self) -> usize {
        self.outbox
            .iter()
            .filter(|c| matches!(c.effect, CollectionEffect::StoreContext { .. }))
            .count()
    }
    fn image_bytes(&self) -> u64 {
        self.images
            .iter()
            .fold(0u64, |sum, i| sum.saturating_add(i.asset.bytes))
    }
    fn member_bytes(&self) -> u64 {
        self.audio
            .iter()
            .fold(self.image_bytes(), |sum, a| sum.saturating_add(a.bytes))
    }
    /// Whether admitting `bytes` more would pass the host's member bound.
    fn exceeds_member_limit(&self, bytes: u64) -> bool {
        self.spec
            .member_bytes_limit
            .is_some_and(|limit| bytes > limit.saturating_sub(self.member_bytes()))
    }
    fn member_limit_reached(&self) -> bool {
        self.spec.member_bytes_limit == Some(self.member_bytes())
    }
    fn contains_asset(&self, id: &str) -> bool {
        self.images.iter().any(|i| i.asset.asset_id == id)
            || self.audio.iter().any(|a| a.asset_id == id)
    }
    fn interval_valid(&self, t: &AcquisitionTiming) -> bool {
        t.verified
            && t.mapped_clock_domain == self.spec.clock_domain
            && t.lower_ms <= t.upper_ms
            && t.upper_ms <= self.last_now_ms
            && self.active_at_ms.is_some_and(|a| t.lower_ms >= a)
            && self.ended_at_ms.is_none_or(|end| t.upper_ms < end)
    }
    fn retained_interval_valid(&self, key: &str, t: &AcquisitionTiming) -> bool {
        self.interval_valid(t)
            || (self.ended_at_ms == Some(t.upper_ms)
                && t.verified
                && t.mapped_clock_domain == self.spec.clock_domain
                && t.lower_ms <= t.upper_ms
                && self.active_at_ms.is_some_and(|start| t.lower_ms >= start)
                && self
                    .admissions
                    .get(key)
                    .is_some_and(|r| self.ended_at_revision.is_some_and(|end| *r <= end)))
    }
    fn asset_valid(&self, a: &CapturedAsset) -> bool {
        id(&a.asset_id)
            && id(&a.handle)
            && a.bytes > 0
            && a.bytes <= MAX_REVISION
            && a.sha256.len() == 64
            && a.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            && id(&a.timing.raw_clock_domain)
            && id(&a.timing.mapping_id)
            && matches!(a.timing.raw_unit.as_str(), "ns" | "us" | "ms" | "ticks")
            && !a.timing.raw_ticks.is_empty()
            && a.timing.raw_ticks.len() <= 32
            && a.timing.raw_ticks.bytes().all(|b| b.is_ascii_digit())
            && self.retained_interval_valid(&format!("asset:{}", a.asset_id), &a.timing)
    }
    /// Mandatory coverage omissions keep reserved ledger slots. Per run there is
    /// at most one interrupted gesture, one missing-audio note, one unknown
    /// frame (frames are requested only while no command is pending), one
    /// discarded observed stop time and one observed-cutoff overflow note (the
    /// gate closes once), so the 8-slot reserve cannot be exhausted by them;
    /// ordinary omissions stop earlier.
    /// Returns whether the omission was recorded (an ordinary one is dropped
    /// once the unreserved part of the ledger is full).
    fn omit(&mut self, input: &str, reason: &str, now: u64) -> bool {
        debug_assert!(COLLECTION_OMISSION_REASONS.contains(&reason), "{reason}");
        let mandatory = MANDATORY_OMISSIONS.contains(&reason);
        let limit = if mandatory {
            MAX_OMISSIONS
        } else {
            MAX_OMISSIONS - RESERVED_OMISSIONS
        };
        let recorded = self.omissions.len() < limit;
        if recorded {
            self.omissions.push(CollectionOmission {
                observed_clock_domain: self.clock_domain.clone(),
                input_id: input.into(),
                reason: reason.into(),
                observed_at_ms: now,
            });
        }
        recorded
    }
    /// Whether admitting `extra` serialized bytes keeps the manifest bound, with
    /// every omission slot counted at its maximum size.
    fn manifest_fits(&self, extra: usize) -> bool {
        let core = serde_json::to_vec(&(&self.admissions, &self.images, &self.audio, &self.events))
            .map_or(usize::MAX, |v| v.len());
        core.saturating_add(extra)
            .saturating_add(MANIFEST_HEADER_BYTES)
            .saturating_add(MAX_OMISSIONS * OMISSION_BYTES)
            <= MAX_MANIFEST_BYTES
    }
    fn admission_bytes<T: Serialize>(item: &T, key: &str) -> usize {
        serde_json::to_vec(item).map_or(usize::MAX, |v| v.len()) + key.len() + 32
    }
    /// Records an omission for an input id only once per reason, so repeated
    /// moves of one ignored gesture cannot fill the ledger.
    /// Returns false only when a new omission could not be recorded.
    fn omit_once(&mut self, input: &str, reason: &str, now: u64) -> bool {
        self.omissions
            .iter()
            .any(|o| o.input_id == input && o.reason == reason)
            || self.omit(input, reason, now)
    }
    fn input_valid(&self, input: &ObservedInput) -> bool {
        id(&input.event_id)
            && id(&input.gesture_id)
            && self.spec.targets.contains(&input.target_id)
            && id(&input.coordinate_space)
            && input.x.unsigned_abs() <= 1_000_000_000_000
            && input.y.unsigned_abs() <= 1_000_000_000_000
            && self.retained_interval_valid(&format!("event:{}", input.event_id), &input.timing)
            && id(&input.timing.raw_clock_domain)
            && id(&input.timing.mapping_id)
            && matches!(input.timing.raw_unit.as_str(), "ns" | "us" | "ms" | "ticks")
            && !input.timing.raw_ticks.is_empty()
            && input.timing.raw_ticks.len() <= 32
            && input.timing.raw_ticks.bytes().all(|b| b.is_ascii_digit())
    }
    /// A sample inside the original interval that arrives after the Store
    /// manifest was sealed is not admitted (the sealed intent never changes),
    /// but it is not mislabelled as outside the acquisition interval.
    fn late_sample_reason(&self, timing: &AcquisitionTiming) -> &'static str {
        if matches!(
            self.phase,
            CollectionPhase::Finalizing | CollectionPhase::Saved | CollectionPhase::SaveFailed
        ) && self.interval_valid(timing)
        {
            "received_after_store_sealed"
        } else {
            "outside_acquisition_interval"
        }
    }
    fn unresolved_frames(&self) -> bool {
        self.outbox.iter().any(|c| {
            matches!(c.effect, CollectionEffect::CaptureFrame { .. })
                && c.status == CommandStatus::Unknown
        })
    }
    fn store(&mut self) -> CoreResult<()> {
        if self.no_collection {
            self.drain_deadline_ms = None;
            self.phase = CollectionPhase::Dismissed;
            return Ok(());
        }
        if !self
            .outbox
            .iter()
            .any(|c| matches!(c.effect, CollectionEffect::StoreContext { .. }))
            && self.spec.audio_allowed
            && self.audio.is_empty()
            && self
                .ended_at_ms
                .zip(self.active_at_ms)
                .is_some_and(|(end, start)| end > start)
        {
            self.omit("microphone", "audio_without_samples", self.clock_now_ms);
        }
        for i in 0..self.outbox.len() {
            if self.outbox[i].status == CommandStatus::Unknown
                && matches!(self.outbox[i].effect, CollectionEffect::CaptureFrame { .. })
            {
                let id = self.outbox[i].effect.id().to_owned();
                if !self.omissions.iter().any(|o| o.input_id == id) {
                    self.omit(&id, "frame_outcome_unknown", self.clock_now_ms);
                }
            }
        }
        let manifest = if let Some(m) = self.outbox.iter().find_map(|c| match &c.effect {
            CollectionEffect::StoreContext { manifest, .. } => Some(manifest.as_ref().clone()),
            _ => None,
        }) {
            m
        } else {
            ContextManifest {
                context_id: self.spec.run_id.clone(),
                owner_id: self.spec.owner_id.clone(),
                scope_digest: self.spec.scope_digest.clone(),
                permission_epoch: self.spec.permission_epoch,
                clock_domain: self.spec.clock_domain.clone(),
                active_at_ms: self.active_at_ms.ok_or(ErrorCode::InvalidState)?,
                ended_at_ms: self.ended_at_ms.ok_or(ErrorCode::InvalidState)?,
                ended_at_revision: self.ended_at_revision.ok_or(ErrorCode::InvalidState)?,
                admissions: self.admissions.clone(),
                end_reason: self.reason.clone().unwrap_or_default(),
                images: self.images.clone(),
                audio: self.audio.clone(),
                omissions: self.omissions.clone(),
                events: self.events.clone(),
            }
        };
        let bytes = serde_json::to_vec(&manifest).map_err(|_| ErrorCode::InternalError)?;
        let digest = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        self.push(CollectionEffect::StoreContext {
            id: self.effect_id(),
            idempotency_key: format!("{}:{}", self.spec.run_id, digest),
            manifest_sha256: digest,
            manifest_json: String::from_utf8(bytes).map_err(|_| ErrorCode::InternalError)?,
            manifest: Box::new(manifest),
        });
        self.drain_deadline_ms = None;
        self.phase = CollectionPhase::Finalizing;
        Ok(())
    }
    fn finish(mut self) -> CollectionResult {
        let collecting = self.phase == CollectionPhase::Active;
        let mut missing_inputs = vec![];
        if !self.spec.audio_allowed {
            missing_inputs.push("microphone_unavailable".into());
        }
        if !self.spec.images_allowed {
            missing_inputs.push("screen_unavailable".into());
        }
        if !self.spec.events_allowed {
            missing_inputs.push("input_events_unavailable".into());
        }
        let view = CollectionView {
            clock_domain: self.clock_domain.clone(),
            phase: self.phase,
            collecting,
            partial: !self.omissions.is_empty() || !missing_inputs.is_empty(),
            wake_at_ms: match self.phase {
                CollectionPhase::Arming => {
                    Some((self.spec.pressed_at_ms + 1000).min(self.spec.stop_at_ms))
                }
                CollectionPhase::Draining => self.drain_deadline_ms,
                CollectionPhase::Active => self
                    .active_at_ms
                    .map(|a| (a + 120_000).min(self.spec.stop_at_ms)),
                _ => None,
            },
            omissions: self.omissions.clone(),
            saved: self.phase == CollectionPhase::Saved,
            near_limit: self.images.len() >= 18
                || self.frame_requests() >= 54
                || self.image_bytes() >= 90 * 1024 * 1024
                || self.spec.member_bytes_limit.is_some_and(|limit| {
                    u128::from(self.member_bytes()) * 10 >= u128::from(limit) * 9
                })
                || self.events.len() >= 180
                || self
                    .active_at_ms
                    .is_some_and(|a| self.last_now_ms.saturating_sub(a) >= 110_000),
            input_routing: self.input_routing,
            cleanup_gesture: self.cleanup_gesture.clone(),
            image_count: self.images.len(),
            audio_chunks: self.audio.len(),
            can_retry_save: self.phase == CollectionPhase::SaveFailed
                && self.store_attempts() < MAX_STORE_ATTEMPTS,
            can_retry_stop: self.phase == CollectionPhase::CleanupFailed
                && self.stop_attempts() < MAX_STOP_ATTEMPTS,
            cleanup_required: matches!(
                self.phase,
                CollectionPhase::AcquisitionEnded | CollectionPhase::CleanupFailed
            ),
            elapsed_ms: self.active_at_ms.map_or(0, |a| {
                self.ended_at_ms
                    .unwrap_or(self.last_now_ms)
                    .saturating_sub(a)
            }),
            hold_remaining_ms: if self.phase == CollectionPhase::Arming {
                (self.spec.pressed_at_ms + 1000).saturating_sub(self.last_now_ms)
            } else {
                0
            },
            reason: if self.phase == CollectionPhase::Draining {
                Some("awaiting_frame_outcomes".into())
            } else if self.phase == CollectionPhase::SaveFailed
                && self.store_attempts() >= MAX_STORE_ATTEMPTS
            {
                Some("save_retry_budget_exhausted".into())
            } else if self.phase == CollectionPhase::CleanupFailed
                && self.stop_attempts() >= MAX_STOP_ATTEMPTS
            {
                Some("stop_retry_budget_exhausted".into())
            } else {
                self.reason.clone()
            },
            missing_inputs,
        };
        let effects: Vec<CollectionEffect> = self
            .outbox
            .iter()
            .filter(|c| c.status == CommandStatus::Pending)
            .map(|c| c.effect.clone())
            .collect();
        self.pending = effects.first().cloned();
        let recovery_effects = if matches!(
            self.phase,
            CollectionPhase::Finalizing | CollectionPhase::SaveFailed
        ) {
            self.outbox
                .iter()
                .filter(|c| {
                    c.status == CommandStatus::Unknown
                        && matches!(c.effect, CollectionEffect::StoreContext { .. })
                })
                .map(|c| RecoveryEffect {
                    effect_id: c.effect.id().into(),
                    kind: RecoveryKind::StoreContext,
                    accepted_event_types: vec!["command_completed".into()],
                })
                .collect()
        } else {
            Vec::new()
        };
        CollectionResult {
            effect: self.pending.clone(),
            state: self,
            view,
            effects,
            recovery_effects,
        }
    }
}
pub fn begin_collection(spec: CollectionSpec, clock_domain: &str) -> CoreResult<CollectionResult> {
    validate_spec(&spec)?;
    if clock_domain != spec.clock_domain {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(CollectionState {
        clock_domain: clock_domain.into(),
        clock_now_ms: spec.pressed_at_ms,
        last_now_ms: spec.pressed_at_ms,
        spec,
        revision: 1,
        phase: CollectionPhase::Arming,
        active_at_ms: None,
        ended_at_ms: None,
        ended_at_revision: None,
        admissions: BTreeMap::new(),
        reason: None,
        outbox: vec![],
        pending: None,
        drain_deadline_ms: None,
        images: vec![],
        audio: vec![],
        omissions: vec![],
        store_receipt: None,
        events: vec![],
        input_routing: InputRouting::PassThrough,
        gesture: None,
        cleanup_gesture: None,
        no_collection: false,
    }
    .finish())
}
pub fn advance_collection(
    state: &CollectionState,
    expected_revision: u64,
    now: u64,
    clock_domain: &str,
    authority: &CaptureAuthority,
    event: CollectionEvent,
) -> CoreResult<CollectionResult> {
    state.validate()?;
    if expected_revision != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if now < state.clock_now_ms || now > MAX_REVISION || clock_domain != state.clock_domain {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut s = state.clone();
    s.revision += 1;
    s.clock_now_ms = now;
    if clock_domain == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    if s.phase == CollectionPhase::Draining
        && s.drain_deadline_ms.is_some_and(|deadline| now >= deadline)
    {
        s.store()?;
    }
    let open = matches!(s.phase, CollectionPhase::Arming | CollectionPhase::Active);
    // The automatic close this advance would apply before looking at the event:
    // the earliest of the reached deadlines and a permission change (observed
    // now). At the same instant a natural end (stop_at, then the cap) wins.
    let auto_close = if open {
        let cap = s.active_at_ms.map(|a| a + 120_000);
        [
            (now >= s.spec.stop_at_ms).then_some((s.spec.stop_at_ms, "stop_at")),
            cap.filter(|c| now >= *c).map(|c| (c, "duration_cap")),
            (!s.authority_matches(authority, now)).then_some((now, "permission_changed")),
        ]
        .into_iter()
        .flatten()
        .min_by_key(|(at, _)| *at)
    } else {
        None
    };
    // An OS-observed stop on an open gate. A time outside [pressedAtMs, now]
    // cannot be a real stop time; it is discarded (and recorded) and the stop
    // still closes the gate at `now`, exactly as without the field. A stop
    // event that arrives after the gate closed changes nothing.
    let observed_stop = match &event {
        CollectionEvent::Release {
            observed_at_ms: Some(t),
        } if open => Some((t.as_u64(), "released")),
        CollectionEvent::Abort {
            reason,
            observed_at_ms: Some(t),
        } if open => Some((t.as_u64(), reason.as_str())),
        _ => None,
    }
    .and_then(|(t, reason)| {
        // Negative, fractional or out-of-range numbers are not stop times.
        let valid = t.filter(|t| *t >= s.spec.pressed_at_ms && *t <= now);
        if valid.is_none() {
            s.omit("observed_at_ms", "observed_cutoff_out_of_range", now);
        }
        valid.map(|t| (t, reason))
    });
    match (observed_stop, auto_close) {
        // The earliest close wins; at the same instant the observed stop does.
        (Some((t, reason)), auto) if auto.is_none_or(|(at, _)| t <= at) => {
            s.close_observed(t, reason, now)
        }
        (_, Some((at, reason))) => s.close(at, reason),
        _ => {}
    }
    if matches!(
        state.phase,
        CollectionPhase::Arming | CollectionPhase::Active
    ) && !matches!(s.phase, CollectionPhase::Arming | CollectionPhase::Active)
        && matches!(
            event,
            CollectionEvent::RequestFrame { .. } | CollectionEvent::SetRegionMode { .. }
        )
    {
        return Ok(s.finish());
    }
    let event = match event {
        CollectionEvent::Cancel {} => CollectionEvent::Abort {
            reason: AcquisitionStop::Cancelled,
            observed_at_ms: None,
        },
        CollectionEvent::EffectFailed { effect_id, error } => {
            if !omission_id(&effect_id) {
                return Err(ErrorCode::InvalidField.into());
            }
            // A failed Stop/Store attempt loses no collected data (phase and
            // retry state record it), and after the manifest is sealed a late
            // failure cannot make the saved set partial.
            let data_command = s.outbox.iter().any(|c| {
                c.effect.id() == effect_id
                    && c.status != CommandStatus::Acknowledged
                    && matches!(
                        c.effect,
                        CollectionEffect::StartAcquisition { .. }
                            | CollectionEffect::CaptureFrame { .. }
                    )
            });
            let sealed = matches!(
                s.phase,
                CollectionPhase::Finalizing | CollectionPhase::Saved | CollectionPhase::SaveFailed
            );
            if data_command && !sealed {
                s.omit(
                    &effect_id,
                    match error {
                        crate::runtime::HostFailure::Unavailable => "host_unavailable",
                        crate::runtime::HostFailure::PermissionDenied => "host_permission_denied",
                        crate::runtime::HostFailure::Conflict => "host_conflict",
                        crate::runtime::HostFailure::Unknown => "host_unknown",
                    },
                    now,
                );
            }
            CollectionEvent::CommandCompleted {
                effect_id,
                success: false,
                receipt_id: String::new(),
            }
        }
        event => event,
    };
    match event {
        // A stop without a usable observed time closes at the processing time.
        // On a closed gate a late duplicate stop is a no-op (`_` below).
        CollectionEvent::Release { .. }
            if matches!(s.phase, CollectionPhase::Arming | CollectionPhase::Active) =>
        {
            s.close(now, "released")
        }
        CollectionEvent::Abort { reason, .. }
            if matches!(s.phase, CollectionPhase::Arming | CollectionPhase::Active) =>
        {
            s.close(now, reason.as_str())
        }
        CollectionEvent::Tick {}
            if s.phase == CollectionPhase::Arming && now >= s.spec.pressed_at_ms + 1000 =>
        {
            if !(s.spec.audio_allowed || s.spec.images_allowed || s.spec.events_allowed) {
                s.close(now, "inputs_unavailable");
            } else {
                s.active_at_ms = Some(now);
                s.phase = CollectionPhase::Active;
                s.push(CollectionEffect::StartAcquisition {
                    id: s.effect_id(),
                    context_id: s.spec.run_id.clone(),
                    clock_domain: s.spec.clock_domain.clone(),
                    gate_deadline_ms: (now + 120_000).min(s.spec.stop_at_ms),
                    audio: s.spec.audio_allowed,
                    images: s.spec.images_allowed,
                    events: s.spec.events_allowed,
                    targets: s.spec.targets.clone(),
                    member_bytes_limit: s.spec.member_bytes_limit,
                });
            }
        }
        CollectionEvent::SetRegionMode { enabled } => {
            if s.phase != CollectionPhase::Active
                || s.gesture.is_some()
                || s.cleanup_gesture.is_some()
                || !s.spec.events_allowed
                || !s.spec.images_allowed
            {
                return Err(ErrorCode::InvalidState.into());
            }
            s.input_routing = if enabled {
                InputRouting::RegionSelection
            } else {
                InputRouting::PassThrough
            };
        }
        CollectionEvent::InputObserved { input } => {
            // Identifiers can be kept as omission ids, so they are checked even
            // when the input itself is not admitted.
            if !id(&input.event_id) || !id(&input.gesture_id) {
                return Err(ErrorCode::InvalidField.into());
            }
            if s.phase != CollectionPhase::Active {
                if s.cleanup_gesture
                    .as_ref()
                    .is_some_and(|g| g.gesture_id == input.gesture_id && g.routing == input.routing)
                    && input.action == InputAction::Up
                {
                    s.cleanup_gesture = None;
                } else {
                    // Not admitted; one note per gesture, never its coordinates.
                    let reason = if s.phase == CollectionPhase::Arming {
                        "input_before_acquisition"
                    } else {
                        "input_after_acquisition"
                    };
                    s.omit_once(&input.gesture_id, reason, now);
                }
            } else if s.gesture.is_none() && input.action != InputAction::Down {
                // The move/up of a gesture that began before activation (or was
                // otherwise not admitted) is omitted, not an error.
                if !s.spec.events_allowed || !s.input_valid(&input) {
                    return Err(ErrorCode::InvalidField.into());
                }
                s.omit_once(&input.gesture_id, "gesture_outside_acquisition", now);
            } else {
                if !s.spec.events_allowed
                    || !s.input_valid(&input)
                    || s.events.iter().any(|e| e.event_id == input.event_id)
                    || s.events.len() >= 200
                {
                    return Err(ErrorCode::InvalidField.into());
                }
                if input.action != InputAction::Move
                    && !s.manifest_fits(CollectionState::admission_bytes(
                        &input,
                        &format!("event:{}", input.event_id),
                    ))
                {
                    // Like the count caps, a full manifest ends acquisition;
                    // every admitted event is kept.
                    s.omit_once(&input.gesture_id, "manifest_size_exceeded", now);
                    let ends_current = input.action == InputAction::Up
                        && s.gesture.as_ref().is_some_and(|g| {
                            g.gesture_id == input.gesture_id
                                && g.routing == input.routing
                                && g.target_id == input.target_id
                                && g.coordinate_space == input.coordinate_space
                        });
                    let begins = input.action == InputAction::Down
                        && s.gesture.is_none()
                        && input.routing == s.input_routing;
                    if ends_current {
                        // The physical gesture is over; nothing remains to clean up.
                        s.gesture = None;
                    }
                    s.close(now, "manifest_size_cap");
                    if begins {
                        // Its up will still arrive and is consumed as cleanup.
                        s.cleanup_gesture = Some(CaptureGesture {
                            gesture_id: input.gesture_id.clone(),
                            routing: input.routing,
                            target_id: input.target_id.clone(),
                            coordinate_space: input.coordinate_space.clone(),
                            x: input.x,
                            y: input.y,
                        });
                    }
                    return Ok(s.finish());
                }
                match input.action {
                    InputAction::Down => {
                        if s.gesture.is_some() || input.routing != s.input_routing {
                            return Err(ErrorCode::InvalidState.into());
                        }
                        s.gesture = Some(CaptureGesture {
                            gesture_id: input.gesture_id.clone(),
                            routing: input.routing,
                            target_id: input.target_id.clone(),
                            coordinate_space: input.coordinate_space.clone(),
                            x: input.x,
                            y: input.y,
                        });
                    }
                    InputAction::Move | InputAction::Up => {
                        let g = s
                            .gesture
                            .clone()
                            .filter(|g| {
                                g.gesture_id == input.gesture_id
                                    && g.routing == input.routing
                                    && g.target_id == input.target_id
                                    && g.coordinate_space == input.coordinate_space
                            })
                            .ok_or(ErrorCode::InvalidState)?;
                        if input.action == InputAction::Up {
                            s.gesture = None;
                            if g.routing == InputRouting::RegionSelection {
                                s.input_routing = InputRouting::PassThrough;
                                let width = g.x.abs_diff(input.x);
                                let height = g.y.abs_diff(input.y);
                                if width == 0 || height == 0 {
                                    s.omit(&g.gesture_id, "empty_region_selection", now);
                                } else if s
                                    .outbox
                                    .iter()
                                    .any(|c| c.status == CommandStatus::Pending)
                                {
                                    s.omit(&g.gesture_id, "capture_already_pending", now);
                                } else {
                                    s.push(CollectionEffect::CaptureFrame {
                                        id: s.effect_id(),
                                        context_id: s.spec.run_id.clone(),
                                        target_id: g.target_id,
                                        requested_at_ms: now,
                                        region: Some(CaptureRegion {
                                            x: g.x.min(input.x),
                                            y: g.y.min(input.y),
                                            width,
                                            height,
                                            coordinate_space: g.coordinate_space,
                                        }),
                                    });
                                }
                            }
                        }
                    }
                }
                // Pointer moves only update the transient gesture display; they
                // are never persisted or counted (plan §13.3). Down/up remain.
                if input.action != InputAction::Move {
                    s.admissions
                        .insert(format!("event:{}", input.event_id), s.revision);
                    s.events.push(input);
                    if s.events.len() == 200 {
                        s.close(now, "event_count_cap");
                    }
                }
            }
        }
        CollectionEvent::RequestFrame { target_id } => {
            if s.phase != CollectionPhase::Active
                || s.frame_requests() >= MAX_FRAME_REQUESTS
                || !s.spec.images_allowed
                || !s.spec.targets.contains(&target_id)
                || s.outbox.iter().any(|c| c.status == CommandStatus::Pending)
            {
                return Err(ErrorCode::InvalidState.into());
            }
            s.push(CollectionEffect::CaptureFrame {
                id: s.effect_id(),
                context_id: s.spec.run_id.clone(),
                target_id,
                requested_at_ms: now,
                region: None,
            });
        }
        CollectionEvent::FrameReceived { effect_id, asset } => {
            if !id(&asset.asset_id) {
                return Err(ErrorCode::InvalidField.into());
            }
            let index = s
                .outbox
                .iter()
                .position(|c| c.effect.id() == effect_id && c.status != CommandStatus::Acknowledged)
                .ok_or(ErrorCode::InvalidState)?;
            let (target, requested, selection) = match &s.outbox[index].effect {
                CollectionEffect::CaptureFrame {
                    target_id,
                    requested_at_ms,
                    region,
                    ..
                } => (target_id.clone(), *requested_at_ms, region.clone()),
                _ => return Err(ErrorCode::InvalidState.into()),
            };
            s.outbox[index].status = CommandStatus::Acknowledged;
            if !matches!(
                s.phase,
                CollectionPhase::Active
                    | CollectionPhase::AcquisitionEnded
                    | CollectionPhase::Draining
            ) || !s.authority_matches(authority, now)
                || !s.interval_valid(&asset.timing)
                || asset.timing.lower_ms < requested
            {
                let reason = s.late_sample_reason(&asset.timing);
                s.omit(&asset.asset_id, reason, now);
            } else if !s.asset_valid(&asset)
                || !matches!(
                    asset.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/webp"
                )
                || s.contains_asset(&asset.asset_id)
            {
                return Err(ErrorCode::InvalidField.into());
            } else if !s.manifest_fits(CollectionState::admission_bytes(
                &CapturedImage {
                    selection: selection.clone(),
                    request_id: effect_id.clone(),
                    target_id: target.clone(),
                    requested_at_ms: requested,
                    asset: asset.clone(),
                },
                &format!("asset:{}", asset.asset_id),
            )) {
                s.omit(&asset.asset_id, "manifest_size_exceeded", now);
                s.close(now, "manifest_size_cap");
            } else if s.images.len() >= 20 || asset.bytes > 100 * 1024 * 1024 - s.image_bytes() {
                s.omit(&asset.asset_id, "image_storage_exceeded", now);
                s.close(now, "image_bytes_cap");
            } else if s.exceeds_member_limit(asset.bytes) {
                s.omit(&asset.asset_id, "member_storage_exceeded", now);
                s.close(now, "member_bytes_cap");
            } else {
                s.admissions
                    .insert(format!("asset:{}", asset.asset_id), s.revision);
                s.images.push(CapturedImage {
                    selection,
                    request_id: effect_id,
                    target_id: target,
                    requested_at_ms: requested,
                    asset,
                });
                if s.images.len() == 20 {
                    s.close(now, "image_count_cap");
                } else if s.image_bytes() == 100 * 1024 * 1024 {
                    s.close(now, "image_bytes_cap");
                } else if s.member_limit_reached() {
                    s.close(now, "member_bytes_cap");
                }
            }
        }
        CollectionEvent::AudioReceived {
            start_effect_id,
            asset,
        } => {
            if !id(&asset.asset_id) {
                return Err(ErrorCode::InvalidField.into());
            }
            if !s.spec.audio_allowed||!s.outbox.iter().any(|c|matches!(&c.effect,CollectionEffect::StartAcquisition{id,..} if id==&start_effect_id)) {return Err(ErrorCode::InvalidState.into());}
            if !matches!(
                s.phase,
                CollectionPhase::Active
                    | CollectionPhase::AcquisitionEnded
                    | CollectionPhase::Draining
            ) || !s.authority_matches(authority, now)
                || !s.interval_valid(&asset.timing)
            {
                let reason = s.late_sample_reason(&asset.timing);
                s.omit(&asset.asset_id, reason, now);
            } else if !s.asset_valid(&asset)
                || !matches!(asset.mime_type.as_str(), "audio/wav" | "audio/pcm")
                || asset.timing.upper_ms <= asset.timing.lower_ms
                || asset.timing.upper_ms - asset.timing.lower_ms > 10_000
                || s.contains_asset(&asset.asset_id)
                || s.audio.iter().any(|a| {
                    asset.timing.lower_ms < a.timing.upper_ms
                        && a.timing.lower_ms < asset.timing.upper_ms
                })
            {
                return Err(ErrorCode::InvalidField.into());
            } else if !s.manifest_fits(CollectionState::admission_bytes(
                &asset,
                &format!("asset:{}", asset.asset_id),
            )) {
                s.omit(&asset.asset_id, "manifest_size_exceeded", now);
                s.close(now, "manifest_size_cap");
            } else if s.audio.len() >= 12 {
                s.omit(&asset.asset_id, "audio_chunk_cap", now);
                s.close(now, "audio_chunk_cap");
            } else if s.exceeds_member_limit(asset.bytes) {
                s.omit(&asset.asset_id, "member_storage_exceeded", now);
                s.close(now, "member_bytes_cap");
            } else {
                s.admissions
                    .insert(format!("asset:{}", asset.asset_id), s.revision);
                s.audio.push(asset);
                s.audio.sort_by_key(|a| a.timing.lower_ms);
                if s.audio.len() == 12 {
                    s.close(now, "audio_chunk_cap");
                } else if s.member_limit_reached() {
                    s.close(now, "member_bytes_cap");
                }
            }
        }
        CollectionEvent::CommandCompleted {
            effect_id,
            success,
            receipt_id,
        } => {
            let Some(i) = s.outbox.iter().position(|c| {
                c.effect.id() == effect_id && c.status != CommandStatus::Acknowledged
            }) else {
                // A superseded idempotent store attempt may still report after
                // the ContextSet was saved; it changes nothing.
                if s.phase == CollectionPhase::Saved
                    && s.outbox.iter().any(|c| {
                        c.effect.id() == effect_id
                            && matches!(c.effect, CollectionEffect::StoreContext { .. })
                    })
                {
                    return Ok(s.finish());
                }
                return Err(ErrorCode::InvalidState.into());
            };
            let effect = s.outbox[i].effect.clone();
            s.outbox[i].status = CommandStatus::Acknowledged;
            match effect {
                CollectionEffect::StartAcquisition { .. } => {
                    if !success && s.phase == CollectionPhase::Active {
                        s.close(now, "start_failed");
                    }
                }
                CollectionEffect::StopAcquisition { .. } => {
                    // Another stop attempt already confirmed the end; a late
                    // outcome of a superseded attempt changes nothing.
                    if matches!(
                        s.phase,
                        CollectionPhase::Draining
                            | CollectionPhase::Finalizing
                            | CollectionPhase::Saved
                            | CollectionPhase::SaveFailed
                            | CollectionPhase::Dismissed
                    ) {
                        return Ok(s.finish());
                    }
                    if !matches!(
                        s.phase,
                        CollectionPhase::AcquisitionEnded | CollectionPhase::CleanupFailed
                    ) {
                        return Err(ErrorCode::InvalidState.into());
                    }
                    let newer_stop_outstanding = s.outbox[i + 1..].iter().any(|c| {
                        matches!(c.effect, CollectionEffect::StopAcquisition { .. })
                            && c.status != CommandStatus::Acknowledged
                    });
                    if !success && newer_stop_outstanding {
                        // An older attempt failing never abandons a newer stop.
                    } else if success {
                        for c in &mut s.outbox {
                            if c.status == CommandStatus::Pending {
                                c.status = CommandStatus::Unknown;
                            }
                        }
                        if s.unresolved_frames() {
                            s.phase = CollectionPhase::Draining;
                            s.drain_deadline_ms = Some(now.saturating_add(2000).min(MAX_REVISION));
                        } else {
                            s.store()?;
                        }
                    } else {
                        s.phase = CollectionPhase::CleanupFailed;
                    }
                }
                CollectionEffect::StoreContext { .. } => {
                    // Every attempt carries the same manifest and idempotency
                    // key. After restore an in-flight attempt is Unknown, so its
                    // late outcome is accepted in SaveFailed too.
                    if s.phase == CollectionPhase::Saved {
                        return Ok(s.finish());
                    }
                    if !matches!(
                        s.phase,
                        CollectionPhase::Finalizing | CollectionPhase::SaveFailed
                    ) {
                        return Err(ErrorCode::InvalidState.into());
                    }
                    if success {
                        if !id(&receipt_id) {
                            return Err(ErrorCode::InvalidField.into());
                        }
                        s.store_receipt = Some(receipt_id);
                        s.phase = CollectionPhase::Saved;
                        for c in &mut s.outbox {
                            if matches!(c.effect, CollectionEffect::StoreContext { .. }) {
                                c.status = CommandStatus::Acknowledged;
                            }
                        }
                    } else if !s.outbox.iter().any(|c| {
                        c.status == CommandStatus::Pending
                            && matches!(c.effect, CollectionEffect::StoreContext { .. })
                    }) {
                        // An older attempt failing never abandons a pending retry.
                        s.phase = CollectionPhase::SaveFailed;
                    }
                }
                CollectionEffect::CaptureFrame { .. } => {
                    if success {
                        return Err(ErrorCode::InvalidState.into());
                    }
                    // After the manifest is sealed a late frame failure cannot
                    // change the saved set (its outcome is already recorded).
                    if !matches!(
                        s.phase,
                        CollectionPhase::Finalizing
                            | CollectionPhase::Saved
                            | CollectionPhase::SaveFailed
                    ) {
                        s.omit(&effect_id, "frame_failed", now);
                    }
                    if s.frame_requests() >= MAX_FRAME_REQUESTS {
                        s.close(now, "command_count_cap");
                    }
                }
            }
        }
        CollectionEvent::RetrySave {}
            if s.phase == CollectionPhase::SaveFailed
                && s.store_attempts() < MAX_STORE_ATTEMPTS =>
        {
            s.store()?
        }
        CollectionEvent::RetryStop {}
            if s.phase == CollectionPhase::CleanupFailed
                && s.stop_attempts() < MAX_STOP_ATTEMPTS =>
        {
            s.phase = CollectionPhase::Active;
            s.ended_at_ms = None;
            let end = state.ended_at_ms.unwrap();
            s.close(end, state.reason.as_deref().unwrap_or("stop_failed"));
        }
        CollectionEvent::RetrySave {} | CollectionEvent::RetryStop {} => {
            return Err(ErrorCode::InvalidState.into());
        }
        _ => {}
    }
    if s.phase == CollectionPhase::Draining && !s.unresolved_frames() {
        s.store()?;
    }
    if s.phase == CollectionPhase::Active
        && s.frame_requests() >= MAX_FRAME_REQUESTS
        && !s.outbox.iter().any(|c| c.status == CommandStatus::Pending)
    {
        s.close(now, "command_count_cap");
    }
    Ok(s.finish())
}

pub fn restore_collection(
    state: &CollectionState,
    expected_revision: u64,
    now: u64,
    clock_domain: &str,
    authority: &CaptureAuthority,
) -> CoreResult<CollectionResult> {
    state.validate()?;
    if expected_revision != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if now > MAX_REVISION
        || !id(clock_domain)
        || (clock_domain == state.clock_domain && now < state.clock_now_ms)
        || (clock_domain == state.spec.clock_domain && now < state.last_now_ms)
    {
        return Err(ErrorCode::InvalidField.into());
    }
    let mut s = state.clone();
    s.revision += 1;
    s.clock_domain = clock_domain.into();
    s.clock_now_ms = now;
    if clock_domain == s.spec.clock_domain {
        s.last_now_ms = now;
    }
    match s.phase {
        CollectionPhase::Arming => s.close(state.last_now_ms, "crash_recovery"),
        CollectionPhase::Active => s.close(state.last_now_ms, "crash_recovery"),
        CollectionPhase::AcquisitionEnded | CollectionPhase::CleanupFailed => {
            let end = s.ended_at_ms.unwrap();
            s.phase = CollectionPhase::Active;
            s.ended_at_ms = None;
            s.close(end, state.reason.as_deref().unwrap_or("crash_recovery"));
        }
        CollectionPhase::Draining => {
            if clock_domain != state.clock_domain
                || s.drain_deadline_ms.is_some_and(|deadline| now >= deadline)
            {
                s.store()?;
            }
        }
        CollectionPhase::Finalizing => {
            for c in &mut s.outbox {
                if c.status == CommandStatus::Pending {
                    c.status = CommandStatus::Unknown;
                }
            }
            s.phase = CollectionPhase::SaveFailed;
        }
        _ => {}
    }
    // A recovered sensor operation is never restarted, even with fresh grants.
    let _ = authority;
    Ok(s.finish())
}

pub fn prepare_collection_effect(
    state: &CollectionState,
    expected_revision: u64,
    now: u64,
    clock_domain: &str,
    authority: &CaptureAuthority,
) -> CoreResult<CollectionResult> {
    state.validate()?;
    if expected_revision != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if now < state.clock_now_ms || now > MAX_REVISION || clock_domain != state.clock_domain {
        return Err(ErrorCode::InvalidField.into());
    }
    if state.phase == CollectionPhase::Draining
        && state
            .drain_deadline_ms
            .is_some_and(|deadline| now >= deadline)
    {
        return advance_collection(
            state,
            expected_revision,
            now,
            clock_domain,
            authority,
            CollectionEvent::Tick {},
        );
    }
    if matches!(
        state.phase,
        CollectionPhase::Arming | CollectionPhase::Active
    ) && (!state.authority_matches(authority, now)
        || now >= state.spec.stop_at_ms
        || state.active_at_ms.is_some_and(|a| now >= a + 120_000))
    {
        return advance_collection(
            state,
            expected_revision,
            now,
            clock_domain,
            authority,
            CollectionEvent::Tick {},
        );
    }
    Ok(state.clone().finish())
}
pub fn withhold_collection_view(state: &CollectionState) -> CoreResult<CollectionView> {
    state.validate()?;
    let mut view = state.clone().finish().view;
    // A sensor indicator remains visible while authority is checked. This is
    // not a claim that the OS stopped merely because a view was withheld.
    view.reason = Some("verifying_capture_authority".into());
    Ok(view)
}
