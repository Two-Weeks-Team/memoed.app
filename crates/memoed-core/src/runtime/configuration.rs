//! Ergonomic shared task construction; Shells register their verified SDK once.
use super::*;
use crate::{CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModeBound {
    pub mode: InferenceMode,
    pub maximum: u16,
    pub cloud_maximum: u16,
    pub evidence_id: String,
    pub config_digest: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeConfiguration {
    pub host: HostCapabilities,
    pub mode: InferenceMode,
    #[serde(default)]
    pub local_allowed: bool,
    pub transport_id: String,
    pub model_profile: ModelProfile,
    /// Authenticated host evidence for stateless nonstream generateContent,
    /// covering the input modalities in the registered model profile. Core
    /// derives task bindings; arbitrary tools/chat/other SDK methods are absent.
    pub bounds: Vec<ModeBound>,
}
pub fn begin_run(spec: RunSpec, config: RuntimeConfiguration) -> CoreResult<RuntimeResult> {
    start_run(configure(spec, &config)?)
}
/// The spec `runtime_begin` starts: policies derived from `config`. A
/// redelivered request is compared after the same derivation.
pub(super) fn configure(mut spec: RunSpec, config: &RuntimeConfiguration) -> CoreResult<RunSpec> {
    if !spec.policies.is_empty()
        || config.bounds.len() > 4
        || (config.transport_id == super::request::TYPED_PLAN_TRANSPORT
            && (spec.kind != WorkflowKind::TextGoal
                || spec.media.is_some()
                || spec.scope.cloud_ai
                || config.host.surface != Surface::FirebaseAndroid
                || config.mode != InferenceMode::OnlyOnDevice
                || !matches!(&config.bounds[..], [bound] if bound.mode == InferenceMode::OnlyOnDevice
                    && bound.maximum == 1 && bound.cloud_maximum == 0)))
        || config
            .bounds
            .iter()
            .enumerate()
            .any(|(i, b)| config.bounds[..i].iter().any(|p| p.mode == b.mode))
    {
        return Err(ErrorCode::InvalidField.into());
    }
    if spec.kind == WorkflowKind::Capture
        && let Some(m) = &spec.media
    {
        spec.audio_chunks =
            u8::try_from(m.audio_segments.len()).map_err(|_| ErrorCode::InvalidField)?;
        spec.include_vision = !m.frames.is_empty();
    }
    let mut tasks = super::workflow::step_tasks(&spec);
    tasks.dedup();
    let goal_limit = super::workflow::goal_limit(spec.kind);
    for task in tasks {
        let (tokens, output, _, _) = super::policy::app_task_limits(task);
        let media = super::media::step_media(&spec, task, 0);
        let audio_ms = if matches!(task, Task::PttAsr | Task::CaptureAsr) {
            spec.media
                .as_ref()
                .and_then(|m| {
                    m.audio_segments
                        .iter()
                        .map(|a| a.end_ms.saturating_sub(a.start_ms))
                        .max()
                })
                .unwrap_or(0)
        } else {
            0
        };
        let image_mime_types = media.as_ref().map_or_else(Vec::new, |m| {
            m.frames
                .iter()
                .map(|f| f.mime_type.clone())
                .collect::<Vec<_>>()
        });
        let local_limit = if config.host.surface == Surface::FirebaseAndroid {
            4000
        } else {
            u32::MAX
        };
        let mut p = PolicyInput {
            host: config.host.clone(),
            mode: config.mode,
            cloud_allowed: spec.scope.cloud_ai,
            local_allowed: config.local_allowed,
            task,
            features: vec![],
            transport_id: config.transport_id.clone(),
            model_profile: Some(config.model_profile.clone()),
            input: InputEnvelope {
                input_token_upper_bound: tokens
                    .min(config.model_profile.input_token_limit)
                    .min(local_limit),
                output_tokens: output.min(config.model_profile.output_token_limit),
                image_count: image_mime_types.len() as u16,
                audio_ms: u32::try_from(audio_ms).map_err(|_| ErrorCode::InvalidField)?,
                video_ms: 0,
                document_count: 0,
                serialized_bytes: 10 * 1024 * 1024,
                image_mime_types,
            },
            dispatch_bound: None,
            remaining_goal_attempts: goal_limit,
            remaining_stage_attempts: if spec.kind == WorkflowKind::Capture {
                1
            } else {
                goal_limit
            },
        };
        let mut first = None;
        for b in &config.bounds {
            let bound = DispatchBound {
                maximum: b.maximum,
                cloud_maximum: b.cloud_maximum,
                evidence_id: b.evidence_id.clone(),
                binding: Some(DispatchBinding {
                    platform: config.host.platform,
                    surface: config.host.surface,
                    sdk_version: config.host.sdk_version.clone(),
                    mode: b.mode,
                    task,
                    features: vec![],
                    transport_id: config.transport_id.clone(),
                    model_profile_id: config.model_profile.id.clone(),
                    model_config_digest: b.config_digest.clone(),
                }),
            };
            p.dispatch_bound = Some(bound.clone());
            if first.is_none() {
                first = Some(bound);
            }
            if select_policy(&p).status == PolicyStatus::Ready {
                first = p.dispatch_bound.take();
                break;
            }
        }
        p.dispatch_bound = first;
        spec.policies.push(p);
    }
    Ok(spec)
}
