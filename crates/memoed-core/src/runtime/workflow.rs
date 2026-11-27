//! Pure transitions; all effects remain data for the thin Shell.
use super::types::*;
use super::{
    InferenceError, InferenceErrorClass, InferenceMode, OmittedStep, OutputContext, PolicyStatus,
    ReadResult, RuntimeArtifact, Task, select_policy, validate_task_output,
};
use crate::{CoreResult, ErrorCode, MAX_REVISION, SourceRef, validate_dependencies};

fn field(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn effect_field(s: &str) -> bool {
    // A legal run ID may already occupy 128 bytes; Core appends ':' + u64.
    !s.is_empty()
        && s.len() <= 149
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn valid_number(v: u64) -> bool {
    v <= MAX_REVISION
}
fn content_matches(record: &crate::Record, versions: &[SourceVersion]) -> bool {
    record.content.as_ref().is_none_or(|content| {
        super::super::content::content_manifest(&record.original.kind, content).is_ok_and(
            |manifest| {
                versions.iter().any(|version| {
                    version.source_id == record.original.id
                        && version.content_revision == content.content_revision
                        && version.judgment_revision.unwrap_or(version.row_revision)
                            == record.revision
                        && version.content_digest == manifest.content_digest
                })
            },
        )
    })
}
fn observation_matches(
    r: &RequestIdentity,
    o: &InferenceObservation,
    p: Provenance,
    now: u64,
) -> bool {
    let model = match p {
        Provenance::OnDevice => r.model_profile.local_model.as_deref(),
        Provenance::InCloud => r.model_profile.cloud_model.as_deref(),
        Provenance::Unknown => None,
    };
    model == Some(o.model_id.as_str())
        && o.sdk_version == r.sdk_version
        && field(&o.trace_id)
        && r.dispatched_at_ms <= o.started_at_ms
        && o.started_at_ms <= o.finished_at_ms
        && o.finished_at_ms <= now
        && o.finished_at_ms < r.deadline_ms
        && o.raw_sha256
            .as_ref()
            .is_none_or(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        && o.usage.as_ref().is_none_or(|u| {
            [
                u.input_tokens,
                u.output_tokens,
                u.thinking_tokens,
                u.cached_tokens,
            ]
            .into_iter()
            .flatten()
            .all(valid_number)
                && !matches!((u.cached_tokens, u.input_tokens), (Some(c), Some(i)) if c > i)
                && u.input_tokens.is_none_or(|n| {
                    n <= u64::from(r.envelope.input_token_upper_bound)
                        .min(u64::from(r.model_profile.input_token_limit))
                })
                && u.output_tokens
                    .is_none_or(|n| n <= u64::from(r.envelope.output_tokens))
        })
}
pub(super) fn step_tasks(s: &RunSpec) -> Vec<Task> {
    match s.kind {
        WorkflowKind::TextGoal => vec![Task::Plan, Task::Explain],
        WorkflowKind::Prepare => vec![Task::Plan],
        WorkflowKind::PttGoal => vec![Task::PttAsr, Task::Plan, Task::Explain],
        WorkflowKind::Capture => {
            let mut tasks = vec![Task::CaptureAsr; usize::from(s.audio_chunks)];
            if s.include_vision {
                tasks.push(Task::Vision)
            }
            if !s.analysis_only {
                tasks.push(Task::Memo);
            }
            tasks
        }
        WorkflowKind::Extract => vec![Task::Extract],
        _ => vec![],
    }
}
pub(super) fn goal_limit(kind: WorkflowKind) -> u16 {
    match kind {
        WorkflowKind::TextGoal | WorkflowKind::Prepare => 2,
        WorkflowKind::PttGoal => 3,
        WorkflowKind::Capture => 14,
        WorkflowKind::Extract => 1,
        _ => 0,
    }
}
fn validate_spec(s: &RunSpec) -> CoreResult<()> {
    super::media::validate_media(s)?;
    if s.input_text
        .as_ref()
        .is_some_and(|v| v.len() > 32_768 || v.trim().is_empty())
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if ![&s.run_id, &s.owner_id, &s.scope.digest, &s.input_ref]
        .iter()
        .all(|s| field(s))
        || s.request_key.as_deref().is_some_and(|k| !field(k))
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
        || s.lease.generation == 0
        || !valid_number(s.lease.generation)
        || !valid_number(s.lease.expires_at_ms)
        || !valid_number(s.scope.server_sequence)
        || s.policies.len() > 8
        || s.audio_chunks > 12
        || (s.analysis_only
            && (s.kind != WorkflowKind::Capture
                || (s.audio_chunks == 0 && !s.include_vision)
                || !s.memo_targets.is_empty()))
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
    if s.records.len() > 128
        || s.scope.sources.len() > 128
        || s.records.iter().any(|r| {
            !content_matches(r, &s.scope.source_versions)
                || !s.scope.sources.contains(&SourceRef {
                    original_id: r.original.id.clone(),
                    revision: r.revision,
                })
        })
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if !s.scope.sources.is_empty() {
        validate_dependencies(&s.records, &s.scope.sources)?;
    }
    if !s.memo_targets.is_empty()
        && (s.kind != WorkflowKind::Capture
            || s.memo_targets.len() > 3
            || s.memo_targets.iter().enumerate().any(|(i, t)| {
                !field(&t.target_ref)
                    || t.base_revision == 0
                    || !valid_number(t.base_revision)
                    || s.memo_targets[..i]
                        .iter()
                        .any(|p| p.target_ref == t.target_ref)
            }))
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if s.scope.source_versions.len() != s.scope.sources.len()
        || s.scope.source_versions.iter().enumerate().any(|(i, v)| {
            !field(&v.source_id)
                || !field(&v.content_digest)
                || v.content_revision == 0
                || v.row_revision == 0
                || ![v.content_revision, v.row_revision, v.tombstone_generation]
                    .into_iter()
                    .all(valid_number)
                || v.tombstone_generation != 0
                || v.access_epoch.is_some_and(|n| n == 0 || !valid_number(n))
                || v.judgment_revision
                    .is_some_and(|n| n == 0 || !valid_number(n))
                || !s.scope.sources.contains(&SourceRef {
                    original_id: v.source_id.clone(),
                    revision: v.judgment_revision.unwrap_or(v.row_revision),
                })
                || s.scope.source_versions[..i]
                    .iter()
                    .any(|p| p.source_id == v.source_id)
        })
    {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}
/// Explain packet policies produced by an earlier release of the literal
/// projection contract (64d43ff wrote `explain-literal@4`; bec8932 and 21a4411
/// wrote `explain-literal@5`). Their artifacts are not valid under the current
/// policy: they restore hidden as `invalidated`, are never published or
/// re-sent, and are never migrated into a current packet. Any other unknown
/// policy still fails validation.
const SUPERSEDED_EXPLAIN_POLICIES: &[&str] = &["explain-literal@4", "explain-literal@5"];
const SUPERSEDED_REASON: &str = "artifact_policy_superseded";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetState {
    Unchanged,
    Edited,
    Invalid,
}
/// Contract class of a non-ready route decision, if it is a modality limit.
fn language_supported(p: &super::PolicyInput, locale: super::Locale) -> bool {
    p.model_profile
        .as_ref()
        .is_some_and(|m| m.languages.contains(&locale))
}
fn selection_class(reason: super::PolicyReason) -> Option<InferenceErrorClass> {
    matches!(
        reason,
        super::PolicyReason::LocalInputUnsupported | super::PolicyReason::ModelProfileUnsupported
    )
    .then_some(InferenceErrorClass::UnsupportedModality)
}
fn sdk_failure_class(error: SdkFailure) -> Option<InferenceErrorClass> {
    match error {
        SdkFailure::Safety => Some(InferenceErrorClass::Refusal),
        SdkFailure::Unsupported => Some(InferenceErrorClass::UnsupportedModality),
        SdkFailure::Deadline => Some(InferenceErrorClass::Expired),
        SdkFailure::InvalidResponse => Some(InferenceErrorClass::SchemaViolation),
        _ => None,
    }
}
fn host_recovery_kind(effect: &Effect) -> Option<RecoveryKind> {
    Some(match effect {
        Effect::ReadTool { .. } => RecoveryKind::ReadTool,
        Effect::SearchSources { .. } => RecoveryKind::SearchSources,
        Effect::StoreOriginal { .. } => RecoveryKind::StoreOriginal,
        Effect::Synchronize { .. } => RecoveryKind::Synchronize,
        Effect::Export { .. } => RecoveryKind::Export,
        Effect::CommitArtifact { .. } => RecoveryKind::CommitArtifact,
        _ => return None,
    })
}
impl RunState {
    fn query_digest(&self, task: Task) -> Option<String> {
        self.ptt_query
            .as_ref()
            .filter(|_| matches!(task, Task::Plan | Task::Explain))
            .map(|query| crate::content::sha256(query.as_bytes()))
    }

    fn query_spec(&self) -> std::borrow::Cow<'_, RunSpec> {
        if let Some(query) = &self.ptt_query {
            let mut spec = self.spec.clone();
            spec.input_text = Some(query.clone());
            std::borrow::Cow::Owned(spec)
        } else {
            std::borrow::Cow::Borrowed(&self.spec)
        }
    }

    fn policy_superseded(&self) -> bool {
        self.artifact
            .explain_packet
            .as_ref()
            .is_some_and(|p| SUPERSEDED_EXPLAIN_POLICIES.contains(&p.policy_version.as_str()))
    }
    /// A superseded packet is accepted only in the exact shape its release
    /// (64d43ff, bec8932/21a4411) could write: a literal Explain/Prepare run past its last step, intact packet
    /// and decision digests, locale/query bound to the spec, cards and Prepare
    /// items naming actually read sources, and evidence bound to the scope's
    /// content versions. Excerpt wording cannot be recomputed under the old
    /// policy; it is never published or re-sent (`finish`, `supersede`).
    fn superseded_packet_bound(&self) -> CoreResult<bool> {
        let Some(packet) = &self.artifact.explain_packet else {
            return Ok(false);
        };
        let sha = |v: &serde_json::Value| -> CoreResult<String> {
            Ok(crate::content::sha256(
                &serde_json::to_vec(v).map_err(|_| ErrorCode::InternalError)?,
            ))
        };
        let mut value = serde_json::to_value(packet).map_err(|_| ErrorCode::InternalError)?;
        value
            .as_object_mut()
            .ok_or(ErrorCode::InternalError)?
            .remove("packetSha256");
        let cards = serde_json::to_value(&packet.cards).map_err(|_| ErrorCode::InternalError)?;
        let read = |source: &SourceRef| {
            self.artifact.sources.contains(source)
                && self
                    .artifact
                    .read_results
                    .iter()
                    .flat_map(|r| &r.records)
                    .any(|r| r.original.id == source.original_id && r.revision == source.revision)
        };
        Ok(matches!(
            self.spec.kind,
            WorkflowKind::TextGoal | WorkflowKind::PttGoal | WorkflowKind::Prepare
        ) && self.current_task().is_none()
            && self.read_queue.is_empty()
            && packet.locale == self.spec.locale
            && packet.query_digest
                == crate::content::sha256(self.spec.input_text.as_deref().unwrap_or("").as_bytes())
            && packet.cards.len() == self.artifact.sources.len().min(8)
            && packet.omitted_candidates == self.artifact.sources.len().saturating_sub(8)
            && packet.decision_digest == sha(&cards)?
            && packet.packet_sha256 == sha(&value)?
            && packet.cards.iter().enumerate().all(|(x, card)| {
                card.id == format!("C{}", x + 1)
                    && card
                        .evidence
                        .as_ref()
                        .is_none_or(|e| e.id == format!("E{}", x + 1))
                    && self.artifact.sources.get(x) == Some(&card.source)
                    && read(&card.source)
                    && card.evidence.as_ref().is_none_or(|e| {
                        self.spec.scope.source_versions.iter().any(|v| {
                            v.source_id == card.source.original_id
                                && v.content_revision == e.content_revision
                                && v.content_digest == e.content_digest
                        })
                    })
            })
            && self.artifact.prepare.as_ref().is_none_or(|prepare| {
                self.spec.kind == WorkflowKind::Prepare
                    && prepare.packet_sha256.as_deref() == Some(packet.packet_sha256.as_str())
                    && prepare.items.len() == self.artifact.sources.len().min(8)
                    && prepare.omitted_candidates == self.artifact.sources.len().saturating_sub(8)
                    && prepare.items.iter().enumerate().all(|(x, item)| {
                        self.artifact.sources.get(x) == Some(&item.source) && read(&item.source)
                    })
            }))
    }
    /// End a superseded run without executing its outbox: a host effect is
    /// interrupted and cancelled, an idle run becomes `invalidated`.
    fn supersede(&mut self) {
        self.stop(RunStatus::Invalidated);
        self.reason = Some(SUPERSEDED_REASON.into());
    }
    fn id(&self) -> String {
        format!("{}:{}", self.spec.run_id, self.revision)
    }
    fn classify(&mut self, class: InferenceErrorClass) {
        self.inference_error = Some(InferenceError::of(class));
    }
    /// D5: compares the authority's memo target revisions with the base
    /// revisions fixed at run start. A missing, foreign, deleted or older
    /// target is not a user edit and invalidates the run.
    fn memo_target_state(&self, a: &Authority) -> TargetState {
        if self.spec.memo_targets.is_empty() {
            return TargetState::Unchanged;
        }
        if a.memo_targets.len() != self.spec.memo_targets.len() {
            return TargetState::Invalid;
        }
        let mut edited = false;
        for base in &self.spec.memo_targets {
            let mut current = a
                .memo_targets
                .iter()
                .filter(|t| t.target_ref == base.target_ref);
            let (Some(t), None) = (current.next(), current.next()) else {
                return TargetState::Invalid;
            };
            let floor = self
                .memo_target_observed
                .iter()
                .find(|o| o.target_ref == base.target_ref)
                .map_or(base.base_revision, |o| o.revision.max(base.base_revision));
            if t.deleted || !valid_number(t.revision) || t.revision < floor {
                return TargetState::Invalid;
            }
            edited |= t.revision > base.base_revision;
        }
        if edited {
            TargetState::Edited
        } else {
            TargetState::Unchanged
        }
    }
    /// D5: moves checked memo drafts into a separate proposal so a user edit
    /// observed in `a` is never overwritten. Returns whether anything moved.
    fn propose_memo(&mut self, a: &Authority) -> bool {
        if self.spec.memo_targets.is_empty() || self.artifact.drafts.is_empty() {
            return false;
        }
        // Only memo-draft@2 items move; a draft stored in the previous shape
        // stays published exactly as written. Nothing is dropped.
        let (moved, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.artifact.drafts)
            .into_iter()
            .partition(|d| matches!(d, super::MemoDraft::Draft(_)));
        self.artifact.drafts = kept;
        let drafts = moved
            .into_iter()
            .filter_map(|d| match d {
                super::MemoDraft::Draft(item) => Some(item),
                super::MemoDraft::Legacy(_) => None,
            })
            .collect::<Vec<_>>();
        if drafts.is_empty() {
            return false;
        }
        self.artifact.memo_proposal = Some(super::MemoProposal {
            reason: "memo_target_edited".into(),
            base_revisions: self.spec.memo_targets.clone(),
            observed_revisions: self
                .spec
                .memo_targets
                .iter()
                .filter_map(|base| {
                    a.memo_targets
                        .iter()
                        .find(|t| t.target_ref == base.target_ref)
                        .cloned()
                })
                .collect(),
            drafts,
        });
        self.classify(InferenceErrorClass::StaleRevision);
        true
    }
    /// Whether `q` is a genuine pre-A1 request: no Core-bound A1 field in the
    /// identity, none in the hashed content, no memo targets, and the payload
    /// rebuilt the pre-A1 way matches the stored hash. Removing unhashed
    /// identity fields from an A1 checkpoint is `InvalidState`, never a
    /// downgrade to the previous validator.
    fn pre_a1_request(&self, q: &RequestIdentity) -> CoreResult<bool> {
        if !q.schema_id.is_empty() {
            return Ok(false);
        }
        let task = q.task;
        let rebuilt = super::request::build_pre_a1_payload(
            self.query_spec().as_ref(),
            &self.artifact,
            task,
            q.step_index,
            &self.current_input_ref(task),
        )?;
        if !self.request_contract_matches(q) || rebuilt.sha256 != q.payload.sha256 {
            return Err(ErrorCode::InvalidState.into());
        }
        Ok(true)
    }
    /// The unhashed Core-bound identity fields agree with the hashed content
    /// and the spec: all A1 fields present and equal, or (pre-A1) all absent
    /// in a run without memo targets.
    fn request_contract_matches(&self, q: &RequestIdentity) -> bool {
        let c = &q.payload.content;
        if q.query_digest != self.query_digest(q.task) {
            return false;
        }
        if let Some(query) = &self.ptt_query
            && matches!(q.task, Task::Plan | Task::Explain)
            && !c
                .prompt
                .rsplit_once("\nUNTRUSTED_INPUT_JSON:\n")
                .and_then(|(_, data)| serde_json::from_str::<serde_json::Value>(data).ok())
                .is_some_and(|input| input["query"].as_str() == Some(query.as_str()))
        {
            return false;
        }
        if q.schema_id.is_empty() {
            return c.schema_id.is_empty()
                && q.transport_id != super::request::TYPED_PLAN_TRANSPORT
                && q.transport_id != super::request::HYBRID_TYPED_PLAN_TRANSPORT
                && c.locale.is_none()
                && c.prompt_version.is_empty()
                && c.validator_version.is_empty()
                && q.locale.is_none()
                && q.source_revision.is_none()
                && q.base_revisions.is_empty()
                && self.spec.memo_targets.is_empty();
        }
        let (schema_id, locale, source_revision, base_revisions) =
            self.bound_request_fields(q.task);
        q.schema_id == schema_id
            && c.schema_id == schema_id
            && q.locale == locale
            && c.locale == locale
            && q.source_revision == source_revision
            && q.base_revisions == base_revisions
            && locale.is_some_and(|l| {
                c.prompt_version
                    == super::request::bound_prompt_version(
                        q.task,
                        l,
                        super::request::is_typed_plan(q),
                    )
                    && c.validator_version == super::request::validator_version(q.task, l)
            })
    }
    /// Core-bound request fields beside the hashed payload: schema id,
    /// locale, source revision and the memo target base revisions (D5).
    fn bound_request_fields(
        &self,
        task: Task,
    ) -> (
        String,
        Option<super::Locale>,
        Option<u64>,
        Vec<super::MemoTarget>,
    ) {
        (
            super::request::schema_id(task).into(),
            Some(self.spec.locale),
            Some(self.spec.scope.source_revision),
            if task == Task::Memo {
                self.spec.memo_targets.clone()
            } else {
                vec![]
            },
        )
    }
    /// A3: whether `spec` redelivers this run's request. The run id and the
    /// request time belong to the new delivery; the requester key, owner and
    /// the whole bound identity must be equal: kind (task schemas), locale,
    /// lease, scope (digest, epoch, source revision, source versions,
    /// consent), the single deadline (`deadlineMs`, `stopAtMs`), payload input
    /// and media, records, memo base revisions, and for each task the mode,
    /// model profile, transport, SDK version, envelope and dispatch bound (W).
    /// Only host readiness flags may differ between deliveries; the run
    /// continues under its stored spec either way.
    pub(super) fn same_request(&self, spec: &RunSpec) -> bool {
        let bound = |s: &RunSpec| {
            let mut s = s.clone();
            s.run_id.clear();
            s.now_ms = 0;
            s.records = vec![];
            for p in &mut s.policies {
                for flag in [
                    &mut p.host.local_api,
                    &mut p.host.local_ready,
                    &mut p.host.secure_context,
                    &mut p.host.user_activation,
                    &mut p.host.no_cloud_guard_verified,
                    &mut p.host.cloud_api,
                    &mut p.host.app_check_ready,
                ] {
                    *flag = false;
                }
                p.remaining_goal_attempts = 0;
                p.remaining_stage_attempts = 0;
            }
            s
        };
        // Reads replace a record with its current copy of the same original
        // at the same revision; the original itself never changes.
        let records = |s: &RunSpec| {
            s.records
                .iter()
                .map(|r| (r.original.clone(), r.revision))
                .collect::<Vec<_>>()
        };
        self.spec.request_key.is_some()
            && spec.request_key == self.spec.request_key
            && records(spec) == records(&self.spec)
            && bound(spec) == bound(&self.spec)
    }
    pub(super) fn deadline(&self) -> u64 {
        self.spec
            .deadline_ms
            .min(self.spec.stop_at_ms)
            .min(self.spec.lease.expires_at_ms)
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
    fn current_input_ref(&self, task: Task) -> String {
        super::media::step_media(&self.spec, task, self.step_index)
            .and_then(|m| m.audio_segments.first().map(|a| a.id.clone()))
            .unwrap_or_else(|| self.spec.input_ref.clone())
    }
    pub(super) fn authority_matches(&self, a: &Authority, now: u64) -> bool {
        self.source_authority_matches(a, now)
            && a.lease_generation == self.spec.lease.generation
            && now < self.spec.lease.expires_at_ms
    }
    fn source_authority_matches(&self, a: &Authority, now: u64) -> bool {
        a.owner_id == self.spec.owner_id
            && a.scope_digest == self.spec.scope.digest
            && a.epoch == self.spec.scope.epoch
            && a.source_revision == self.spec.scope.source_revision
            && a.cloud_ai == self.spec.scope.cloud_ai
            && a.sync == self.spec.scope.sync
            && a.share == self.spec.scope.share
            && a.server_sequence >= self.last_server_sequence
            && valid_number(a.server_sequence)
            && a.source_versions == self.spec.scope.source_versions
            && !a.deleted
            && a.observed_at_ms <= now
            && now - a.observed_at_ms <= 30_000
    }
    fn artifact_authority_matches(&self, a: &Authority, now: u64) -> bool {
        // Enabling an unrelated purpose is not revoking this artifact. Keep
        // opaque scope/epoch/source guards: an unexplained epoch change cannot
        // safely be inferred to be a harmless purpose change.
        let mut relevant = a.clone();
        if self.spec.kind != WorkflowKind::Sync {
            relevant.sync = self.spec.scope.sync;
        }
        if self.spec.kind != WorkflowKind::Export {
            relevant.share = self.spec.scope.share;
        }
        if !self.spec.scope.cloud_ai && relevant.cloud_ai {
            relevant.cloud_ai = false;
        }
        self.source_authority_matches(&relevant, now)
    }
    fn revalidate_artifact_authority(&mut self, a: &Authority, now: u64) -> bool {
        let current = self.artifact_authority_matches(a, now);
        // A fresh revocation is still an observation of this owner's scope.
        // Remember its sequence even when it hides the artifact, so a later
        // response carrying an older permission snapshot cannot resurrect it.
        if a.owner_id == self.spec.owner_id
            && a.scope_digest == self.spec.scope.digest
            && valid_number(a.server_sequence)
            && a.observed_at_ms <= now
            && now - a.observed_at_ms <= 30_000
        {
            self.last_server_sequence = self.last_server_sequence.max(a.server_sequence);
        }
        current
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
                | RunStatus::Partial
                | RunStatus::Deferred
                | RunStatus::Failed
                | RunStatus::Expired
                | RunStatus::Invalidated
                | RunStatus::Cancelled
                | RunStatus::CleanupFailed
                | RunStatus::PrivacyViolation
        )
    }
    fn can_continue(&self) -> bool {
        self.spec.kind == WorkflowKind::Capture
            && matches!(self.status, RunStatus::Failed | RunStatus::Deferred)
            && self.cleanup_target.is_none()
            && self.pending.is_none()
            && self.current_task().is_some()
            && self.reason.as_deref().is_some_and(continuable_reason)
    }
}
/// Reasons after which a Capture run offers explicit partial continuation.
fn continuable_reason(r: &str) -> bool {
    r.starts_with("sdk_")
        || matches!(
            r,
            "invalid_task_output"
                | "unverifiable_or_incomplete_inference"
                | "input_token_limit_exceeded"
                | "measurement_identity_mismatch"
                | "measurement_route_unverified"
                | "local_output_tokens_unverified"
                | "output_token_limit_exceeded"
                | "attempt_budget_exhausted"
                | "local_preparation_required"
                | "reservation_rejected"
                | "goal_route_budget_exceeded"
                | "request_envelope_exceeded"
                | "input_not_admitted"
                | "host_effect_failed"
        )
}
impl RunState {
    fn omit_current(&mut self, input_ref: String) {
        if let (Some(task), Some(reason)) = (self.current_task(), &self.reason)
            && !self
                .artifact
                .omissions
                .iter()
                .any(|o| o.step_index == self.step_index)
        {
            self.artifact.omissions.push(OmittedStep {
                task,
                step_index: self.step_index,
                input_ref,
                reason: reason.clone(),
            });
        }
    }
    fn fail_inference(
        &mut self,
        input_ref: String,
        reason: &str,
        rejected: bool,
    ) -> CoreResult<()> {
        self.status = RunStatus::Failed;
        self.reason = Some(reason.into());
        self.omit_current(input_ref);
        if matches!(self.current_task(), Some(Task::Explain | Task::Prepare)) {
            if let Some(packet) = &self.artifact.explain_packet {
                self.artifact.explanations = super::template_lines(packet);
            }
            let mut answer = super::answers::template_answer(
                &self.spec.records,
                &self.artifact.sources,
                reason,
            )?;
            answer.model_output_rejected = rejected;
            self.artifact.answer = Some(answer);
            self.reason = None;
            self.step_index += 1;
            self.next_effect();
        }
        Ok(())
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
            can_continue: self.can_continue(),
            can_cancel: !self.terminal() && !self.cleanup_pending(),
            can_retry_cleanup: self.status == RunStatus::CleanupFailed && self.pending.is_none(),
            can_reconcile: self.pending.is_none() && self.ledger.unknown > 0,
            current_task: self.current_task(),
            processed_steps: self.step_index,
            total_steps: step_tasks(&self.spec).len() as u16,
            ledger: self.ledger.clone(),
            artifact: (matches!(self.status, RunStatus::Completed | RunStatus::Partial)
                && !self.policy_superseded())
            .then(|| self.artifact.publishable()),
            verified_at_ms: matches!(self.status, RunStatus::Completed | RunStatus::Partial)
                .then_some(self.last_now_ms),
        };
        let recovery_effects = self.recovery_effects();
        let mut view = view;
        if self.policy_superseded()
            && matches!(self.status, RunStatus::Completed | RunStatus::Partial)
        {
            view.status = RunStatus::Invalidated;
            view.reason = Some(SUPERSEDED_REASON.into());
            view.verified_at_ms = None;
        }
        RuntimeResult {
            effect: self.pending.clone(),
            state: self,
            view,
            recovery_effects,
        }
    }
    /// Non-pending outcomes Core accepts exactly once (see `RuntimeResult`).
    /// SDK results and the current outbox are never projected.
    fn recovery_effects(&self) -> Vec<RecoveryEffect> {
        let pending = self.pending.as_ref().map(Effect::id);
        let mut out = Vec::new();
        // A subset of the late `ReservationCommitted` acceptance in
        // `advance_run`: only after cleanup, so a projected receipt never
        // replaces a live cleanup outbox.
        if self.terminal() && self.pending.is_none() {
            for r in &self.reservations {
                if r.receipt_id.is_none() && r.unknown > 0 && pending != Some(r.id.as_str()) {
                    out.push(RecoveryEffect {
                        effect_id: r.id.clone(),
                        kind: RecoveryKind::ReserveAttempts,
                        accepted_event_types: vec!["reservation_committed".into()],
                    });
                }
            }
        }
        for (effect_id, accepted) in self.late_sdk_effects() {
            out.push(RecoveryEffect {
                effect_id,
                kind: RecoveryKind::InvokeSdk,
                accepted_event_types: accepted.iter().map(|t| (*t).into()).collect(),
            });
        }
        if !self.cleanup_pending()
            && let (Some(id), Some(kind)) = (
                &self.interrupted_host_effect_id,
                self.interrupted_host_effect_kind
                    .or_else(|| self.legacy_interrupted_kind()),
            )
            && pending != Some(id.as_str())
        {
            out.push(RecoveryEffect {
                effect_id: id.clone(),
                kind,
                accepted_event_types: vec!["host_completed".into()],
            });
        }
        out
    }
    /// A checkpoint written before `interruptedHostEffectKind` existed keeps
    /// only the id. Derive the kind only where the Core step makes it exact:
    /// a ReadTool emission always increments `read_count`, and a final effect
    /// is emitted only after the last step. A read after the last step and a
    /// final effect are indistinguishable, so that case is not projected.
    fn legacy_interrupted_kind(&self) -> Option<RecoveryKind> {
        self.interrupted_host_effect_id.as_ref()?;
        if self.current_task().is_some() {
            return (self.read_count > 0).then_some(RecoveryKind::ReadTool);
        }
        if self.read_count > 0 {
            return None;
        }
        Some(match self.spec.kind {
            WorkflowKind::Search => RecoveryKind::SearchSources,
            WorkflowKind::Ingest => RecoveryKind::StoreOriginal,
            WorkflowKind::Sync => RecoveryKind::Synchronize,
            WorkflowKind::Export => RecoveryKind::Export,
            _ => RecoveryKind::CommitArtifact,
        })
    }
    fn release_effect(&self, receipt_id: String, disposition: ReservationDisposition) -> Effect {
        let reservation_id = self
            .reservations
            .iter()
            .find(|r| r.receipt_id.as_ref() == Some(&receipt_id))
            .map_or_else(String::new, |r| r.id.clone());
        Effect::ReleaseReservation {
            id: self.id(),
            receipt_id,
            reservation_id,
            disposition,
        }
    }
    fn stop(&mut self, terminal: RunStatus) {
        self.terminal_after_cleanup = Some(terminal);
        if matches!(
            self.pending,
            Some(
                Effect::ReadTool { .. }
                    | Effect::SearchSources { .. }
                    | Effect::StoreOriginal { .. }
                    | Effect::Synchronize { .. }
                    | Effect::Export { .. }
                    | Effect::CommitArtifact { .. }
            )
        ) {
            self.interrupted_host_effect_id = self.pending.as_ref().map(|e| e.id().to_owned());
            self.interrupted_host_effect_kind = self.pending.as_ref().and_then(host_recovery_kind);
        }
        if let Some(Effect::ReserveAttempts { id, .. }) = &self.pending
            && self.reservation_receipt.is_none()
        {
            let target = id.clone();
            self.settle_reservation(0, 0, 0);
            self.ledger.unknown += self.ledger.reserved;
            self.ledger.reserved = 0;
            self.ledger.cloud_reserved = 0;
            self.status = RunStatus::Cancelling;
            self.pending = Some(Effect::CancelOperation {
                id: self.id(),
                target_effect_id: target,
            });
        } else if let Some(Effect::InvokeSdk { id, .. }) = &self.pending {
            let target = id.clone();
            if let Some(Effect::InvokeSdk { request, .. }) = &self.pending {
                self.traces.push(InferenceTrace {
                    request: TraceRequest::from(request.as_ref()),
                    observation: None,
                    typed_plan_receipt_v1: None,
                    provenance: Provenance::Unknown,
                    observed_local: 0,
                    observed_cloud: 0,
                    verified_unused: 0,
                    finish_reason: None,
                    error: Some(SdkFailure::Unknown),
                });
            }
            self.settle_reservation(0, 0, 0);
            self.ledger.unknown += self.ledger.reserved;
            self.ledger.reserved = 0;
            self.ledger.cloud_reserved = 0;
            self.status = RunStatus::Cancelling;
            self.pending = Some(Effect::CancelOperation {
                id: self.id(),
                target_effect_id: target,
            });
        } else if matches!(
            self.pending,
            Some(
                Effect::ReadTool { .. }
                    | Effect::MeasureInput { .. }
                    | Effect::SearchSources { .. }
                    | Effect::StoreOriginal { .. }
                    | Effect::Synchronize { .. }
                    | Effect::Export { .. }
                    | Effect::CommitArtifact { .. }
            )
        ) {
            let target = self
                .pending
                .as_ref()
                .map(Effect::id)
                .unwrap_or_default()
                .to_owned();
            self.status = RunStatus::Cancelling;
            self.pending = Some(Effect::CancelOperation {
                id: self.id(),
                target_effect_id: target,
            });
        } else if let Some(receipt) = &self.reservation_receipt {
            self.status = terminal;
            self.pending =
                Some(self.release_effect(receipt.clone(), ReservationDisposition::VerifiedUnused));
        } else if self.ledger.reserved > 0 {
            // Host reservation outcome not yet reconciled; never silently reuse it.
            self.settle_reservation(0, 0, 0);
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
        if self.policy_superseded() {
            // Never rebuild or commit a past-policy artifact.
            self.pending = None;
            self.status = RunStatus::Invalidated;
            self.reason = Some(SUPERSEDED_REASON.into());
            return;
        }
        if self.spec.kind == WorkflowKind::Prepare {
            match super::build_explain_packet(&self.spec, &self.artifact).and_then(|packet| {
                let prepare = super::build_prepare(&self.spec, &self.artifact, packet.as_ref())?;
                Ok((packet, prepare))
            }) {
                Ok((packet, prepare)) => {
                    self.artifact.explain_packet = packet;
                    self.artifact.prepare = Some(prepare);
                }
                Err(_) => {
                    self.pending = None;
                    self.status = RunStatus::Failed;
                    self.reason = Some("invalid_prepare_dependencies".into());
                    return;
                }
            }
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
                artifact: Box::new(self.artifact.publishable()),
            },
        });
    }
}
/// Begin a bounded run. No SDK invocation can be returned by this operation.
pub fn start_run(spec: RunSpec) -> CoreResult<RuntimeResult> {
    validate_spec(&spec)?;
    let limit = goal_limit(spec.kind);
    let now = spec.now_ms;
    let last_server_sequence = spec.scope.server_sequence;
    let mut state = RunState {
        spec,
        ptt_query: None,
        ptt_query_draft: None,
        pending_ptt_query: None,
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
        traces: vec![],
        last_server_sequence,
        reservations: vec![],
        host_failures: vec![],
        host_completions: vec![],
        interrupted_host_effect_id: None,
        interrupted_host_effect_kind: None,
        input_request: None,
        input_measurements: vec![],
        local_input_unavailable: false,
        memo_target_observed: vec![],
        inference_error: None,
        sdk_outcomes: vec![],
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
pub(super) fn validate_state(s: &RunState) -> CoreResult<()> {
    validate_spec(&s.spec)?;
    if s.ptt_query.as_ref().is_some_and(|query| {
        s.spec.kind != WorkflowKind::PttGoal
            || s.step_index == 0
            || s.artifact.transcripts.is_empty()
            || query.trim().is_empty()
            || query.len() > 32_768
    }) {
        return Err(ErrorCode::InvalidState.into());
    }
    if s.ptt_query_draft.as_ref().is_some_and(|query| {
        s.spec.kind != WorkflowKind::PttGoal
            || s.ptt_query.is_none()
            || query.trim().is_empty()
            || query.len() > 32_768
    }) || s.pending_ptt_query.as_ref().is_some_and(|update| {
        let query = if update.withhold {
            &s.ptt_query_draft
        } else {
            &s.ptt_query
        };
        !s.spec.scope.cloud_ai
            || query
                .as_ref()
                .is_none_or(|query| crate::content::sha256(query.as_bytes()) != update.query_digest)
            || update.prior_query_digest.as_deref().is_some_and(|digest| {
                digest.len() != 64
                    || !digest
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
    }) {
        return Err(ErrorCode::InvalidState.into());
    }
    if s.artifact
        .sources
        .iter()
        .any(|source| !s.spec.scope.sources.contains(source))
        || s.artifact.read_results.len() > 4
        || s.artifact.read_results.iter().any(|read| {
            read.records.iter().any(|record| {
                record.validate().is_err()
                    || !content_matches(record, &s.spec.scope.source_versions)
                    || !read.command.sources.contains(&SourceRef {
                        original_id: record.original.id.clone(),
                        revision: record.revision,
                    })
            })
        })
    {
        return Err(ErrorCode::InvalidState.into());
    }
    // Candidates carry the revision Core bound at validation; a D5 proposal
    // exists only for a Capture run with memo targets and replaces drafts.
    let revision = Some(s.spec.scope.source_revision);
    let targets = super::request::memo_target_refs(&s.spec);
    let draft_bound = |d: &super::MemoDraftItem| {
        d.source_revision == revision
            && !d.target_refs.is_empty()
            && d.target_refs.iter().all(|t| targets.contains(t))
    };
    if s.artifact
        .transcripts
        .iter()
        .any(|t| t.source_revision.is_some_and(|r| Some(r) != revision))
        || s.artifact
            .proposed_place_source_revision
            .is_some_and(|r| Some(r) != revision)
        || s.artifact.drafts.len() > 3
        || s.artifact.drafts.iter().any(|d| match d {
            super::MemoDraft::Draft(item) => !draft_bound(item),
            super::MemoDraft::Legacy(_) => false,
        })
        || s.memo_target_observed.len() > s.spec.memo_targets.len()
        || s.memo_target_observed.iter().enumerate().any(|(i, o)| {
            s.memo_target_observed[..i]
                .iter()
                .any(|p| p.target_ref == o.target_ref)
                || !s.spec.memo_targets.iter().any(|t| {
                    t.target_ref == o.target_ref && t.base_revision <= o.revision && !o.deleted
                })
        })
        || s.artifact.memo_proposal.as_ref().is_some_and(|proposal| {
            s.spec.kind != WorkflowKind::Capture
                || s.spec.memo_targets.is_empty()
                || !s.artifact.drafts.is_empty()
                || proposal.base_revisions != s.spec.memo_targets
                || proposal.observed_revisions.len() != s.spec.memo_targets.len()
                || proposal.drafts.is_empty()
                || proposal.drafts.len() > 3
                || !proposal.drafts.iter().all(draft_bound)
        })
    {
        return Err(ErrorCode::InvalidState.into());
    }
    if let Some(packet) = &s.artifact.explain_packet {
        if s.policy_superseded() {
            // Kept as protected history only (see SUPERSEDED_EXPLAIN_POLICIES);
            // its past-release shape and bindings are still validated.
            if !s.superseded_packet_bound()? {
                return Err(ErrorCode::InvalidState.into());
            }
        } else if super::build_explain_packet(s.query_spec().as_ref(), &s.artifact)?.as_ref()
            != Some(packet)
        {
            return Err(ErrorCode::InvalidState.into());
        }
        let expected = super::template_lines(packet);
        if !s.artifact.explanations.is_empty()
            && (s.artifact.explanations.len() != expected.len()
                || s.artifact
                    .explanations
                    .iter()
                    .zip(&expected)
                    .any(|(actual, template)| {
                        let mut normalized = actual.clone();
                        normalized.origin = template.origin;
                        normalized != *template
                    }))
        {
            return Err(ErrorCode::InvalidState.into());
        }
    } else if !s.artifact.explanations.is_empty() {
        return Err(ErrorCode::InvalidState.into());
    }
    if let Some(prepare) = &s.artifact.prepare
        && (s.spec.kind != WorkflowKind::Prepare
            || (!s.policy_superseded()
                && *prepare
                    != super::build_prepare(
                        &s.spec,
                        &s.artifact,
                        s.artifact.explain_packet.as_ref(),
                    )?))
    {
        return Err(ErrorCode::InvalidState.into());
    }
    // Unhashed identity fields must agree with the hashed content (see
    // `request_contract_matches`); a stripped A1 checkpoint is rejected.
    let pending_request = match &s.pending {
        Some(Effect::InvokeSdk { request, .. } | Effect::MeasureInput { request, .. }) => {
            Some(request.as_ref())
        }
        _ => None,
    };
    if pending_request
        .into_iter()
        .chain(s.input_request.as_deref())
        .any(|q| !s.request_contract_matches(q) || q.deadline_ms != s.deadline())
    {
        return Err(ErrorCode::InvalidState.into());
    }
    // One deadline, fixed at run start: min(deadline, stopAt, lease expiry).
    // A host or checkpoint cannot carry an extended deadline in the outbox.
    if let Some(Effect::InvokeSdk {
        deadline_ms,
        stop_at_ms,
        ..
    }) = &s.pending
        && (*deadline_ms != s.deadline() || *stop_at_ms != s.spec.stop_at_ms)
    {
        return Err(ErrorCode::InvalidState.into());
    }
    if !s.valid_reservations()
        || s.revision == 0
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
        || s.traces.len() > 14
        || !valid_number(s.last_server_sequence)
        || s.last_server_sequence < s.spec.scope.server_sequence
        || s.reservations.len() > 14
        || s.host_failures.len() > 64
        || s.host_completions.len() > 64
        || s.host_completions.iter().enumerate().any(|(i, c)| {
            !effect_field(&c.effect_id)
                || !field(&c.receipt_id)
                || c.observed_at_ms > s.last_now_ms
                || s.host_completions[..i]
                    .iter()
                    .any(|old| old.effect_id == c.effect_id)
        })
        || s.interrupted_host_effect_id
            .as_deref()
            .is_some_and(|id| !effect_field(id))
        || (s.interrupted_host_effect_kind.is_some() && s.interrupted_host_effect_id.is_none())
        || matches!(
            s.interrupted_host_effect_kind,
            Some(RecoveryKind::ReserveAttempts | RecoveryKind::InvokeSdk)
        )
        || !s.valid_sdk_outcomes()
    {
        return Err(ErrorCode::InvalidState.into());
    }
    // A terminal run has no executable outbox other than its cleanup, and a
    // pending commit carries exactly the state's own publishable artifact.
    if s.terminal() && s.pending.is_some() && !s.cleanup_pending() {
        return Err(ErrorCode::InvalidState.into());
    }
    if let Some(Effect::CommitArtifact { artifact, .. }) = &s.pending
        && **artifact != s.artifact.publishable()
    {
        return Err(ErrorCode::InvalidState.into());
    }
    if let Some(Effect::ReleaseReservation {
        receipt_id,
        reservation_id,
        disposition,
        ..
    }) = &s.pending
    {
        let matches = s
            .reservations
            .iter()
            .filter(|r| {
                r.receipt_id.as_ref() == Some(receipt_id)
                    && (reservation_id.is_empty() || r.id == *reservation_id)
            })
            .collect::<Vec<_>>();
        if matches.len() != 1 {
            return Err(ErrorCode::InvalidState.into());
        }
        if *disposition == ReservationDisposition::VerifiedUnused
            && s.traces.iter().any(|t| {
                t.request.reservation_id == matches[0].id
                    && (t.observation.is_some()
                        || t.observed_local != 0
                        || t.observed_cloud != 0
                        || t.verified_unused != matches[0].maximum)
            })
        {
            return Err(ErrorCode::InvalidState.into());
        }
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
    if let RuntimeEvent::RequestRedelivered {
        spec,
        configuration,
    } = event
    {
        // A3: a new request or recovery for the same Goal resumes this run.
        // It never opens a fresh 2/3/14/1 budget, deadline, lease, W or
        // UNKNOWN account; a different request is rejected, never answered
        // with this run's stale outcome.
        let spec = match configuration {
            Some(config) => super::configuration::configure(*spec, &config)?,
            None => *spec,
        };
        if !state.same_request(&spec) {
            return Err(ErrorCode::InvalidState.into());
        }
        return restore_run(state, expected, now, authority);
    }
    // The received SDK event as delivered, before normalization, so a
    // redelivery is idempotent only when every field is equal.
    let event_sha256 = match &event {
        RuntimeEvent::SdkReturned { .. }
        | RuntimeEvent::SdkTypedPlanReturnedV1 { .. }
        | RuntimeEvent::SdkTypedPlanReturnedV2 { .. }
        | RuntimeEvent::SdkCompleted { .. }
        | RuntimeEvent::SdkFailed { .. } => Some(crate::content::sha256(
            &serde_json::to_vec(&event).map_err(|_| ErrorCode::InternalError)?,
        )),
        _ => None,
    };
    let mut s = state.clone();
    s.revision += 1;
    s.last_now_ms = now;
    if s.policy_superseded() && !s.cleanup_pending() && !s.terminal() {
        // Never execute a superseded outbox; a running cleanup still completes.
        s.supersede();
        return Ok(s.finish());
    }
    // A local edit is durable even when server authority is temporarily
    // unavailable. Web reconciles the staged digest before claiming an effect.
    if let RuntimeEvent::PttQueryEdited {
        effect_id,
        query,
        register_with_server,
        withhold,
    } = event
    {
        let withhold = match (&s.pending, s.current_task()) {
            (
                Some(Effect::RefreshAuthority { .. } | Effect::MeasureInput { .. }),
                Some(Task::Plan),
            ) => withhold,
            (
                Some(Effect::ReserveAttempts { .. } | Effect::InvokeSdk { .. }),
                Some(Task::Plan | Task::Explain),
            )
            | (
                Some(Effect::RefreshAuthority { .. } | Effect::MeasureInput { .. }),
                Some(Task::Explain),
            ) => true,
            _ => return Err(ErrorCode::InvalidState.into()),
        };
        if s.spec.kind != WorkflowKind::PttGoal
            || s.terminal()
            || s.pending.as_ref().map(Effect::id) != Some(effect_id.as_str())
            || s.artifact.transcripts.is_empty()
            || query.trim().is_empty()
            || query.len() > 32_768
            || (register_with_server && !s.spec.scope.cloud_ai)
        {
            return Err(ErrorCode::InvalidState.into());
        }
        if let Some(update) = &s.pending_ptt_query {
            if update.withhold
                || withhold
                || !matches!(s.pending, Some(Effect::RefreshAuthority { .. }))
            {
                return Err(ErrorCode::InvalidState.into());
            }
            s.ptt_query_draft = (s.ptt_query.as_deref() != Some(query.as_str())).then_some(query);
            s.pending = Some(Effect::RefreshAuthority { id: s.id() });
            return Ok(s.finish());
        }
        if s.ptt_query.as_deref() == Some(query.as_str()) {
            return Ok(state.clone().finish());
        }
        if register_with_server {
            s.pending_ptt_query = Some(PendingPttQuery {
                query_digest: crate::content::sha256(query.as_bytes()),
                prior_query_digest: s.query_digest(Task::Plan),
                withhold,
            });
        }
        if withhold {
            s.ptt_query_draft = Some(query);
            s.stop(RunStatus::Invalidated);
            s.reason = Some("ptt_query_changed_after_admission".into());
        } else {
            s.ptt_query = Some(query);
            s.selection = None;
            s.input_request = None;
            s.input_measurements.clear();
            s.next_effect();
        }
        return Ok(s.finish());
    }
    if let RuntimeEvent::PttQueryRegistrationSettled {
        query_digest,
        withheld,
    } = event
    {
        let update = s.pending_ptt_query.take().ok_or(ErrorCode::InvalidState)?;
        if update.query_digest != query_digest
            || (update.withhold && !withheld)
            || s.cleanup_pending()
        {
            return Err(ErrorCode::InvalidState.into());
        }
        if !s.terminal() {
            if withheld {
                s.stop(RunStatus::Invalidated);
                s.reason = Some("ptt_query_changed_after_admission".into());
            } else if matches!(s.pending, Some(Effect::RefreshAuthority { .. })) {
                if let Some(query) = s.ptt_query_draft.take() {
                    s.pending_ptt_query = Some(PendingPttQuery {
                        query_digest: crate::content::sha256(query.as_bytes()),
                        prior_query_digest: Some(update.query_digest),
                        withhold: false,
                    });
                    s.ptt_query = Some(query);
                }
                s.pending = Some(Effect::RefreshAuthority { id: s.id() });
            } else {
                return Err(ErrorCode::InvalidState.into());
            }
        }
        return Ok(s.finish());
    }
    let mut typed_plan_receipt_v1 = None;
    let event = match event {
        RuntimeEvent::SdkTypedPlanReturnedV2 {
            effect_id,
            provenance,
            typed_object,
            typed_receipt,
            request,
            observation,
        } => {
            if !super::request::is_hybrid_typed_plan(&request)
                || !s.request_contract_matches(&request)
                || observation.raw_sha256.is_some()
                || observation.output_token_upper_bound.is_some()
                || (provenance == Provenance::OnDevice && observation.usage.is_some())
                || (request.mode == InferenceMode::OnlyInCloud && provenance != Provenance::InCloud)
                || (typed_receipt.candidate_count != 1
                    && (typed_object.is_some() || typed_receipt.sdk_finish.is_some()))
            {
                return Err(ErrorCode::InvalidState.into());
            }
            let object_bytes = typed_object
                .as_ref()
                .map(serde_json::to_vec)
                .transpose()
                .map_err(|_| ErrorCode::InternalError)?;
            if object_bytes
                .as_ref()
                .map(|bytes| crate::content::sha256(bytes))
                != typed_receipt.typed_object_sha256
            {
                return Err(ErrorCode::InvalidState.into());
            }
            let finish_reason = match typed_receipt.sdk_finish {
                Some(0) => FinishReason::Stop,
                Some(1) => FinishReason::MaxTokens,
                _ => FinishReason::Other,
            };
            // A returned preferred local response did not run its cloud fallback.
            // A cloud response cannot prove whether its failed local branch ran.
            let (observed_local, observed_cloud, verified_unused) = match provenance {
                Provenance::OnDevice => (1, 0, 1),
                Provenance::InCloud => (0, 1, 0),
                Provenance::Unknown => (0, 0, 0),
            };
            typed_plan_receipt_v1 = Some(typed_receipt);
            RuntimeEvent::SdkCompleted {
                effect_id,
                provenance,
                observed_local,
                observed_cloud,
                verified_unused,
                finish_reason,
                output: if object_bytes
                    .as_ref()
                    .is_some_and(|bytes| bytes.len() <= 65_536)
                {
                    typed_object
                        .filter(serde_json::Value::is_object)
                        .unwrap_or_default()
                } else {
                    serde_json::Value::Null
                },
                request,
                observation,
            }
        }
        RuntimeEvent::SdkTypedPlanReturnedV1 {
            effect_id,
            typed_object,
            typed_receipt,
            request,
            observation,
        } => {
            if !super::request::is_typed_plan(&request)
                || super::request::is_hybrid_typed_plan(&request)
                || !s.request_contract_matches(&request)
                || observation.raw_sha256.is_some()
                || observation.usage.is_some()
                || observation.returned_model_id.is_some()
                || observation.output_token_upper_bound.is_some()
                || (typed_receipt.candidate_count != 1
                    && (typed_object.is_some() || typed_receipt.sdk_finish.is_some()))
            {
                return Err(ErrorCode::InvalidState.into());
            }
            let object_bytes = typed_object
                .as_ref()
                .map(serde_json::to_vec)
                .transpose()
                .map_err(|_| ErrorCode::InternalError)?;
            if object_bytes
                .as_ref()
                .map(|bytes| crate::content::sha256(bytes))
                != typed_receipt.typed_object_sha256
            {
                return Err(ErrorCode::InvalidState.into());
            }
            let finish_reason = match typed_receipt.sdk_finish {
                Some(0) => FinishReason::Stop,
                Some(1) => FinishReason::MaxTokens,
                _ => FinishReason::Other,
            };
            typed_plan_receipt_v1 = Some(typed_receipt);
            RuntimeEvent::SdkCompleted {
                effect_id,
                provenance: Provenance::OnDevice,
                observed_local: 1,
                observed_cloud: 0,
                verified_unused: 0,
                finish_reason,
                output: if object_bytes
                    .as_ref()
                    .is_some_and(|bytes| bytes.len() <= 65_536)
                {
                    typed_object
                        .filter(serde_json::Value::is_object)
                        .unwrap_or_default()
                } else {
                    serde_json::Value::Null
                },
                request,
                observation,
            }
        }
        RuntimeEvent::SdkReturned { ref request, .. }
        | RuntimeEvent::SdkCompleted { ref request, .. }
            if super::request::is_typed_plan(request) =>
        {
            return Err(ErrorCode::InvalidState.into());
        }
        RuntimeEvent::SdkReturned {
            effect_id,
            provenance,
            observed_local,
            observed_cloud,
            verified_unused,
            finish_reason,
            raw_output,
            request,
            observation,
        } => RuntimeEvent::SdkCompleted {
            effect_id,
            provenance,
            observed_local,
            observed_cloud,
            verified_unused,
            finish_reason,
            output: if raw_output.len() <= 65_536 {
                serde_json::Value::String(raw_output)
            } else {
                serde_json::Value::Null
            },
            request,
            observation,
        },
        other => other,
    };
    if let (
        Some(sha256),
        RuntimeEvent::SdkCompleted { effect_id, .. } | RuntimeEvent::SdkFailed { effect_id, .. },
    ) = (&event_sha256, &event)
        && !matches!(&state.pending, Some(Effect::InvokeSdk { id, .. }) if id == effect_id)
    {
        let request = match &event {
            RuntimeEvent::SdkCompleted { request, .. } => Some(request.as_ref()),
            _ => None,
        };
        return match state.sdk_redelivery(effect_id, sha256, request)? {
            super::ledger::Redelivery::Unchanged => {
                let mut result = state.clone().finish();
                result.effect = None;
                Ok(result)
            }
            super::ledger::Redelivery::Late => {
                s.record_sdk_outcome(&event, sha256.clone(), false, now)?;
                Ok(s.finish())
            }
        };
    }
    let event = if let RuntimeEvent::EffectFailed { effect_id, error } = event {
        if state.pending.as_ref().map(Effect::id) != Some(effect_id.as_str())
            || s.host_failures.len() >= 64
        {
            return Err(ErrorCode::InvalidState.into());
        }
        s.host_failures.push(HostFailureRecord {
            effect_id: effect_id.clone(),
            error,
            observed_at_ms: now,
        });
        match s.pending.as_ref() {
            Some(Effect::MeasureInput { input_ref, .. }) => {
                let input_ref = input_ref.clone();
                s.pending = None;
                s.fail_inference(input_ref, "sdk_input_measurement_failed", false)?;
                return Ok(s.finish());
            }
            Some(Effect::InvokeSdk { .. }) => RuntimeEvent::SdkFailed {
                effect_id,
                error: SdkFailure::Unknown,
                no_dispatch_verified: false,
            },
            Some(Effect::RefreshAuthority { .. }) => {
                s.pending = None;
                s.status = RunStatus::Deferred;
                s.reason = Some("authority_unavailable".into());
                return Ok(s.finish());
            }
            Some(Effect::CancelOperation { .. } | Effect::ReleaseReservation { .. }) => {
                s.pending = None;
                s.status = RunStatus::CleanupFailed;
                // A recorded privacy violation stays the visible reason.
                if s.terminal_after_cleanup != Some(RunStatus::PrivacyViolation) {
                    s.reason = Some("cleanup_failed".into());
                }
                return Ok(s.finish());
            }
            Some(Effect::ReserveAttempts { .. }) => {
                s.stop(RunStatus::Failed);
                s.reason = Some("host_reservation_unknown".into());
                return Ok(s.finish());
            }
            Some(_) => {
                s.stop(RunStatus::Failed);
                s.reason = Some("host_effect_unknown".into());
                return Ok(s.finish());
            }
            None => return Err(ErrorCode::InvalidState.into()),
        }
    } else {
        event
    };
    if let RuntimeEvent::ReconcileReservation {
        reservation_id,
        receipt_id,
        observed_local,
        observed_cloud,
        verified_unused,
    } = event
    {
        s.reconcile(
            authority,
            &reservation_id,
            &receipt_id,
            [observed_local, observed_cloud, verified_unused],
            now,
        )?;
        // Accounting can be repaired after execution has expired. Publishing a
        // cached artifact still requires current source/consent authority,
        // independently of the old execution lease.
        if matches!(s.status, RunStatus::Completed | RunStatus::Partial) && s.policy_superseded() {
            s.status = RunStatus::Invalidated;
            s.reason = Some(SUPERSEDED_REASON.into());
        } else if matches!(s.status, RunStatus::Completed | RunStatus::Partial)
            && !s.revalidate_artifact_authority(authority, now)
        {
            s.status = RunStatus::Invalidated;
            s.reason = Some("artifact_authority_changed".into());
        }
        let mut result = s.finish();
        result.effect = None;
        return Ok(result);
    }
    // A cancelled/failed reservation can ACK after operation cleanup. Its
    // original owned intent remains in the ledger; never turn it into SDK work.
    if let RuntimeEvent::ReservationCommitted {
        effect_id,
        receipt_id,
    } = &event
        && (s.terminal() || s.cleanup_pending())
    {
        if !field(receipt_id) {
            return Err(ErrorCode::InvalidState.into());
        }
        let reservation = s
            .reservations
            .iter_mut()
            .find(|r| r.id == *effect_id && r.receipt_id.is_none() && r.unknown > 0)
            .ok_or(ErrorCode::InvalidState)?;
        reservation.receipt_id = Some(receipt_id.clone());
        if s.terminal_after_cleanup.is_none() {
            s.terminal_after_cleanup = Some(s.status);
        }
        s.reservation_receipt = Some(receipt_id.clone());
        s.pending =
            Some(s.release_effect(receipt_id.clone(), ReservationDisposition::VerifiedUnused));
        return Ok(s.finish());
    }
    if let RuntimeEvent::CleanupFinished { effect_id, success } = event {
        if !s.cleanup_pending() || s.pending.as_ref().map(Effect::id) != Some(effect_id.as_str()) {
            return Err(ErrorCode::InvalidState.into());
        }
        let release = match &s.pending {
            Some(Effect::ReleaseReservation {
                receipt_id,
                reservation_id,
                disposition,
                ..
            }) => Some((receipt_id.clone(), reservation_id.clone(), *disposition)),
            _ => None,
        };
        s.pending = None;
        if success {
            if let Some((receipt_id, reservation_id, disposition)) = &release {
                let r = s
                    .reservations
                    .iter_mut()
                    .find(|r| {
                        r.receipt_id.as_ref() == Some(receipt_id)
                            && (reservation_id.is_empty() || r.id == *reservation_id)
                    })
                    .ok_or(ErrorCode::InvalidState)?;
                if *disposition == ReservationDisposition::VerifiedUnused {
                    // No SDK effect was emitted, or the SDK supplied a verified
                    // no-dispatch outcome. Store release ACK completes the proof.
                    r.verified_unused += r.reserved + r.unknown;
                    s.ledger.reserved -= r.reserved;
                    s.ledger.unknown -= r.unknown;
                    r.reserved = 0;
                    r.unknown = 0;
                } else {
                    r.unknown += r.reserved;
                    s.ledger.unknown += r.reserved;
                    s.ledger.reserved -= r.reserved;
                    r.reserved = 0;
                }
            } else if let Some(receipt) = s.reservation_receipt.clone() {
                // Cancellation closes the Store permit, but an SDK that might
                // have run remains charged UNKNOWN. Never refund on OS cancel.
                s.cleanup_target = None;
                s.pending =
                    Some(s.release_effect(receipt, ReservationDisposition::UnknownConsumption));
                s.status = RunStatus::Cancelling;
                return Ok(s.finish());
            }
            s.cleanup_target = None;
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.status = s
                .terminal_after_cleanup
                .take()
                .unwrap_or(RunStatus::Cancelled);
            if s.status == RunStatus::PrivacyViolation {
                // A cleanup failure on the way cannot replace the violation.
                s.reason = Some("unexpected_cloud_inference".into());
            }
            if release.is_some() {
                s.reservation_receipt = None;
                s.permit_expires_at_ms = None;
                if s.status == RunStatus::Failed && s.current_task() == Some(Task::Explain) {
                    if now >= s.deadline() {
                        s.status = RunStatus::Expired;
                    } else if !s.authority_matches(authority, now) {
                        s.status = RunStatus::Invalidated;
                    } else {
                        let reason = s.reason.clone().ok_or(ErrorCode::InvalidState)?;
                        s.fail_inference(s.current_input_ref(Task::Explain), &reason, false)?;
                    }
                }
            }
        } else {
            s.status = RunStatus::CleanupFailed;
        }
        return Ok(s.finish());
    }
    if matches!(event, RuntimeEvent::RetryCleanup {}) {
        // A claimed cleanup whose outcome was lost (host crash) is never
        // re-executed under its claimed id. After the original absolute
        // deadline the same idempotent cleanup may be reissued explicitly.
        let stranded = s.cleanup_pending() && now >= s.deadline();
        // A live (non-stranded) cleanup outbox is never reissued.
        let failed = s.status == RunStatus::CleanupFailed && s.pending.is_none();
        if !failed && !stranded {
            return Err(ErrorCode::InvalidState.into());
        }
        let target = if stranded {
            s.pending.as_ref()
        } else {
            s.cleanup_target.as_ref()
        }
        .ok_or(ErrorCode::InvalidState)?;
        let id = s.id();
        s.pending = Some(match target {
            Effect::CancelOperation {
                target_effect_id, ..
            } => Effect::CancelOperation {
                id,
                target_effect_id: target_effect_id.clone(),
            },
            Effect::ReleaseReservation {
                receipt_id,
                reservation_id,
                disposition,
                ..
            } => Effect::ReleaseReservation {
                id,
                receipt_id: receipt_id.clone(),
                reservation_id: reservation_id.clone(),
                disposition: *disposition,
            },
            _ => return Err(ErrorCode::InvalidState.into()),
        });
        // A release already recorded with its terminal status keeps it.
        if !(stranded && s.terminal() && s.status != RunStatus::CleanupFailed) {
            s.status = RunStatus::Cancelling;
        }
        return Ok(s.finish());
    }
    if matches!(event, RuntimeEvent::ContinuePartial {}) {
        if !s.can_continue() {
            return Err(ErrorCode::InvalidState.into());
        }
        if now >= s.spec.lease.expires_at_ms || !s.authority_matches(authority, now) {
            s.stop(RunStatus::Invalidated);
        } else if now >= s.deadline() {
            s.stop(RunStatus::Expired);
        } else {
            let input_ref = super::media::step_media(
                &s.spec,
                s.current_task().ok_or(ErrorCode::InvalidState)?,
                s.step_index,
            )
            .and_then(|m| m.audio_segments.first().map(|a| a.id.clone()))
            .unwrap_or_else(|| s.spec.input_ref.clone());
            s.omit_current(input_ref);
            s.step_index += 1;
            s.reason = None;
            s.last_server_sequence = authority.server_sequence;
            s.next_effect();
        }
        return Ok(s.finish());
    }
    if let RuntimeEvent::HostCompleted {
        effect_id,
        receipt_id,
        ..
    } = &event
        && s.interrupted_host_effect_id.as_ref() == Some(effect_id)
        && s.cleanup_pending()
    {
        // The cleanup outbox is live: applying the fact now would bump the
        // revision under the pending cleanup id. The host has journaled it;
        // Core projects it once the cleanup has finished (`recovery_effects`).
        if !field(receipt_id) {
            return Err(ErrorCode::InvalidState.into());
        }
        let mut result = state.clone().finish();
        result.effect = None;
        return Ok(result);
    }
    if let RuntimeEvent::HostCompleted {
        effect_id,
        success: true,
        receipt_id,
        ..
    } = &event
        && s.interrupted_host_effect_id.as_ref() == Some(effect_id)
    {
        if !field(receipt_id)
            || s.host_completions.len() >= 64
            || s.host_completions.iter().any(|c| c.effect_id == *effect_id)
        {
            return Err(ErrorCode::InvalidState.into());
        }
        s.host_completions.push(HostCompletionRecord {
            effect_id: effect_id.clone(),
            receipt_id: receipt_id.clone(),
            observed_at_ms: now,
        });
        s.interrupted_host_effect_id = None;
        // Keep an existing reason (e.g. `cleanup_failed`); the receipt above
        // is the durable record of this fact.
        if s.reason.is_none() {
            s.reason = Some("completed_after_execution_authority_ended".into());
        }
        // An already emitted cancellation may still ACK, but cannot undo this
        // fact. Do not publish its read payload or start another operation.
        s.interrupted_host_effect_kind = None;
        return Ok(s.finish());
    }
    if let RuntimeEvent::HostCompleted {
        effect_id,
        success: false,
        receipt_id,
        ..
    } = &event
        && s.interrupted_host_effect_id.as_ref() == Some(effect_id)
    {
        // A definitive late failure is the same single fact: nothing was
        // applied. Retain it without publishing, refunding or a new operation.
        if !field(receipt_id) {
            return Err(ErrorCode::InvalidState.into());
        }
        // The bounded record may be full; the single fact still settles the
        // interrupted effect so it is never projected again.
        if s.host_failures.len() < 64 {
            s.host_failures.push(HostFailureRecord {
                effect_id: effect_id.clone(),
                error: HostFailure::Unknown,
                observed_at_ms: now,
            });
        }
        s.interrupted_host_effect_id = None;
        s.interrupted_host_effect_kind = None;
        if s.reason.is_none() {
            s.reason = Some("failed_after_execution_authority_ended".into());
        }
        return Ok(s.finish());
    }
    if matches!(event, RuntimeEvent::Tick {}) && (s.cleanup_pending() || s.terminal()) {
        // A freshness check cannot change cleanup or a terminal state.
        let mut result = state.clone().finish();
        result.effect = None;
        return Ok(result);
    }
    if s.cleanup_pending() || s.terminal() {
        return Err(ErrorCode::InvalidState.into());
    }
    if matches!(event, RuntimeEvent::Cancel {}) {
        s.stop(RunStatus::Cancelled);
        s.classify(InferenceErrorClass::Cancelled);
        return Ok(s.finish());
    }
    if let RuntimeEvent::ReservationCommitted {
        effect_id,
        receipt_id,
    } = &event
        && matches!(&s.pending, Some(Effect::ReserveAttempts { id, .. }) if id == effect_id)
    {
        if !field(receipt_id) {
            return Err(ErrorCode::InvalidState.into());
        }
        s.reservation_receipt = Some(receipt_id.clone());
        s.reservations
            .iter_mut()
            .find(|r| r.id == *effect_id)
            .ok_or(ErrorCode::InvalidState)?
            .receipt_id = Some(receipt_id.clone());
    }
    // D5: a changed memo target revision alone is a user edit, not a veto;
    // a checked memo result becomes a separate proposal (below). Scope,
    // consent, authority, lease or an invalid target still invalidate.
    let target_state = s.memo_target_state(authority);
    let (publication_veto, veto_class) = if now >= s.spec.lease.expires_at_ms {
        (Some(RunStatus::Invalidated), InferenceErrorClass::Expired)
    } else if now >= s.deadline() {
        (Some(RunStatus::Expired), InferenceErrorClass::Expired)
    } else if !s.authority_matches(authority, now) || target_state == TargetState::Invalid {
        (
            Some(RunStatus::Invalidated),
            InferenceErrorClass::StaleRevision,
        )
    } else {
        (None, InferenceErrorClass::StaleRevision)
    };
    if let Some(terminal) = publication_veto {
        s.classify(veto_class);
        if let RuntimeEvent::HostCompleted {
            effect_id,
            success: true,
            receipt_id,
            ..
        } = &event
            && matches!(&s.pending,
                Some(Effect::ReadTool { id, .. } | Effect::SearchSources { id, .. }
                    | Effect::StoreOriginal { id, .. } | Effect::Synchronize { id, .. }
                    | Effect::Export { id, .. } | Effect::CommitArtifact { id, .. }) if id == effect_id)
        {
            if !field(receipt_id) || s.host_completions.len() >= 64 {
                return Err(ErrorCode::InvalidState.into());
            }
            s.host_completions.push(HostCompletionRecord {
                effect_id: effect_id.clone(),
                receipt_id: receipt_id.clone(),
                observed_at_ms: now,
            });
            s.pending = None;
            s.status = terminal;
            s.reason = Some("completed_after_execution_authority_ended".into());
            return Ok(s.finish());
        }
        // A definitive Store rejection proves the reservation never existed:
        // settle it unused instead of booking UNKNOWN and cancelling it.
        if let RuntimeEvent::ReservationRejected { effect_id } = &event
            && matches!(&s.pending, Some(Effect::ReserveAttempts { id, .. }) if id == effect_id)
        {
            s.settle_reservation(0, 0, s.ledger.reserved);
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.pending = None;
            s.stop(terminal);
            s.reason = Some("reservation_rejected".into());
            return Ok(s.finish());
        }
        // A matching completed operation is no longer cancellable. Retain its
        // observed consumption/identity before withholding all result content.
        if !matches!(
            event,
            RuntimeEvent::SdkCompleted { .. } | RuntimeEvent::SdkFailed { .. }
        ) {
            s.stop(terminal);
            return Ok(s.finish());
        }
    } else {
        s.last_server_sequence = authority.server_sequence;
        if !s.spec.memo_targets.is_empty() {
            s.memo_target_observed = s
                .spec
                .memo_targets
                .iter()
                .filter_map(|base| {
                    authority
                        .memo_targets
                        .iter()
                        .find(|t| t.target_ref == base.target_ref)
                        .cloned()
                })
                .collect();
        }
        // D5 race: an edit observed after memo validation but before the
        // commit ACK still turns the checked drafts into a proposal. A commit
        // not yet executed is reissued with that artifact.
        if target_state == TargetState::Edited
            && let Some(Effect::CommitArtifact { id, input_ref, .. }) = s.pending.clone()
        {
            let acknowledged = matches!(&event,
                RuntimeEvent::HostCompleted { effect_id, success: true, .. } if *effect_id == id);
            // Only this commit's ACK or a freshness Tick (prepare path) acts
            // here; a foreign or failed event is handled as before.
            let tick = matches!(event, RuntimeEvent::Tick {});
            if (acknowledged || tick) && s.propose_memo(authority) && tick {
                s.pending = Some(Effect::CommitArtifact {
                    id: s.id(),
                    input_ref,
                    artifact: Box::new(s.artifact.publishable()),
                });
                s.status = RunStatus::AwaitingHost;
                return Ok(s.finish());
            }
        }
    }
    // The applied outcome of the pending InvokeSdk; a host-reported failure
    // is recorded as the UNKNOWN `sdk_failed` Core applies for it.
    if let RuntimeEvent::SdkCompleted { effect_id, .. } | RuntimeEvent::SdkFailed { effect_id, .. } =
        &event
        && matches!(&s.pending, Some(Effect::InvokeSdk { id, .. }) if id == effect_id)
    {
        let sha256 = match event_sha256 {
            Some(sha256) => sha256,
            None => crate::content::sha256(
                &serde_json::to_vec(&event).map_err(|_| ErrorCode::InternalError)?,
            ),
        };
        s.record_sdk_outcome(&event, sha256, true, now)?;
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
            request,
            observation,
        } => {
            if !matches!(&s.pending,Some(Effect::InvokeSdk{id,request: expected,..}) if id==&effect_id && expected == &request)
            {
                return Err(ErrorCode::InvalidState.into());
            }
            let input_ref = match &s.pending {
                Some(Effect::InvokeSdk { input_ref, .. }) => input_ref.clone(),
                _ => return Err(ErrorCode::InvalidState.into()),
            };
            let media = request.media.clone();
            // A request stored before schema ids is completed under its own
            // contract only if its hashed content is a genuine pre-A1 payload.
            let pre_a1 = s.pre_a1_request(&request)?;
            let observed_identity_valid =
                observation_matches(&request, &observation, provenance, now)
                    && super::request::is_typed_plan(&request) == typed_plan_receipt_v1.is_some();
            let output_admission = if request.surface == super::Surface::FirebaseWeb
                && provenance == Provenance::OnDevice
            {
                super::input::output_admission(&request, &observation, &output, now)?
            } else {
                "output_verified"
            };
            s.traces.push(InferenceTrace {
                request: TraceRequest::from(request.as_ref()),
                observation: Some(*observation),
                typed_plan_receipt_v1,
                provenance,
                observed_local,
                observed_cloud,
                verified_unused,
                finish_reason: Some(finish_reason),
                error: None,
            });
            let task = s.current_task().ok_or(ErrorCode::InvalidState)?;
            let reserved = s.ledger.reserved;
            let cloud_reserved = s.ledger.cloud_reserved;
            let total =
                u32::from(observed_local) + u32::from(observed_cloud) + u32::from(verified_unused);
            let valid_counts = total <= u32::from(reserved);
            s.settle_reservation(
                observed_local,
                observed_cloud,
                if valid_counts { verified_unused } else { 0 },
            );
            let observed = if valid_counts {
                observed_local + observed_cloud
            } else {
                0
            };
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
                || (provenance == Provenance::InCloud
                    && (!s.spec.scope.cloud_ai || cloud_reserved == 0))
            {
                s.status = RunStatus::PrivacyViolation;
                s.reason = Some("unexpected_cloud_inference".into());
                return Ok(s.finish());
            }
            if let Some(terminal) = publication_veto {
                s.status = terminal;
                s.reason = Some("completed_after_execution_authority_ended".into());
                return Ok(s.finish());
            }
            if !super::input::admission_matches(&s, &request) {
                s.fail_inference(input_ref, "input_not_admitted", true)?;
                return Ok(s.finish());
            }
            if !valid_counts
                || !observed_identity_valid
                || observed == 0
                || provenance == Provenance::Unknown
                || (provenance == Provenance::OnDevice && observed_local == 0)
                || (provenance == Provenance::InCloud && observed_cloud == 0)
                || finish_reason != FinishReason::Stop
            {
                match finish_reason {
                    FinishReason::Safety => s.classify(InferenceErrorClass::Refusal),
                    FinishReason::MaxTokens => s.classify(InferenceErrorClass::SchemaViolation),
                    FinishReason::Stop | FinishReason::Other => {}
                }
                s.fail_inference(input_ref, "unverifiable_or_incomplete_inference", true)?;
                return Ok(s.finish());
            }
            if output_admission != "output_verified" {
                s.fail_inference(input_ref, output_admission, true)?;
                return Ok(s.finish());
            }
            let allowed = if matches!(task, Task::Explain | Task::Prepare) {
                s.artifact.explain_packet.as_ref().map_or_else(
                    || s.artifact.sources.clone(),
                    |p| p.cards.iter().map(|c| c.source.clone()).collect(),
                )
            } else {
                s.spec.scope.sources.clone()
            };
            let parsed = match output {
                serde_json::Value::String(raw) => serde_json::from_str::<serde_json::Value>(&raw),
                other => Ok(other),
            }
            .map_err(|_| InferenceError::of(InferenceErrorClass::SchemaViolation));
            let targets = super::request::memo_target_refs(&s.spec);
            let context = OutputContext {
                input_ref: &input_ref,
                allowed: &allowed,
                records: &s.spec.records,
                locale: s.spec.locale,
                source_revision: Some(s.spec.scope.source_revision),
                targets: &targets,
            };
            match parsed.and_then(|raw| {
                if pre_a1 {
                    super::validate_pre_a1_output(task, raw, &context, &mut s.artifact)
                } else {
                    serde_json::from_value(raw)
                        .map_err(|_| InferenceError::of(InferenceErrorClass::SchemaViolation))
                        .and_then(|output| {
                            validate_task_output(task, output, &context, &mut s.artifact)
                        })
                }
            }) {
                Ok(reads) => {
                    if task == Task::Memo && target_state == TargetState::Edited {
                        // D5: never overwrite the user's edit with this result.
                        s.propose_memo(authority);
                    }
                    s.read_queue = reads;
                    if matches!(task, Task::PttAsr | Task::CaptureAsr)
                        && let Some(last) = s.artifact.transcripts.last_mut()
                    {
                        last.anchor = media.and_then(|m| m.audio_segments.into_iter().next());
                    } else if task == Task::Vision
                        && let Some(last) = s.artifact.transcripts.last_mut()
                    {
                        last.frame_refs = media.map_or_else(Vec::new, |m| m.frames);
                    }
                }
                Err(violation) => {
                    s.inference_error = Some(violation);
                    s.fail_inference(input_ref, "invalid_task_output", true)?;
                    return Ok(s.finish());
                }
            }
            if task == Task::PttAsr {
                s.ptt_query = s.artifact.transcripts.last().map(|item| item.text.clone());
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
            if publication_veto.is_none()
                && let Some(class) = sdk_failure_class(error)
            {
                s.classify(class);
            }
            let mut failed_input_ref = s.spec.input_ref.clone();
            if let Some(Effect::InvokeSdk {
                request, input_ref, ..
            }) = &s.pending
            {
                failed_input_ref = input_ref.clone();
                s.traces.push(InferenceTrace {
                    request: TraceRequest::from(request.as_ref()),
                    observation: None,
                    typed_plan_receipt_v1: None,
                    provenance: Provenance::Unknown,
                    observed_local: 0,
                    observed_cloud: 0,
                    verified_unused: if no_dispatch_verified {
                        s.ledger.reserved
                    } else {
                        0
                    },
                    finish_reason: None,
                    error: Some(error),
                });
            }
            if !no_dispatch_verified {
                s.ledger.unknown += s.ledger.reserved;
            }
            if no_dispatch_verified {
                // SDK non-dispatch does not release the Store's permit. Wait
                // for that cleanup ACK before returning capacity or publishing
                // a deterministic explanation.
                let receipt_id = s
                    .reservation_receipt
                    .clone()
                    .ok_or(ErrorCode::InvalidState)?;
                s.status = publication_veto.unwrap_or(RunStatus::Failed);
                s.reason = Some(format!(
                    "sdk_{}",
                    serde_json::to_value(error)
                        .map_err(|_| ErrorCode::InternalError)?
                        .as_str()
                        .ok_or(ErrorCode::InternalError)?
                ));
                s.omit_current(failed_input_ref);
                s.terminal_after_cleanup = Some(s.status);
                s.pending =
                    Some(s.release_effect(receipt_id, ReservationDisposition::VerifiedUnused));
                return Ok(s.finish());
            }
            s.settle_reservation(
                0,
                0,
                if no_dispatch_verified {
                    s.ledger.reserved
                } else {
                    0
                },
            );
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
            s.permit_expires_at_ms = None;
            if let Some(terminal) = publication_veto {
                s.status = terminal;
                return Ok(s.finish());
            }
            let reason = s.reason.clone().ok_or(ErrorCode::InvalidState)?;
            s.fail_inference(failed_input_ref, &reason, false)?;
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
            let allowed = match &s.pending {
                Some(Effect::ReadTool { command, .. }) => &command.sources,
                _ => &s.spec.scope.sources,
            };
            if records.len() > 128
                || records.iter().enumerate().any(|(i, r)| {
                    !allowed.contains(&SourceRef {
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
                if records.iter().any(|record| {
                    !content_matches(record, &s.spec.scope.source_versions)
                        || s.spec.records.iter().any(|old| {
                            old.original.id == record.original.id
                                && (old.original != record.original
                                    || (old.content.is_some() && record.content.is_none()))
                        })
                }) {
                    s.pending = None;
                    s.status = RunStatus::Failed;
                    s.reason = Some("content_snapshot_mismatch".into());
                    return Ok(s.finish());
                }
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
            s.host_completions.push(HostCompletionRecord {
                effect_id,
                receipt_id: receipt_id.clone(),
                observed_at_ms: now,
            });
            if let Some(Effect::ReadTool { command, .. }) = &s.pending {
                for record in &records {
                    let source = SourceRef {
                        original_id: record.original.id.clone(),
                        revision: record.revision,
                    };
                    if !s.artifact.sources.contains(&source) {
                        s.artifact.sources.push(source);
                    }
                    if let Some(old) = s
                        .spec
                        .records
                        .iter_mut()
                        .find(|r| r.original.id == record.original.id)
                    {
                        *old = record.clone();
                    }
                }
                s.artifact.read_results.push(ReadResult {
                    command: command.clone(),
                    records,
                    receipt_id,
                });
                s.next_effect();
            } else if matches!(s.pending, Some(Effect::SearchSources { .. })) {
                let sources = records
                    .iter()
                    .map(|record| SourceRef {
                        original_id: record.original.id.clone(),
                        revision: record.revision,
                    })
                    .collect::<Vec<_>>();
                s.artifact.sources = sources.clone();
                s.artifact.read_results.push(ReadResult {
                    command: super::ReadCommand {
                        tool: super::ReadTool::SearchSources,
                        sources,
                    },
                    records,
                    receipt_id,
                });
                s.pending = None;
                s.status = RunStatus::Completed;
            } else {
                s.pending = None;
                s.status = if s.artifact.omissions.is_empty() {
                    RunStatus::Completed
                } else {
                    RunStatus::Partial
                };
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
            // An Android text question answers the same way on the device and through Cloud AI.
            let android_text_question = s.spec.kind == WorkflowKind::TextGoal
                && s.spec.policies.iter().any(|policy| {
                    policy.task == Task::Plan
                        && policy.host.platform == super::Platform::Android
                        && policy.host.surface == super::Surface::FirebaseAndroid
                });
            // The normal Chrome Companion also answers a question over an explicitly offered reading.
            // Reuse the checked source projection; a reference needs no invented place or visit.
            let grounded_text_question = android_text_question
                || (s.spec.kind == WorkflowKind::TextGoal
                    && s.spec.policies.iter().any(|policy| {
                        policy.task == Task::Plan
                            && policy.host.platform == super::Platform::Ios
                            && policy.host.surface == super::Surface::FirebaseApple
                            && policy.host.sdk_version == "13.2.0"
                    }))
                || (s.spec.kind == WorkflowKind::TextGoal
                    && s.spec.policies.iter().any(|policy| {
                        policy.task == Task::Plan
                            && policy.host.platform == super::Platform::Chrome
                            && policy.host.surface == super::Surface::FirebaseWeb
                            && policy.transport_id == "web-fetch-single"
                    }));
            let typed_local_question = android_text_question
                && s.spec.policies.iter().any(|policy| {
                    policy.task == Task::Plan
                        && policy.mode == InferenceMode::OnlyOnDevice
                        && policy.transport_id == super::request::TYPED_PLAN_TRANSPORT
                });
            if typed_local_question
                && task == Task::Plan
                && s.spec.scope.sources.is_empty()
                && s.input_request.is_none()
                && s.ledger.logical_calls == 0
            {
                s.artifact.answer = Some(super::answers::template_answer(
                    &s.spec.records,
                    &[],
                    "no_scoped_sources",
                )?);
                s.step_index += 2;
                s.next_effect();
                return Ok(s.finish());
            }
            if matches!(task, Task::Explain | Task::Prepare) {
                s.artifact.explain_packet =
                    super::build_explain_packet(s.query_spec().as_ref(), &s.artifact)?;
            }
            // A Cloud AI explanation of an Android text question that read no
            // original cannot change its answer: there is no read source to
            // judge, so a paid model call would only restate missing evidence.
            let unread_cloud_explanation = android_text_question
                && task == Task::Explain
                && s.spec.scope.cloud_ai
                && s.artifact.sources.is_empty();
            // The registered literal policy has no free-form model wording.
            // Returning a Core-approved string to an SDK only to echo it adds
            // cost and cannot establish model quality. Render the current
            // packet directly, including the zero-focus case.
            if task == Task::Explain
                && (s.artifact.explain_packet.is_some()
                    || unread_cloud_explanation
                    || s.traces.iter().any(|trace| {
                        trace.typed_plan_receipt_v1.is_some()
                            && trace.finish_reason == Some(FinishReason::Stop)
                    }))
            {
                // The answer is judged over every actually read source, not only
                // the ≤8 display cards: an omitted card can hold the confirmation.
                let mut answer = super::answers::template_answer(
                    &s.spec.records,
                    &s.artifact.sources,
                    if s.artifact.explain_packet.is_none() && unread_cloud_explanation {
                        "no_read_sources"
                    } else {
                        "literal_projection"
                    },
                )?;
                if let Some(packet) = &s.artifact.explain_packet {
                    s.artifact.explanations = super::template_lines(packet);
                    // Keep conflicting actual-read originals visible in the answer as well as
                    // the packet. The model focus limit must not hide a tied code by read order.
                    if grounded_text_question
                        && answer.status == crate::AnswerStatus::InsufficientEvidence
                    {
                        let focused = packet
                            .cards
                            .iter()
                            .filter(|card| {
                                card.focus
                                    || (card.evidence.is_some()
                                        && card.hold_reason.as_deref()
                                            == Some("matching_records_differ"))
                            })
                            .collect::<Vec<_>>();
                        if !focused.is_empty() {
                            answer.status = crate::AnswerStatus::GroundedEvidence;
                            answer.sources =
                                focused.iter().map(|card| card.source.clone()).collect();
                            answer.message = focused
                                .iter()
                                .map(|card| card.allowed_body.as_str())
                                .collect::<Vec<_>>()
                                .join("\n");
                            answer.reason = None;
                        }
                    }
                }
                s.artifact.answer = Some(answer);
                s.step_index += 1;
                s.next_effect();
                return Ok(s.finish());
            }
            let mut p = s
                .spec
                .policies
                .iter()
                .find(|p| p.task == task)
                .ok_or(ErrorCode::InvalidState)?
                .clone();
            p.cloud_allowed &= s.spec.scope.cloud_ai;
            if s.local_input_unavailable {
                p.host.local_ready = false;
            }
            p.remaining_goal_attempts = p.remaining_goal_attempts.min(s.remaining());
            // Text/voice stage counts are logical steps. Verified SDK fallback
            // may consume the remaining Goal budget; Capture has separate hard
            // ASR/OCR/memo dispatch caps, so each of its selected steps stays1.
            let stage_limit = if s.spec.kind == WorkflowKind::Capture {
                1
            } else {
                s.ledger.limit
            };
            p.remaining_stage_attempts = p.remaining_stage_attempts.min(stage_limit);
            let selection = select_policy(&p);
            // A locale the profile has not verified for this host is refused
            // before measure_input: no token count, no dispatch, no translation.
            let blocked = if !language_supported(&p, s.spec.locale) {
                Some((
                    "unsupported_language".to_owned(),
                    Some(InferenceErrorClass::UnsupportedLanguage),
                ))
            } else if selection.status != PolicyStatus::Ready {
                Some((
                    serde_json::to_value(selection.reason)
                        .map_err(|_| ErrorCode::InternalError)?
                        .as_str()
                        .ok_or(ErrorCode::InternalError)?
                        .to_owned(),
                    selection_class(selection.reason),
                ))
            } else {
                None
            };
            if let Some((_, Some(class))) = &blocked {
                s.classify(*class);
            }
            if let Some((reason, _)) = blocked.clone()
                && task == Task::Explain
            {
                if let Some(packet) = &s.artifact.explain_packet {
                    s.artifact.explanations = super::template_lines(packet);
                }
                s.artifact.answer = Some(super::answers::template_answer(
                    &s.spec.records,
                    &s.artifact.sources,
                    &reason,
                )?);
                s.artifact.omissions.push(OmittedStep {
                    task,
                    step_index: s.step_index,
                    input_ref: s.current_input_ref(task),
                    reason: format!("explain_{reason}"),
                });
                s.selection = Some(selection);
                s.step_index += 1;
                s.next_effect();
                return Ok(s.finish());
            }
            if let Some((reason, _)) = blocked {
                s.status = RunStatus::Deferred;
                s.reason = Some(reason);
                s.selection = Some(selection);
                s.pending = None;
                return Ok(s.finish());
            }
            // Admit mandatory remaining inference before any paid step. Explain
            // has a deterministic current-evidence alternative (§12.1); it never
            // forces another inference call or a Goal budget reset.
            let mut required = 0u32;
            for future_task in step_tasks(&s.spec)
                .into_iter()
                .skip(usize::from(s.step_index))
            {
                if future_task == Task::Explain {
                    continue;
                }
                let mut future = s
                    .spec
                    .policies
                    .iter()
                    .find(|p| p.task == future_task)
                    .ok_or(ErrorCode::InvalidState)?
                    .clone();
                future.cloud_allowed &= s.spec.scope.cloud_ai;
                if s.local_input_unavailable {
                    future.host.local_ready = false;
                }
                future.remaining_goal_attempts = future.remaining_goal_attempts.min(s.remaining());
                future.remaining_stage_attempts = future.remaining_stage_attempts.min(stage_limit);
                if !language_supported(&future, s.spec.locale) {
                    s.status = RunStatus::Deferred;
                    s.reason = Some("unsupported_language".into());
                    s.classify(InferenceErrorClass::UnsupportedLanguage);
                    s.selection = Some(selection);
                    s.pending = None;
                    return Ok(s.finish());
                }
                let future_selection = select_policy(&future);
                // A Capture step blocked for a reason that offers explicit
                // partial continuation is omittable, so it defers only when it
                // is reached and never discards the ready current step. Any
                // other blocked step still stops the run before paid work.
                let future_reason = serde_json::to_value(future_selection.reason)
                    .map_err(|_| ErrorCode::InternalError)?;
                if future_selection.status != PolicyStatus::Ready
                    && s.spec.kind == WorkflowKind::Capture
                    && future_reason.as_str().is_some_and(continuable_reason)
                {
                    continue;
                }
                if future_selection.status != PolicyStatus::Ready {
                    if let Some(class) = selection_class(future_selection.reason) {
                        s.classify(class);
                    }
                    s.status = RunStatus::Deferred;
                    s.reason = Some(
                        serde_json::to_value(future_selection.reason)
                            .map_err(|_| ErrorCode::InternalError)?
                            .as_str()
                            .ok_or(ErrorCode::InternalError)?
                            .into(),
                    );
                    s.selection = Some(future_selection);
                    s.pending = None;
                    return Ok(s.finish());
                }
                required += u32::from(future_selection.reserved_attempts);
            }
            if required > u32::from(s.remaining()) {
                s.status = RunStatus::Deferred;
                s.reason = Some("goal_route_budget_exceeded".into());
                s.selection = Some(selection);
                s.pending = None;
                return Ok(s.finish());
            }
            let payload = match super::request::build_payload(
                s.query_spec().as_ref(),
                &s.artifact,
                task,
                s.step_index,
                &s.current_input_ref(task),
                None,
            ) {
                Ok(payload) => payload,
                Err(_) => {
                    s.status = RunStatus::Deferred;
                    s.reason = Some("request_envelope_exceeded".into());
                    s.pending = None;
                    return Ok(s.finish());
                }
            };
            let mode = selection.mode.ok_or(ErrorCode::InvalidState)?;
            let (schema_id, locale, source_revision, base_revisions) = s.bound_request_fields(task);
            let request = RequestIdentity {
                run_id: s.spec.run_id.clone(),
                effect_id: s.id(),
                step_index: s.step_index,
                lease_generation: s.spec.lease.generation,
                scope_digest: s.spec.scope.digest.clone(),
                epoch: s.spec.scope.epoch,
                source_versions: s.spec.scope.source_versions.clone(),
                surface: p.host.surface,
                sdk_version: p.host.sdk_version.clone(),
                model_profile: p.model_profile.clone().ok_or(ErrorCode::InvalidState)?,
                transport_id: p.transport_id.clone(),
                mode,
                task,
                dispatched_at_ms: now,
                deadline_ms: s.deadline(),
                media: super::media::step_media(&s.spec, task, s.step_index),
                reservation_id: "unreserved".into(),
                payload,
                query_digest: s.query_digest(task),
                envelope: p.input.clone(),
                local_api_unavailable: mode == InferenceMode::PreferOnDevice
                    && super::policy::sdk_cloud_fallback(&p),
                schema_id,
                locale,
                source_revision,
                base_revisions,
            };
            s.input_request = None;
            s.input_measurements.clear();
            s.pending = Some(Effect::MeasureInput {
                id: s.id(),
                task,
                mode,
                input_ref: s.current_input_ref(task),
                request: Box::new(request),
            });
            s.selection = Some(selection);
            s.status = RunStatus::AwaitingInputMeasurement;
        }
        RuntimeEvent::InputMeasured {
            effect_id,
            measurements,
        } => {
            if measurements.len() > 2 {
                return Err(ErrorCode::InvalidField.into());
            }
            let Some(Effect::MeasureInput {
                id,
                request,
                input_ref,
                ..
            }) = &s.pending
            else {
                return Err(ErrorCode::InvalidState.into());
            };
            if *id != effect_id {
                return Err(ErrorCode::InvalidState.into());
            }
            let request = request.clone();
            let input_ref = input_ref.clone();
            let admission = super::admit_input(state, expected, now, authority, &measurements)?;
            s.input_request = Some(request.clone());
            s.input_measurements = measurements;
            s.pending = None;
            if !admission.permitted {
                s.fail_inference(input_ref, admission.reason, false)?;
                return Ok(s.finish());
            }
            let selection = s.selection.as_ref().ok_or(ErrorCode::InvalidState)?.clone();
            let intent = s.intent_for(&request)?;
            let expires = now.saturating_add(30_000).min(s.deadline());
            s.ledger.reserved = selection.reserved_attempts;
            s.ledger.cloud_reserved = selection.reserved_cloud_attempts;
            s.new_reservation(
                s.id(),
                selection.reserved_attempts,
                selection.reserved_cloud_attempts,
                intent.clone(),
            );
            s.pending = Some(Effect::ReserveAttempts {
                id: s.id(),
                attempts: selection.reserved_attempts,
                cloud_attempts: selection.reserved_cloud_attempts,
                permit_expires_at_ms: expires,
                intent: Box::new(intent),
            });
            s.permit_expires_at_ms = Some(expires);
            s.status = RunStatus::AwaitingReservation;
        }
        RuntimeEvent::InputMeasurementFailed {
            effect_id,
            error,
            local_unavailable,
        } => {
            let Some(Effect::MeasureInput {
                id,
                input_ref,
                request,
                ..
            }) = &s.pending
            else {
                return Err(ErrorCode::InvalidState.into());
            };
            if *id != effect_id {
                return Err(ErrorCode::InvalidState.into());
            }
            if local_unavailable
                && error == SdkFailure::Unsupported
                && matches!(
                    request.mode,
                    InferenceMode::PreferOnDevice | InferenceMode::PreferInCloud
                )
                && s.spec.scope.cloud_ai
                && !s.local_input_unavailable
            {
                // The port observed unavailability while measuring the local
                // route, before cloud count or generation. Refresh authority
                // and rerun ordinary admission with local disabled. This is
                // preflight routing, not an SDK generation retry or fallback.
                s.local_input_unavailable = true;
                s.pending = None;
                s.next_effect();
                return Ok(s.finish());
            }
            let input_ref = input_ref.clone();
            if error == SdkFailure::Unsupported {
                s.classify(InferenceErrorClass::UnsupportedModality);
            }
            let reason = format!(
                "sdk_input_measurement_{}",
                serde_json::to_value(error)
                    .map_err(|_| ErrorCode::InternalError)?
                    .as_str()
                    .ok_or(ErrorCode::InternalError)?
            );
            s.pending = None;
            if error == SdkFailure::Unavailable
                && !matches!(s.current_task(), Some(Task::Explain | Task::Prepare))
            {
                // The model could not measure the input now (Android AICore
                // refuses background use). Nothing was reserved or
                // dispatched, so the run is deferred like any other step that
                // cannot be admitted yet. An explanation keeps its rendered
                // current-evidence answer instead.
                s.status = RunStatus::Deferred;
                s.reason = Some(reason);
                return Ok(s.finish());
            }
            s.fail_inference(input_ref, &reason, false)?;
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
            let reservation = s
                .reservations
                .iter_mut()
                .find(|r| r.reserved > 0)
                .ok_or(ErrorCode::InvalidState)?;
            reservation.receipt_id = Some(receipt_id.clone());
            let reservation_id = reservation.id.clone();
            let intent = reservation.intent.clone();
            if now >= s.permit_expires_at_ms.ok_or(ErrorCode::InvalidState)? {
                s.stop(RunStatus::Expired);
                s.classify(InferenceErrorClass::Expired);
                return Ok(s.finish());
            }
            let task = s.current_task().ok_or(ErrorCode::InvalidState)?;
            let mode = s
                .selection
                .as_ref()
                .and_then(|p| p.mode)
                .ok_or(ErrorCode::InvalidState)?;
            let policy = s
                .spec
                .policies
                .iter()
                .find(|p| p.task == task)
                .ok_or(ErrorCode::InvalidState)?;
            // A reservation measured for a pre-A1 request (no schema id) commits
            // that same request: rebuild its exact bytes, never an A1 payload.
            let pre_a1 = s
                .input_request
                .as_ref()
                .is_some_and(|q| q.schema_id.is_empty());
            let (schema_id, locale, source_revision, base_revisions) = if pre_a1 {
                (String::new(), None, None, vec![])
            } else {
                s.bound_request_fields(task)
            };
            let payload = if pre_a1 {
                super::request::build_pre_a1_payload(
                    s.query_spec().as_ref(),
                    &s.artifact,
                    task,
                    s.step_index,
                    &s.current_input_ref(task),
                )
            } else {
                super::request::build_payload(
                    s.query_spec().as_ref(),
                    &s.artifact,
                    task,
                    s.step_index,
                    &s.current_input_ref(task),
                    s.input_request.as_ref().map(|q| &q.payload),
                )
            }?;
            let request = RequestIdentity {
                run_id: s.spec.run_id.clone(),
                effect_id: s.id(),
                step_index: s.step_index,
                lease_generation: s.spec.lease.generation,
                scope_digest: s.spec.scope.digest.clone(),
                epoch: s.spec.scope.epoch,
                source_versions: s.spec.scope.source_versions.clone(),
                surface: policy.host.surface,
                sdk_version: policy.host.sdk_version.clone(),
                model_profile: policy
                    .model_profile
                    .clone()
                    .ok_or(ErrorCode::InvalidState)?,
                transport_id: policy.transport_id.clone(),
                mode,
                task,
                dispatched_at_ms: now,
                deadline_ms: s.deadline(),
                media: super::media::step_media(&s.spec, task, s.step_index),
                reservation_id,
                query_digest: s.query_digest(task),
                payload,
                envelope: policy.input.clone(),
                local_api_unavailable: mode == InferenceMode::PreferOnDevice
                    && super::policy::sdk_cloud_fallback(policy),
                schema_id,
                locale,
                source_revision,
                base_revisions,
            };
            if request.payload.sha256 != intent.payload_sha256
                || request.query_digest != intent.query_digest
                || request.local_api_unavailable != intent.local_api_unavailable
                || request.step_index != intent.step_index
                || request.mode != intent.mode
                || request.task != intent.task
                || request.sdk_version != intent.sdk_version
                || request.surface != intent.surface
                || request.model_profile.id != intent.model_profile_id
                || request.model_profile.config_digest != intent.model_config_digest
                || request.transport_id != intent.transport_id
                || request.envelope != intent.envelope
                || super::request::media_digest(&request.media)? != intent.media_sha256
            {
                return Err(ErrorCode::InvalidState.into());
            }
            if !super::input::admission_matches(&s, &request) {
                s.reason = Some("input_not_admitted".into());
                s.stop(RunStatus::Failed);
                return Ok(s.finish());
            }
            let input_ref = request
                .media
                .as_ref()
                .and_then(|m| m.audio_segments.first())
                .map_or_else(|| s.spec.input_ref.clone(), |a| a.id.clone());
            s.ledger.logical_calls += 1;
            s.status = RunStatus::InFlight;
            s.pending = Some(Effect::InvokeSdk {
                id: s.id(),
                input_verified: true,
                task,
                mode,
                input_ref,
                deadline_ms: s.deadline(),
                stop_at_ms: s.spec.stop_at_ms,
                reservation_receipt: receipt_id,
                scope_digest: s.spec.scope.digest.clone(),
                epoch: s.spec.scope.epoch,
                source_revision: s.spec.scope.source_revision,
                context: Box::new(s.artifact.publishable()),
                request: Box::new(request),
            });
        }
        RuntimeEvent::ReservationRejected { effect_id } => {
            if !matches!(&s.pending,Some(Effect::ReserveAttempts{id,..}) if id==&effect_id) {
                return Err(ErrorCode::InvalidState.into());
            }
            s.settle_reservation(0, 0, s.ledger.reserved);
            s.ledger.reserved = 0;
            s.ledger.cloud_reserved = 0;
            s.pending = None;
            s.status = RunStatus::Deferred;
            s.reason = Some("reservation_rejected".into());
        }
        RuntimeEvent::Tick {} => {
            let mut result = state.clone().finish();
            result.effect = None;
            return Ok(result);
        }
        RuntimeEvent::Cancel {}
        | RuntimeEvent::EffectFailed { .. }
        | RuntimeEvent::SdkReturned { .. }
        | RuntimeEvent::SdkTypedPlanReturnedV1 { .. }
        | RuntimeEvent::SdkTypedPlanReturnedV2 { .. }
        | RuntimeEvent::PttQueryEdited { .. }
        | RuntimeEvent::PttQueryRegistrationSettled { .. }
        | RuntimeEvent::RetryCleanup {}
        | RuntimeEvent::ContinuePartial {}
        | RuntimeEvent::ReconcileReservation { .. }
        | RuntimeEvent::CleanupFinished { .. }
        | RuntimeEvent::RequestRedelivered { .. } => {
            return Err(ErrorCode::InvalidState.into());
        }
    }
    Ok(s.finish())
}

/// Revalidate a pending outbox against fresh authority and time immediately
/// before claiming it. This authorizes the existing effect, never a new attempt.
/// Cleanup remains executable after expiry or revocation.
pub fn prepare_effect(
    state: &RunState,
    expected: u64,
    now: u64,
    authority: &Authority,
) -> CoreResult<RuntimeResult> {
    validate_state(state)?;
    if expected != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if !valid_number(now) || now < state.last_now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    if state.pending_ptt_query.is_some() && !state.cleanup_pending() {
        let mut result = state.clone().finish();
        result.effect = None;
        return Ok(result);
    }

    if state.policy_superseded() && !state.cleanup_pending() && !state.terminal() {
        let mut s = state.clone();
        s.revision += 1;
        s.last_now_ms = now;
        s.supersede();
        return Ok(s.finish());
    }
    if state.cleanup_pending() || state.terminal() {
        let mut result = state.clone().finish();
        result.view.can_retry_cleanup |= state.cleanup_pending() && now >= state.deadline();
        return Ok(result);
    }
    if let Some(Effect::InvokeSdk { request, .. }) = &state.pending {
        let admission =
            super::admit_input(state, expected, now, authority, &state.input_measurements)?;
        if !super::input::admission_matches(state, request) || !admission.permitted {
            let mut s = state.clone();
            s.revision += 1;
            s.last_now_ms = now;
            s.reason = Some(
                if !super::input::admission_matches(state, request) {
                    "input_not_admitted"
                } else {
                    admission.reason
                }
                .into(),
            );
            s.stop(
                if now >= state.deadline()
                    || state
                        .permit_expires_at_ms
                        .is_none_or(|expiry| now >= expiry)
                {
                    RunStatus::Expired
                } else {
                    RunStatus::Invalidated
                },
            );
            return Ok(s.finish());
        }
    }
    if matches!(state.pending, Some(Effect::InvokeSdk { .. }))
        && state
            .permit_expires_at_ms
            .is_none_or(|expires| now >= expires)
    {
        let mut s = state.clone();
        s.revision += 1;
        s.last_now_ms = now;
        s.stop(RunStatus::Expired);
        return Ok(s.finish());
    }
    let mut result = advance_run(state, expected, now, authority, RuntimeEvent::Tick {})?;
    if result.state.revision == expected {
        result.effect = result.state.pending.clone();
    }
    Ok(result)
}

/// Fresh source permission/revision checks precede exposing a restored result.
/// A completed artifact's validity is separate from its expired execution lease.
/// Private original state/trace is retained when the published view is hidden.
pub fn restore_run(
    state: &RunState,
    expected: u64,
    now: u64,
    authority: &Authority,
) -> CoreResult<RuntimeResult> {
    validate_state(state)?;
    if expected != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if !valid_number(now) || now < state.last_now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    let cached_artifact = matches!(state.status, RunStatus::Completed | RunStatus::Partial)
        || (state.status == RunStatus::Invalidated
            && state.reason.as_deref() == Some("artifact_authority_changed"));
    if !cached_artifact {
        return prepare_effect(state, expected, now, authority);
    }
    let mut s = state.clone();
    s.revision += 1;
    s.last_now_ms = now;
    if s.policy_superseded() {
        // A past-policy artifact is kept protected but never shown again.
        s.status = RunStatus::Invalidated;
        s.reason = Some(SUPERSEDED_REASON.into());
    } else if !s.revalidate_artifact_authority(authority, now) {
        s.status = RunStatus::Invalidated;
        s.reason = Some("artifact_authority_changed".into());
    } else {
        s.status = if s.artifact.omissions.is_empty() {
            RunStatus::Completed
        } else {
            RunStatus::Partial
        };
        s.reason = None;
    }
    Ok(s.finish())
}

/// Hide a cached view before asynchronous journal/authority revalidation. This
/// changes no protected state, journal revision, accounting or outbox.
pub fn withhold_view(state: &RunState) -> CoreResult<RuntimeView> {
    validate_state(state)?;
    let mut view = state.clone().finish().view;
    view.status = RunStatus::Invalidated;
    view.reason = Some("freshness_unverified".into());
    view.artifact = None;
    view.verified_at_ms = None;
    view.can_continue = false;
    view.can_cancel = false;
    view.can_retry_cleanup = false;
    view.can_reconcile = false;
    Ok(view)
}
