//! Exact acquired inputs; a chunk count is never a substitute for a media manifest.
use super::{RunSpec, Task, WorkflowKind};
use crate::{CoreResult, ErrorCode, MAX_REVISION};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaSegment {
    pub id: String,
    pub sha256: String,
    pub mime_type: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub serialized_bytes: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaFrame {
    pub id: String,
    pub sha256: String,
    pub mime_type: String,
    /// The entire uncertainty interval must be inside acquisition, not receipt time.
    pub acquired_start_ms: u64,
    pub acquired_end_ms: u64,
    pub serialized_bytes: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaInputs {
    pub context_ref: String,
    pub clock_domain: String,
    pub acquisition_start_ms: u64,
    pub acquisition_end_ms: u64,
    pub audio_segments: Vec<MediaSegment>,
    pub frames: Vec<MediaFrame>,
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
pub(super) fn validate_media(s: &RunSpec) -> CoreResult<()> {
    let bad = || ErrorCode::InvalidField.into();
    let Some(m) = &s.media else {
        return if matches!(s.kind, WorkflowKind::PttGoal) || s.audio_chunks > 0 || s.include_vision
        {
            Err(bad())
        } else {
            Ok(())
        };
    };
    if !matches!(s.kind, WorkflowKind::Capture | WorkflowKind::PttGoal)
        || m.context_ref != s.input_ref
        || !id(&m.clock_domain)
        || m.acquisition_start_ms >= m.acquisition_end_ms
        || m.acquisition_end_ms > MAX_REVISION
        || m.acquisition_end_ms > s.now_ms
        || m.acquisition_end_ms - m.acquisition_start_ms
            > if s.kind == WorkflowKind::PttGoal {
                30_000
            } else {
                120_000
            }
        || m.audio_segments.len()
            > if s.kind == WorkflowKind::PttGoal {
                1
            } else {
                12
            }
        || (s.kind == WorkflowKind::PttGoal
            && (m.audio_segments.len() != 1 || !m.frames.is_empty()))
        || (s.kind == WorkflowKind::Capture
            && (usize::from(s.audio_chunks) != m.audio_segments.len()
                || s.include_vision != !m.frames.is_empty()))
        || m.frames.len() > 3
    {
        return Err(bad());
    }
    let max_audio = if s.kind == WorkflowKind::PttGoal {
        30_000
    } else {
        10_000
    };
    for (i, a) in m.audio_segments.iter().enumerate() {
        if !id(&a.id)
            || !hash(&a.sha256)
            || !matches!(
                a.mime_type.as_str(),
                "audio/wav"
                    | "audio/mp4"
                    | "audio/mpeg"
                    | "audio/ogg"
                    | "audio/flac"
                    | "audio/webm"
            )
            || a.start_ms < m.acquisition_start_ms
            || a.start_ms >= a.end_ms
            || a.end_ms > m.acquisition_end_ms
            || a.end_ms - a.start_ms > max_audio
            || a.serialized_bytes == 0
            || a.serialized_bytes > 10 * 1024 * 1024
            || (i > 0 && m.audio_segments[i - 1].end_ms > a.start_ms)
            || m.audio_segments[..i].iter().any(|p| p.id == a.id)
        {
            return Err(bad());
        }
        let task = if s.kind == WorkflowKind::PttGoal {
            Task::PttAsr
        } else {
            Task::CaptureAsr
        };
        let p = s
            .policies
            .iter()
            .find(|p| p.task == task)
            .ok_or(ErrorCode::InvalidField)?;
        if u64::from(p.input.audio_ms) < a.end_ms - a.start_ms
            || p.input.serialized_bytes < a.serialized_bytes
        {
            return Err(bad());
        }
    }
    for (i, f) in m.frames.iter().enumerate() {
        if !id(&f.id)
            || !hash(&f.sha256)
            || !matches!(f.mime_type.as_str(), "image/jpeg" | "image/png")
            || f.acquired_start_ms < m.acquisition_start_ms
            || f.acquired_start_ms > f.acquired_end_ms
            || f.acquired_end_ms >= m.acquisition_end_ms
            || f.serialized_bytes == 0
            || f.serialized_bytes > 10 * 1024 * 1024
            || m.frames[..i].iter().any(|p| p.id == f.id)
            || m.audio_segments.iter().any(|a| a.id == f.id)
        {
            return Err(bad());
        }
    }
    if !m.frames.is_empty() {
        let p = s
            .policies
            .iter()
            .find(|p| p.task == Task::Vision)
            .ok_or(ErrorCode::InvalidField)?;
        let bytes: u64 = m.frames.iter().map(|f| f.serialized_bytes).sum();
        if usize::from(p.input.image_count) != m.frames.len()
            || p.input.serialized_bytes < bytes
            || m.frames
                .iter()
                .enumerate()
                .any(|(i, f)| p.input.image_mime_types.get(i) != Some(&f.mime_type))
        {
            return Err(bad());
        }
    }
    Ok(())
}
/// The Shell resolves only the precise handles this step receives. Full ContextSet
/// originals stay outside SDK invocation; gaps remain visible in the full manifest.
pub(super) fn step_media(s: &RunSpec, task: Task, step_index: u16) -> Option<MediaInputs> {
    let mut media = s.media.clone()?;
    match task {
        Task::CaptureAsr => {
            media.audio_segments = vec![media.audio_segments.get(usize::from(step_index))?.clone()];
            media.frames.clear();
        }
        Task::PttAsr => media.frames.clear(),
        Task::Vision => media.audio_segments.clear(),
        _ => return None,
    }
    Some(media)
}
