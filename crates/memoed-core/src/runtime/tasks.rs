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
/// Model-reported confidence of an ASR/OCR candidate. It is not a calibrated
/// probability and never makes the candidate canonical.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Uncertainty {
    Low,
    Medium,
    High,
}
/// How a model derived candidate text: `asr@1` allows only speech
/// transcription, `ocr@1` only visible text or a visual description.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateMethod {
    SpeechTranscription,
    VisibleText,
    VisualDescription,
}
/// A checked ASR/OCR candidate. `anchor`/`frameRefs` and `sourceRevision` are
/// bound by Core from the request, never taken from model output.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncertainty: Option<Uncertainty>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_method: Option<CandidateMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<u64>,
}
/// One `memo-draft@2` model item. Core-bound fields (locale, revisions) are
/// not model output and are rejected here as unknown fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoItem {
    pub target_refs: Vec<String>,
    pub body: String,
    pub evidence_refs: Vec<SourceRef>,
    pub needs_review: bool,
}
/// A checked `memo-draft@2` item with the source revision Core bound into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoDraftItem {
    pub target_refs: Vec<String>,
    pub body: String,
    pub evidence_refs: Vec<SourceRef>,
    pub needs_review: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<u64>,
}
/// A draft written by a release before `memo-draft@2`. It is restored and
/// shown exactly as stored; new model output is never accepted in this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyMemoDraft {
    pub target_ref: String,
    pub body: String,
    pub sources: Vec<SourceRef>,
    pub needs_review: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MemoDraft {
    Draft(MemoDraftItem),
    Legacy(LegacyMemoDraft),
}
/// Revision of a memo target as fixed at run start (D5 base revision).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoTarget {
    pub target_ref: String,
    pub base_revision: u64,
}
/// Current revision of a memo target as reported by the authenticated Store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TargetRevision {
    pub target_ref: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}
