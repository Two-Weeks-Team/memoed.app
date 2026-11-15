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
    #[serde(default)]
    pub method: Option<Task>,
    #[serde(default)]
    pub frame_refs: Vec<super::MediaFrame>,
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
    #[serde(default)]
    pub generation_reason: Option<String>,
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
        #[serde(default)]
        cards: Vec<super::ExplainLine>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepare: Option<super::PrepareArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explain_packet: Option<super::ExplainPacket>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub explanations: Vec<super::CheckedExplanation>,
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
impl RuntimeArtifact {
    /// Original bodies are protected read/restore state, not part of a derived
    /// collection, SDK context or public view. The bounded packet carries the
    /// display excerpt and exact anchor instead of duplicating the original.
    pub fn publishable(&self) -> Self {
        let mut result = self.clone();
        for read in &mut result.read_results {
            for record in &mut read.records {
                record.content = None;
            }
        }
        result
    }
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
fn numeric_literals(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_ascii_digit() && !".-:/".contains(c))
        .filter_map(|s| {
            let value = s.trim_matches(|c: char| !c.is_ascii_digit());
            (!value.is_empty()).then_some(value)
        })
        .collect()
}
/// Whether `c` ends a sentence, judged on the displayed text: `before` is the
/// text already written, `next`/`after_next` the following displayed chars.
/// A `.` directly followed by an ASCII lowercase letter or digit is internal
/// (`1.2`, `e.g`, `naver.com`), and so is one after a one-letter initial
/// before an uppercase letter (`U.S`). A `.` closing an abbreviation token (ASCII letters
/// with an internal dot such as `e.g.`/`U.S.`, or one of a small fixed list
/// such as `vs.`/`etc.`) followed by a space and a lowercase ASCII letter
/// continues the sentence. This is a bounded boundary rule, not
/// natural-language sentence analysis; ordinary words always end a sentence.
pub(super) fn ends_sentence(
    before: &[char],
    c: char,
    next: Option<char>,
    after_next: Option<char>,
) -> bool {
    if "!?。！？".contains(c) {
        return true;
    }
    if c != '.' {
        return false;
    }
    // Internal only before a lowercase letter or digit (`1.2`, `e.g`,
    // `node.js`), or before an uppercase letter after a one-letter initial
    // (`U.S`). `sentence.Next` stays a boundary.
    let initial = matches!(before, [l] if l.is_ascii_alphabetic())
        || matches!(before, [.., p, l] if l.is_ascii_alphabetic() && (p.is_whitespace() || *p == '.'));
    if next.is_some_and(|n| {
        n.is_ascii_lowercase() || n.is_ascii_digit() || (n.is_ascii_uppercase() && initial)
    }) {
        return false;
    }
    if next == Some(' ') && after_next.is_some_and(|n| n.is_ascii_lowercase()) {
        let token = before
            .iter()
            .rev()
            .take_while(|c| !c.is_whitespace())
            .take(9)
            .copied()
            .collect::<Vec<_>>();
        let word = token.iter().rev().collect::<String>().to_ascii_lowercase();
        let abbreviation = !token.is_empty()
            && token.len() <= 8
            && token.iter().all(|c| c.is_ascii_alphabetic() || *c == '.')
            && (token.contains(&'.')
                || ["vs", "etc", "cf", "approx", "fig", "mr", "mrs", "ms", "dr"]
                    .contains(&word.as_str()));
        if abbreviation {
            return false;
        }
    }
    true
}
pub(super) fn sentence_count(text: &str) -> usize {
    let chars = text.chars().collect::<Vec<_>>();
    let mut count = 0;
    let mut content = false;
    for (i, c) in chars.iter().enumerate() {
        if ".!?。！？".contains(*c)
            && ends_sentence(
                &chars[..i],
                *c,
                chars.get(i + 1).copied(),
                chars.get(i + 2).copied(),
            )
        {
            if content {
                count += 1;
                content = false;
            }
        } else if !c.is_whitespace() && !"\"'’”".contains(*c) {
            content = true;
        }
    }
    count + usize::from(content)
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
        (Task::Explain | Task::Prepare, TaskOutput::Explain { claim, cards }) => {
            if !refs(&claim.sources, allowed) {
                return Err(invalid());
            }
            let answer = super::answers::validate_answer(records, allowed, claim)?;
            if let Some(packet) = &artifact.explain_packet {
                artifact.explanations = if answer.model_output_rejected {
                    super::template_lines(packet)
                } else {
                    super::validate_lines(packet, &cards)?
                };
            } else if !cards.is_empty() {
                return Err(invalid());
            }
            artifact.answer = Some(answer);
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
                method: Some(task),
                frame_refs: vec![],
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
                method: Some(task),
                frame_refs: vec![],
            });
        }
        (
            Task::Memo,
            TaskOutput::Memo {
                context_ref,
                mut items,
            },
        ) => {
            // This is a bounded literal/sentence check, not a proof of semantic
            // fidelity, Korean number words, geography or paraphrase accuracy.
            let corpus = artifact
                .transcripts
                .iter()
                .map(|t| t.text.as_str())
                .chain(records.iter().map(|r| r.original.captured_at.as_str()))
                .chain(
                    records
                        .iter()
                        .filter_map(|r| r.visit.as_ref().map(|v| v.period.as_str())),
                )
                .collect::<Vec<_>>();
            let allowed_numbers = corpus
                .iter()
                .flat_map(|s| numeric_literals(s))
                .collect::<std::collections::BTreeSet<_>>();
            if context_ref != input_ref
                || items.is_empty()
                || items.len() > 3
                || items.iter().any(|i| {
                    i.target_ref != input_ref
                        || !draft_text(&i.body)
                        || !refs(&i.sources, allowed)
                        || i.sources.is_empty()
                        || sentence_count(&i.body) > 2
                        || numeric_literals(&i.body)
                            .iter()
                            .any(|n| !allowed_numbers.contains(n))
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
