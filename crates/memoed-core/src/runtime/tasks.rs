//! Structured provider candidates. No field grants a user action or arbitrary tool.
use super::Task;
use crate::{AnswerStatus, CoreResult, ErrorCode, Record, SourceRef, validate_dependencies};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadTool {
    SearchSources,
    GetEvidence,
    GetRelated,
    ReadSavedSource,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadCommand {
    pub tool: ReadTool,
    pub sources: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TranscriptCandidate {
    pub input_ref: String,
    pub text: String,
    pub anchor: Option<super::MediaSegment>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoDraft {
    pub target_ref: String,
    pub body: String,
    pub sources: Vec<SourceRef>,
    pub needs_review: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct NullablePlace(pub Option<String>);
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeAnswerClaim {
    pub place_id: NullablePlace,
    pub visited: bool,
    pub sources: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeAnswer {
    pub status: AnswerStatus,
    pub visited: bool,
    pub place_id: Option<String>,
    pub sources: Vec<SourceRef>,
    pub message: String,
    pub reason: Option<String>,
    pub origin: AnswerOrigin,
    pub model_output_rejected: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerOrigin {
    CheckedCandidate,
    DeterministicTemplate,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TaskOutput {
    Plan {
        steps: Vec<ReadCommand>,
    },
    Explain {
        claim: RuntimeAnswerClaim,
    },
    Transcript {
        input_ref: String,
        text: String,
    },
    Vision {
        input_ref: String,
        text: String,
        sources: Vec<SourceRef>,
    },
    Memo {
        context_ref: String,
        items: Vec<MemoDraft>,
    },
    Extract {
        input_ref: String,
        place_id: Option<String>,
        sources: Vec<SourceRef>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeArtifact {
    pub answer: Option<RuntimeAnswer>,
    pub transcripts: Vec<TranscriptCandidate>,
    pub drafts: Vec<MemoDraft>,
    pub sources: Vec<SourceRef>,
    pub proposed_place_id: Option<String>,
    #[serde(default)]
    pub read_results: Vec<ReadResult>,
    #[serde(default)]
    pub omissions: Vec<OmittedStep>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OmittedStep {
    pub task: Task,
    pub step_index: u16,
    pub input_ref: String,
    pub reason: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadResult {
    pub command: ReadCommand,
    pub records: Vec<Record>,
    pub receipt_id: String,
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn refs(sources: &[SourceRef], allowed: &[SourceRef]) -> bool {
    sources.len() <= 128
        && sources.iter().enumerate().all(|(i, s)| {
            allowed.contains(s) && !sources[..i].iter().any(|p| p.original_id == s.original_id)
        })
}
fn candidate_text(s: &str, max: usize) -> bool {
    !s.trim().is_empty()
        && s.len() <= max
        && !s.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
}
fn draft_text(s: &str) -> bool {
    let lower = s.to_lowercase();
    candidate_text(s, 2048)
        && ![
            "http:",
            "https:",
            "javascript:",
            "data:",
            "file:",
            "```",
            "<",
            ">",
            "[",
            "]",
        ]
        .iter()
        .any(|p| lower.contains(p))
}
/// Validates task shape, source membership/current revision and conservative output.
/// Draft prose remains needsReview=true; this does not prove general semantic truth.
pub fn validate_output(
    task: Task,
    output: TaskOutput,
    input_ref: &str,
    allowed: &[SourceRef],
    records: &[Record],
    artifact: &mut RuntimeArtifact,
) -> CoreResult<Vec<ReadCommand>> {
    let invalid = || ErrorCode::InvalidField.into();
    match (task, output) {
        (Task::Plan, TaskOutput::Plan { steps }) => {
            if steps.len() > 4
                || steps
                    .iter()
                    .any(|s| !refs(&s.sources, allowed) || s.sources.is_empty())
            {
                return Err(invalid());
            }
            return Ok(steps);
        }
        (Task::Explain | Task::Prepare, TaskOutput::Explain { claim }) => {
            if !refs(&claim.sources, allowed) {
                return Err(invalid());
            }
            artifact.answer = Some(super::answers::validate_answer(records, allowed, claim)?);
        }
        (
            Task::PttAsr | Task::CaptureAsr,
            TaskOutput::Transcript {
                input_ref: target,
                text,
            },
        ) => {
            if target != input_ref
                || !candidate_text(&text, 8192)
                || artifact.transcripts.len() >= 12
            {
                return Err(invalid());
            }
            artifact.transcripts.push(TranscriptCandidate {
                input_ref: target,
                text,
                anchor: None,
            });
        }
        (
            Task::Vision,
            TaskOutput::Vision {
                input_ref: target,
                text,
                sources,
            },
        ) => {
            if target != input_ref || !candidate_text(&text, 8192) || !refs(&sources, allowed) {
                return Err(invalid());
            }
            if !sources.is_empty() {
                validate_dependencies(records, &sources)?;
            }
            artifact.transcripts.push(TranscriptCandidate {
                input_ref: target,
                text,
                anchor: None,
            });
        }
        (
            Task::Memo,
            TaskOutput::Memo {
                context_ref,
                mut items,
            },
        ) => {
            if context_ref != input_ref
                || items.is_empty()
                || items.len() > 3
                || items.iter().any(|i| {
                    i.target_ref != input_ref
                        || !draft_text(&i.body)
                        || !refs(&i.sources, allowed)
                        || i.sources.is_empty()
                })
            {
                return Err(invalid());
            }
            for item in &mut items {
                validate_dependencies(records, &item.sources)?;
                item.needs_review = true;
            }
            artifact.drafts = items;
        }
        (
            Task::Extract,
            TaskOutput::Extract {
                input_ref: target,
                place_id,
                sources,
            },
        ) => {
            if target != input_ref
                || place_id.as_deref().is_some_and(|s| !id(s))
                || !refs(&sources, allowed)
            {
                return Err(invalid());
            }
            if !sources.is_empty() {
                validate_dependencies(records, &sources)?;
            }
            artifact.proposed_place_id = place_id;
        }
        _ => return Err(invalid()),
    }
    Ok(vec![])
}
