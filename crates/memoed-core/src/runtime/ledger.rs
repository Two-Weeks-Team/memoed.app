//! Durable-host attestations settle accounting only. They never authorize replay.
use super::{Authority, Reconciliation, ReservationIntent, ReservationRecord, RunState};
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