/// D5: the user edited a memo target after the AI run started. The checked
/// drafts are kept as a separate proposal and never replace the user edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoProposal {
    pub reason: String,
    pub base_revisions: Vec<MemoTarget>,
    pub observed_revisions: Vec<TargetRevision>,
    pub drafts: Vec<MemoDraftItem>,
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
        uncertainty: Uncertainty,
        method: CandidateMethod,
    },
    Vision {
        input_ref: String,
        text: String,
        uncertainty: Uncertainty,
        method: CandidateMethod,
        sources: Vec<SourceRef>,
    },
    Memo {
        #[serde(rename = "contextSetID")]
        context_set_id: String,
        items: Vec<MemoItem>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_place_source_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memo_proposal: Option<MemoProposal>,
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
/// Link, markup and code markers a plain memo draft never carries. The
/// shared Explain scanner below additionally finds bare domains, paths, emails,
/// credentials and action phrases.
fn link_or_markup(s: &str) -> bool {
    let lower = s.to_lowercase();
    [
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
/// Contract error classes (`inference-contract.md`, 오류 분류). Run status and
/// reason keep their existing values; this records the class beside them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferenceErrorClass {
    UnsupportedModality,
    UnsupportedLanguage,
    SchemaViolation,
    GroundingViolation,
    OutOfScopeInstruction,
    StaleRevision,
    Refusal,
    Cancelled,
    Expired,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroundingKind {
    Number,
    Date,
    Affiliation,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InferenceError {
    pub class: InferenceErrorClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grounding: Option<GroundingKind>,
}
impl InferenceError {
    pub fn of(class: InferenceErrorClass) -> Self {
        Self {
            class,
            grounding: None,
        }
    }
    pub fn grounding(kind: GroundingKind) -> Self {
        Self {
            class: InferenceErrorClass::GroundingViolation,
            grounding: Some(kind),
        }
    }
}
/// Core-bound inputs of one output validation. `targets` are the memo target
/// refs allowed for `memo-draft@2`; `sourceRevision` is bound into candidates.
#[derive(Debug, Clone, Copy)]
pub struct OutputContext<'a> {
    pub input_ref: &'a str,
    pub allowed: &'a [SourceRef],
    pub records: &'a [Record],
    pub locale: super::Locale,
    pub source_revision: Option<u64>,
    pub targets: &'a [String],
}
/// Date words a memo draft may use only when its evidence corpus has them.
/// Digits are covered by the numeric literal check. Bounded word lists, not
/// a calendar parser (validator `memo-draft@2:<locale>:validator@1`).
const EN_DATE_TERMS: &[&str] = &[
    "today",
    "tonight",
    "tomorrow",
    "yesterday",
    "weekend",
    "next week",
    "last week",
    "this week",
    "next month",
    "last month",
    "next year",
    "last year",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "january",
    "february",
    "march",
    "april",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];
/// English number words are literals the digit check cannot see.
const EN_NUMBER_TERMS: &[&str] = &[
    "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
    "twenty", "thirty", "forty", "fifty", "hundred", "thousand", "million", "dozen",
];
/// Korean date words match as substrings, since particles attach directly.
const KO_DATE_TERMS: &[&str] = &[
    "오늘",
    "내일",
    "어제",
    "모레",
    "그제",
    "그저께",
    "주말",
    "다음 주",
    "다음주",
    "지난 주",
    "지난주",
    "이번 주",
    "이번주",
    "다음 달",
    "다음달",
    "지난 달",
    "지난달",
    "이번 달",
    "내년",
    "작년",
    "올해",
    "월요일",
    "화요일",
    "수요일",
    "목요일",
    "금요일",
    "토요일",
    "일요일",
];
fn word_at(hay: &str, term: &str) -> bool {
    hay.match_indices(term).any(|(at, _)| {
        !hay[..at]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric())
            && !hay[at + term.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_alphanumeric())
    })
}
/// Locale-specific date/number words in `body` that `corpus` does not contain.
fn ungrounded_terms(locale: super::Locale, body: &str, corpus: &str) -> (bool, bool) {
    let body = body.to_lowercase();
    match locale {
        super::Locale::En => (
            EN_NUMBER_TERMS
                .iter()
                .any(|t| word_at(&body, t) && !word_at(corpus, t)),
            EN_DATE_TERMS
                .iter()
                .any(|t| word_at(&body, t) && !word_at(corpus, t)),
        ),
        super::Locale::Ko => (
            false,
            KO_DATE_TERMS
                .iter()
                .any(|t| body.contains(t) && !corpus.contains(t)),
        ),
    }
}
fn record_places(record: &Record) -> impl Iterator<Item = &str> {
    record
        .interpretation
        .as_ref()
        .and_then(|i| i.place_id.as_deref())
        .into_iter()
        .chain(
            record
                .correction
                .as_ref()
                .and_then(|c| c.place_id.as_deref()),
        )
        .chain(record.visit.as_ref().map(|v| v.place_id.as_str()))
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
    let targets = [input_ref.to_owned()];
    let context = OutputContext {
        input_ref,
        allowed,
        records,
        locale: super::Locale::En,
        source_revision: None,
        targets: &targets,
    };
    validate_task_output(task, output, &context, artifact)
        .map_err(|_| ErrorCode::InvalidField.into())
}
/// `validate_output` with the run's locale, source revision and memo targets,
/// returning the contract error class of a rejected output.
pub fn validate_task_output(
    task: Task,
    output: TaskOutput,
    c: &OutputContext,
    artifact: &mut RuntimeArtifact,
) -> Result<Vec<ReadCommand>, InferenceError> {
    use GroundingKind::*;
    use InferenceErrorClass::*;
    let schema = || InferenceError::of(SchemaViolation);
    let affiliation = || InferenceError::grounding(Affiliation);
    match (task, output) {
        (Task::Plan, TaskOutput::Plan { steps }) => {
            if steps.len() > 4 || steps.iter().any(|s| s.sources.is_empty()) {
                return Err(schema());
            }
            if steps.iter().any(|s| !refs(&s.sources, c.allowed)) {
                return Err(affiliation());
            }
            return Ok(steps);
        }
        (Task::Explain | Task::Prepare, TaskOutput::Explain { claim, cards }) => {
            if !refs(&claim.sources, c.allowed) {
                return Err(affiliation());
            }
            let answer = super::answers::validate_answer(c.records, c.allowed, claim)
                .map_err(|_| affiliation())?;
            if let Some(packet) = &artifact.explain_packet {
                artifact.explanations = if answer.model_output_rejected {
                    super::template_lines(packet)
                } else {
                    super::validate_lines(packet, &cards).map_err(|_| affiliation())?
                };
            } else if !cards.is_empty() {
                return Err(schema());
            }
            artifact.answer = Some(answer);
        }
        (
            Task::PttAsr | Task::CaptureAsr,
            TaskOutput::Transcript {
                input_ref: target,
                text,
                uncertainty,
                method,
            },
        ) => {
            if target != c.input_ref {
                return Err(affiliation());
            }
            if !candidate_text(&text, 8192)
                || artifact.transcripts.len() >= 12
                || method != CandidateMethod::SpeechTranscription
            {
                return Err(schema());
            }
            artifact.transcripts.push(TranscriptCandidate {
                input_ref: target,
                text,
                anchor: None,
                method: Some(task),
                frame_refs: vec![],
                uncertainty: Some(uncertainty),
                candidate_method: Some(method),
                source_revision: c.source_revision,
            });
        }
        (
            Task::Vision,
            TaskOutput::Vision {
                input_ref: target,
                text,
                uncertainty,
                method,
                sources,
            },
        ) => {
            if target != c.input_ref || !refs(&sources, c.allowed) {
                return Err(affiliation());
            }
            if !candidate_text(&text, 8192)
                || !matches!(
                    method,
                    CandidateMethod::VisibleText | CandidateMethod::VisualDescription
                )
            {
                return Err(schema());
            }
            if !sources.is_empty() {
                validate_dependencies(c.records, &sources).map_err(|_| affiliation())?;
            }
            artifact.transcripts.push(TranscriptCandidate {
                input_ref: target,
                text,
                anchor: None,
                method: Some(task),
                frame_refs: vec![],
                uncertainty: Some(uncertainty),
                candidate_method: Some(method),
                source_revision: c.source_revision,
            });
        }
        (
            Task::Memo,
            TaskOutput::Memo {
                context_set_id,
                items,
            },
        ) => {
            // Bounded literal/sentence/word checks, not a proof of semantic
            // fidelity, Korean number words, geography or paraphrase accuracy.
            let corpus = artifact
                .transcripts
                .iter()
                .map(|t| t.text.as_str())
                .chain(c.records.iter().map(|r| r.original.captured_at.as_str()))
                .chain(
                    c.records
                        .iter()
                        .filter_map(|r| r.visit.as_ref().map(|v| v.period.as_str())),
                )
                .collect::<Vec<_>>();
            let allowed_numbers = corpus
                .iter()
                .flat_map(|s| numeric_literals(s))
                .collect::<std::collections::BTreeSet<_>>();
            let lower_corpus = corpus.join("\n").to_lowercase();
            let transcript_text = artifact
                .transcripts
                .iter()
                .map(|t| t.text.to_lowercase())
                .collect::<Vec<_>>()
                .join("\n");
            if context_set_id != c.input_ref {
                return Err(affiliation());
            }
            if items.is_empty() || items.len() > 3 {
                return Err(schema());
            }
            let mut drafts = Vec::with_capacity(items.len());
            for item in items {
                if item.target_refs.is_empty()
                    || item.target_refs.len() > 3
                    || item.evidence_refs.is_empty()
                    || !candidate_text(&item.body, 2048)
                    || sentence_count(&item.body) > 2
                {
                    return Err(schema());
                }
                if item
                    .target_refs
                    .iter()
                    .enumerate()
                    .any(|(i, t)| !c.targets.contains(t) || item.target_refs[..i].contains(t))
                    || !refs(&item.evidence_refs, c.allowed)
                {
                    return Err(affiliation());
                }
                validate_dependencies(c.records, &item.evidence_refs).map_err(|_| affiliation())?;
                if link_or_markup(&item.body) || super::explain::link_code_or_action(&item.body) {
                    return Err(InferenceError::of(OutOfScopeInstruction));
                }
                let (number_word, date_word) =
                    ungrounded_terms(c.locale, &item.body, &lower_corpus);
                if number_word
                    || numeric_literals(&item.body)
                        .iter()
                        .any(|n| !allowed_numbers.contains(n))
                {
                    return Err(InferenceError::grounding(Number));
                }
                if date_word {
                    return Err(InferenceError::grounding(Date));
                }
                // A known place may be named only from a cited record or the
                // transcript of this ContextSet (ASCII place IDs only).
                let body = item.body.to_lowercase();
                let cited = c
                    .records
                    .iter()
                    .filter(|r| {
                        item.evidence_refs
                            .iter()
                            .any(|e| e.original_id == r.original.id)
                    })
                    .flat_map(record_places)
                    .collect::<Vec<_>>();
                if c.records.iter().flat_map(record_places).any(|place| {
                    let place = place.to_lowercase();
                    word_at(&body, &place)
                        && !cited.iter().any(|p| p.eq_ignore_ascii_case(&place))
                        && !word_at(&transcript_text, &place)
                }) {
                    return Err(affiliation());
                }
                drafts.push(MemoDraft::Draft(MemoDraftItem {
                    target_refs: item.target_refs,
                    body: item.body,
                    evidence_refs: item.evidence_refs,
                    needs_review: true,
                    source_revision: c.source_revision,
                }));
            }
            artifact.drafts = drafts;
        }
        (
            Task::Extract,
            TaskOutput::Extract {
                input_ref: target,
                place_id,
                sources,
            },
        ) => {
            if target != c.input_ref || !refs(&sources, c.allowed) {
                return Err(affiliation());
            }
            if place_id.as_deref().is_some_and(|s| !id(s)) {
                return Err(schema());
            }
            if !sources.is_empty() {
                validate_dependencies(c.records, &sources).map_err(|_| affiliation())?;
            }
            artifact.proposed_place_id = place_id;
            artifact.proposed_place_source_revision = c.source_revision;
        }
        _ => return Err(schema()),
    }
    Ok(vec![])
}
