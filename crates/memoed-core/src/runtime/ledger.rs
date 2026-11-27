//! Durable-host attestations settle accounting only. They never authorize replay.
use super::{
    Authority, InferenceTrace, Provenance, Reconciliation, RequestIdentity, ReservationIntent,
    ReservationRecord, RunState, RuntimeEvent, SdkFailure, SdkOutcomeRecord, TraceRequest,
};
use crate::{CoreResult, ErrorCode};
impl RunState {
    pub(super) fn valid_reservations(&self) -> bool {
        let mut totals = [0_u32; 4];
        for (i, r) in self.reservations.iter().enumerate() {
            let counts = [
                r.reserved,
                r.unknown,
                r.observed_local,
                r.observed_cloud,
                r.verified_unused,
            ];
            if r.maximum == 0
                || r.maximum > 14
                || r.cloud_maximum > r.maximum
                || counts.into_iter().map(u32::from).sum::<u32>() != u32::from(r.maximum)
                || !r.id.starts_with(&format!("{}:", self.spec.run_id))
                || self.reservations[..i].iter().any(|p| p.id == r.id)
                || r.reconciliations.len() > 14
                || r.intent.run_id != self.spec.run_id
                || r.intent.owner_id != self.spec.owner_id
                || r.intent.scope_digest != self.spec.scope.digest
                || r.intent.epoch != self.spec.scope.epoch
                || r.intent.lease_generation != self.spec.lease.generation
                || r.intent.source_versions != self.spec.scope.source_versions
                || r.intent.step_index > self.step_index
                || r.intent.deadline_ms != self.deadline()
            {
                return false;
            }
            totals[0] += u32::from(r.reserved);
            totals[1] += u32::from(r.unknown);
            totals[2] += u32::from(r.observed_local);
            totals[3] += u32::from(r.observed_cloud);
        }
        totals
            == [
                u32::from(self.ledger.reserved),
                u32::from(self.ledger.unknown),
                u32::from(self.ledger.observed_local),
                u32::from(self.ledger.observed_cloud),
            ]
            && totals[2] + totals[3] == u32::from(self.ledger.committed)
    }
    pub(super) fn settle_reservation(&mut self, local: u16, cloud: u16, unused: u16) {
        if let Some(r) = self.reservations.iter_mut().find(|r| r.reserved > 0) {
            let observed = u32::from(local) + u32::from(cloud);
            if observed <= u32::from(r.reserved)
                && observed + u32::from(unused) <= u32::from(r.reserved)
            {
                r.observed_local += local;
                r.observed_cloud += cloud;
                r.verified_unused += unused;
                r.unknown += r.reserved - local - cloud - unused;
            } else {
                // Invalid host counts remain raw in trace; account conservatively.
                r.unknown += r.reserved;
            }
            r.reserved = 0;
        }
    }
    pub(super) fn new_reservation(
        &mut self,
        id: String,
        maximum: u16,
        cloud_maximum: u16,
        intent: ReservationIntent,
    ) {
        self.reservations.push(ReservationRecord {
            id,
            receipt_id: None,
            maximum,
            cloud_maximum,
            reserved: maximum,
            unknown: 0,
            observed_local: 0,
            observed_cloud: 0,
            verified_unused: 0,
            reconciliations: vec![],
            intent,
        });
    }
    pub(super) fn reconcile(
        &mut self,
        a: &Authority,
        id: &str,
        receipt: &str,
        counts: [u16; 3],
        now: u64,
    ) -> CoreResult<()> {
        let [local, cloud, unused] = counts;
        // Reconciliation is permitted after lease/deadline/cleanup, but only for
        // the same owner/scope. It changes no result, lease or permission state.
        if self.pending.is_some()
            || a.owner_id != self.spec.owner_id
            || a.scope_digest != self.spec.scope.digest
            || a.observed_at_ms > now
            || now - a.observed_at_ms > 30_000
            || receipt.is_empty()
            || receipt.len() > 128
            || !receipt
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            || self
                .reservations
                .iter()
                .any(|r| r.reconciliations.iter().any(|p| p.receipt_id == receipt))
        {
            return Err(ErrorCode::InvalidState.into());
        }
        let r = self
            .reservations
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(ErrorCode::InvalidState)?;
        let total = u32::from(local) + u32::from(cloud) + u32::from(unused);
        if total == 0 || total > u32::from(r.unknown) {
            return Err(ErrorCode::InvalidState.into());
        }
        // Cloud use beyond the reservation's cloud bound (e.g. an ONLY local
        // run) is still an observed fact. Record it, but never as success.
        let violation = u32::from(r.observed_cloud) + u32::from(cloud) > u32::from(r.cloud_maximum)
            || (cloud > 0 && !self.spec.scope.cloud_ai);
        r.unknown -= total as u16;
        r.observed_local += local;
        r.observed_cloud += cloud;
        r.verified_unused += unused;
        r.reconciliations.push(Reconciliation {
            receipt_id: receipt.into(),
            observed_local: local,
            observed_cloud: cloud,
            verified_unused: unused,
            observed_at_ms: now,
        });
        self.ledger.unknown -= total as u16;
        self.ledger.committed += local + cloud;
        self.ledger.observed_local += local;
        self.ledger.observed_cloud += cloud;
        if violation {
            self.reason = Some("unexpected_cloud_inference".into());
            if self.status == super::RunStatus::CleanupFailed {
                // Keep the failed cleanup retryable; its completion lands on
                // the violation instead of a success-looking terminal.
                self.terminal_after_cleanup = Some(super::RunStatus::PrivacyViolation);
            } else {
                self.status = super::RunStatus::PrivacyViolation;
            }
        }
        Ok(())
    }
}
/// How Core answers an SDK outcome whose effect is no longer the pending
/// InvokeSdk (A3).
pub(super) enum Redelivery {
    /// The same outcome was already recorded, or the host journal keeps it
    /// until the outbox is empty: return the recorded state unchanged.
    Unchanged,
    /// A late outcome after cancellation, expiry or an UNKNOWN result: keep
    /// it in `sdk_outcomes`, never apply it and never refund UNKNOWN.
    Late,
}
impl RunState {
    /// The exact intent Core reserves for `q` (`ReserveAttempts`).
    pub(super) fn intent_for(&self, q: &RequestIdentity) -> CoreResult<ReservationIntent> {
        Ok(ReservationIntent {
            run_id: q.run_id.clone(),
            owner_id: self.spec.owner_id.clone(),
            step_index: q.step_index,
            task: q.task,
            mode: q.mode,
            lease_generation: q.lease_generation,
            scope_digest: q.scope_digest.clone(),
            epoch: q.epoch,
            source_versions: q.source_versions.clone(),
            sdk_version: q.sdk_version.clone(),
            surface: q.surface,
            model_profile_id: q.model_profile.id.clone(),
            model_config_digest: q.model_profile.config_digest.clone(),
            transport_id: q.transport_id.clone(),
            payload_sha256: q.payload.sha256.clone(),
            query_digest: q.query_digest.clone(),
            media_sha256: super::request::media_digest(&q.media)?,
            deadline_ms: q.deadline_ms,
            envelope: q.envelope.clone(),
            local_api_unavailable: q.local_api_unavailable,
        })
    }
    /// Whole bound identity of a returned request against what Core
    /// dispatched: the trace (media, schema, mode, scope, epoch, locale,
    /// source/base revisions, payload, deadline), the reservation intent
    /// (source versions, transport, SDK, envelope) and the task's model
    /// profile. Any difference rejects the outcome.
    fn dispatched_identity_matches(&self, q: &RequestIdentity, trace: &InferenceTrace) -> bool {
        TraceRequest::from(q) == trace.request
            && self.intent_for(q).is_ok_and(|intent| {
                self.reservations
                    .iter()
                    .any(|r| r.id == q.reservation_id && r.intent == intent)
            })
            && self.spec.policies.iter().any(|p| {
                p.task == q.task
                    && p.model_profile.as_ref() == Some(&q.model_profile)
                    && p.transport_id == q.transport_id
                    && p.host.surface == q.surface
                    && p.host.sdk_version == q.sdk_version
                    && p.input == q.envelope
            })
    }
    /// Classify an SDK outcome for a non-pending effect. Only an effect Core
    /// dispatched and charged UNKNOWN (interrupted, or failed UNKNOWN) can
    /// gain one late outcome; a different redelivery of a definite outcome,
    /// a second late outcome or a foreign effect is `InvalidState`.
    pub(super) fn sdk_redelivery(
        &self,
        effect_id: &str,
        sha256: &str,
        request: Option<&RequestIdentity>,
    ) -> CoreResult<Redelivery> {
        let trace = self
            .traces
            .iter()
            .rev()
            .find(|t| t.request.effect_id == effect_id)
            .ok_or(ErrorCode::InvalidState)?;
        if request.is_some_and(|q| !self.dispatched_identity_matches(q, trace)) {
            return Err(ErrorCode::InvalidState.into());
        }
        let records = self
            .sdk_outcomes
            .iter()
            .filter(|o| o.effect_id == effect_id)
            .collect::<Vec<_>>();
        if records.iter().any(|o| o.event_sha256 == sha256) {
            return Ok(Redelivery::Unchanged);
        }
        if !charged_unknown(trace, &records) {
            return Err(ErrorCode::InvalidState.into());
        }
        // Recording now would bump the revision under a live outbox id. The
        // host journal keeps the outcome; Core records it once the outbox is
        // empty (`recovery_effects`).
        Ok(if self.pending.is_some() {
            Redelivery::Unchanged
        } else {
            Redelivery::Late
        })
    }
    /// Effects whose late outcome Core still records (`RecoveryKind::InvokeSdk`)
    /// and the event types a host may apply for each. A call interrupted by
    /// cancellation or expiry takes any outcome. A call closed by an applied
    /// UNKNOWN takes only a returned result: the UNKNOWN failure the host
    /// journaled itself is never offered again, so a recovery pump cannot loop
    /// on an outcome Core already holds.
    pub(super) fn late_sdk_effects(&self) -> Vec<(String, &'static [&'static str])> {
        if self.pending.is_some() {
            return vec![];
        }
        let mut out = Vec::<(String, &'static [&'static str])>::new();
        for t in &self.traces {
            let id = &t.request.effect_id;
            let records = self
                .sdk_outcomes
                .iter()
                .filter(|o| o.effect_id == *id)
                .collect::<Vec<_>>();
            if out.iter().any(|(o, _)| o == id) || !charged_unknown(t, &records) {
                continue;
            }
            out.push((
                id.clone(),
                if t.request.typed_plan_v1
                    && t.request.mode != super::InferenceMode::OnlyOnDevice
                    && records.is_empty()
                {
                    &["sdk_typed_plan_returned_v2", "sdk_failed"]
                } else if t.request.typed_plan_v1
                    && t.request.mode != super::InferenceMode::OnlyOnDevice
                {
                    &["sdk_typed_plan_returned_v2"]
                } else if t.request.typed_plan_v1 && records.is_empty() {
                    &["sdk_typed_plan_returned_v1", "sdk_failed"]
                } else if t.request.typed_plan_v1 {
                    &["sdk_typed_plan_returned_v1"]
                } else if records.is_empty() {
                    &["sdk_returned", "sdk_completed", "sdk_failed"]
                } else {
                    &["sdk_returned", "sdk_completed"]
                },
            ));
        }
        out
    }
    pub(super) fn record_sdk_outcome(
        &mut self,
        event: &RuntimeEvent,
        event_sha256: String,
        applied: bool,
        now: u64,
    ) -> CoreResult<()> {
        let record = match event {
            RuntimeEvent::SdkCompleted {
                effect_id,
                provenance,
                observed_local,
                observed_cloud,
                verified_unused,
                ..
            } => SdkOutcomeRecord {
                effect_id: effect_id.clone(),
                event_sha256,
                applied,
                observed_at_ms: now,
                provenance: *provenance,
                observed_local: *observed_local,
                observed_cloud: *observed_cloud,
                verified_unused: *verified_unused,
                error: None,
                no_dispatch_verified: false,
            },
            RuntimeEvent::SdkFailed {
                effect_id,
                error,
                no_dispatch_verified,
            } => SdkOutcomeRecord {
                effect_id: effect_id.clone(),
                event_sha256,
                applied,
                observed_at_ms: now,
                provenance: Provenance::Unknown,
                observed_local: 0,
                observed_cloud: 0,
                verified_unused: 0,
                error: Some(*error),
                no_dispatch_verified: *no_dispatch_verified,
            },
            _ => return Err(ErrorCode::InternalError.into()),
        };
        if self.sdk_outcomes.len() >= MAX_SDK_OUTCOMES {
            return Err(ErrorCode::InvalidState.into());
        }
        self.sdk_outcomes.push(record);
        Ok(())
    }
    /// One applied and at most one late outcome per dispatched effect.
    pub(super) fn valid_sdk_outcomes(&self) -> bool {
        self.sdk_outcomes.len() <= MAX_SDK_OUTCOMES
            && self.sdk_outcomes.iter().enumerate().all(|(i, o)| {
                o.event_sha256.len() == 64
                    && o.event_sha256.bytes().all(|b| b.is_ascii_hexdigit())
                    && o.observed_at_ms <= self.last_now_ms
                    && self
                        .traces
                        .iter()
                        .any(|t| t.request.effect_id == o.effect_id)
                    && !self.sdk_outcomes[..i].iter().any(|p| {
                        p.effect_id == o.effect_id
                            && (p.applied == o.applied || p.event_sha256 == o.event_sha256)
                    })
            })
    }
}
/// Fourteen dispatches, each with one applied and one late outcome.
const MAX_SDK_OUTCOMES: usize = 28;
/// Whether a dispatched call can still gain its one late outcome: it was
/// charged UNKNOWN, either interrupted with no outcome (`[]`) or closed by an
/// applied UNKNOWN failure that did not verify non-dispatch (`[applied]`).
fn charged_unknown(trace: &InferenceTrace, records: &[&SdkOutcomeRecord]) -> bool {
    match records {
        [] => {
            trace.observation.is_none()
                && trace.error == Some(SdkFailure::Unknown)
                && trace.verified_unused == 0
        }
        [applied] => {
            applied.applied
                && applied.error == Some(SdkFailure::Unknown)
                && !applied.no_dispatch_verified
        }
        _ => false,
    }
}
