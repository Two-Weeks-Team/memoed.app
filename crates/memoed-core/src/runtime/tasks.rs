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
/// A draft in the shape before `memo-draft@2`: restored and shown as stored,
/// and produced only by `validate_pre_a1_output` for a genuine pre-A1 request
/// (hashed content without schema id, rebuilt hash matching). An A1 request
/// never accepts this shape.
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
    // "march"/"may" are ordinary English words; they are not date terms here.
    "april",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];
/// English number words. Compounds and multipliers are summed
/// (`twenty-five` = 25, `two hundred` = 200); digits and words are each
/// other's evidence. A lone `one` is idiomatic and never counted.
const EN_SMALL: &[&str] = &[
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
];
const EN_TENS: &[&str] = &[
    "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
];
fn en_number_values(text: &str) -> Vec<u64> {
    let lower = text.to_lowercase();
    let mut values = Vec::new();
    let (mut total, mut current, mut any) = (0u64, 0u64, false);
    let mut flush = |total: &mut u64, current: &mut u64, any: &mut bool| {
        if *any {
            values.push(*total + *current);
        }
        (*total, *current, *any) = (0, 0, false);
    };
    for word in lower.split(|c: char| !c.is_ascii_alphanumeric()) {
        if let Some(v) = EN_SMALL.iter().position(|w| *w == word) {
            current += v as u64;
            any = true;
        } else if let Some(v) = EN_TENS.iter().position(|w| *w == word) {
            current += 20 + 10 * v as u64;
            any = true;
        } else if word == "hundred" {
            current = current.max(1) * 100;
            any = true;
        } else if let Some(m) = match word {
            "thousand" => Some(1_000),
            "million" => Some(1_000_000),
            "billion" => Some(1_000_000_000),
            _ => None,
        } {
            total += current.max(1) * m;
            current = 0;
            any = true;
        } else if word == "dozen" {
            flush(&mut total, &mut current, &mut any);
            (current, any) = (12, true);
            flush(&mut total, &mut current, &mut any);
        } else if !(word.is_empty() || (word == "and" && any)) {
            flush(&mut total, &mut current, &mut any);
        }
    }
    flush(&mut total, &mut current, &mut any);
    values
}
/// Korean date terms; each group lists spellings of one term (spacing).
/// The last word may carry only a listed particle or copula ending, so
/// `그제야` and `오늘날` are not date words, while `오늘이에요` is.
const KO_DATE_TERMS: &[&[&str]] = &[
    &["오늘"],
    &["내일"],
    &["어제"],
    &["모레"],
    &["그제", "그저께"],
    &["주말"],
    &["다음 주", "다음주"],
    &["지난 주", "지난주"],
    &["이번 주", "이번주"],
    &["다음 달", "다음달"],
    &["지난 달", "지난달"],
    &["이번 달", "이번달"],
    &["내년"],
    &["작년"],
    &["올해"],
    &["월요일"],
    &["화요일"],
    &["수요일"],
    &["목요일"],
    &["금요일"],
    &["토요일"],
    &["일요일"],
];
const KO_PARTICLES: &[&str] = &[
    "", "은", "는", "이", "가", "을", "를", "에", "에는", "에도", "엔", "도", "만", "까지", "부터",
    "의", "로", "으로", "과", "와", "처럼", "보다", "이나", "나", "쯤", "에서", "씩",
];
/// Copula and connective endings a date noun takes as a predicate.
const KO_DATE_ENDINGS: &[&str] = &[
    "이에요",
    "예요",
    "이야",
    "이다",
    "입니다",
    "이면",
    "이라",
    "이라서",
    "인데",
    "이고",
    "부터는",
    "까지는",
    "에만",
];
/// Counters by numeral class. A counter counts only as a whole word with an
/// optional particle (`권을`), never as the start of another noun (`세대`).
const KO_NATIVE_COUNTERS: &[&str] = &[
    "시간", "시", "권", "개", "명", "번째", "번", "마리", "살", "잔", "병", "장", "곳", "가지",
    "달", "대",
];
const KO_SINO_COUNTERS: &[&str] = &[
    "분",
    "초",
    "일",
    "개월",
    "월",
    "년",
    "층",
    "원",
    "쪽",
    "페이지",
    "주",
    "박",
];
const KO_NATIVE_TENS: &[(&str, u64)] = &[
    ("스물", 20),
    ("스무", 20),
    ("서른", 30),
    ("마흔", 40),
    ("예순", 60),
    ("일흔", 70),
    ("여든", 80),
    ("아흔", 90),
    ("열", 10),
    ("쉰", 50),
];
const KO_NATIVE_UNITS: &[(&str, u64)] = &[
    ("하나", 1),
    ("다섯", 5),
    ("여섯", 6),
    ("일곱", 7),
    ("여덟", 8),
    ("아홉", 9),
    ("한", 1),
    ("둘", 2),
    ("두", 2),
    ("셋", 3),
    ("세", 3),
    ("넷", 4),
    ("네", 4),
];
/// Native forms that are also ordinary words or noun prefixes (`세일`,
/// `열대`, `네일`): they count only before a separate counter word (`세 시`).
const KO_AMBIGUOUS: &[&str] = &["하나", "한", "두", "세", "네", "열", "스무"];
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
fn ko_tokens(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect()
}
fn strip_prefix<'a>(t: &'a str, words: &[(&str, u64)]) -> Option<(u64, &'a str)> {
    words
        .iter()
        .find_map(|(w, v)| t.strip_prefix(w).map(|rest| (*v, rest)))
}
/// Native numeral prefix (`열다섯`, `스물두`, `세`) with its value.
fn ko_native(t: &str) -> Option<(u64, &str, bool)> {
    let (tens, rest) = strip_prefix(t, KO_NATIVE_TENS).unwrap_or((0, t));
    let (unit, rest) = strip_prefix(rest, KO_NATIVE_UNITS).unwrap_or((0, rest));
    let word = &t[..t.len() - rest.len()];
    (tens + unit > 0).then(|| (tens + unit, rest, KO_AMBIGUOUS.contains(&word)))
}
/// Sino-Korean numeral prefix: digits with place units (`삼십`, `이백오십`)
/// or a single digit (`오`). Returns the value, the rest and whether the
/// numeral is a single character (`오`, `천`), which needs a separate counter.
fn ko_sino(t: &str) -> Option<(u64, &str, bool)> {
    let digit = |c: char| {
        "일이삼사오육칠팔구"
            .chars()
            .position(|d| d == c)
            .map(|i| i as u64 + 1)
    };
    let unit = |c: char| match c {
        '십' => Some(10),
        '백' => Some(100),
        '천' => Some(1000),
        _ => None,
    };
    let (mut total, mut pending, mut used, mut chars) = (0u64, None::<u64>, 0, 0);
    for c in t.chars() {
        if let Some(d) = digit(c).filter(|_| pending.is_none()) {
            pending = Some(d);
        } else if let Some(u) = unit(c) {
            total += pending.take().unwrap_or(1) * u;
        } else {
            break;
        }
        used += c.len_utf8();
        chars += 1;
    }
    total += pending.unwrap_or(0);
    (total > 0).then(|| (total, &t[used..], chars == 1))
}
/// `word` is exactly a counter, optionally followed by a particle.
fn counter_word(word: &str, counters: &[&str]) -> bool {
    counters.iter().any(|c| {
        word.strip_prefix(c)
            .is_some_and(|rest| KO_PARTICLES.contains(&rest))
    })
}
/// Values of Korean number expressions, conservatively: a numeral counts
/// only before a counter of its own class (native `세 시`, `다섯 권`; Sino
/// `삼십 분`, `오 분`) or as an unambiguous native word on its own (`다섯`).
/// Ambiguous or single-character numerals need the counter as a separate
/// word; `이` (also "this") and the idiomatic value 1 never count.
fn ko_number_values(text: &str) -> Vec<u64> {
    let tokens = ko_tokens(text);
    let mut values = Vec::new();
    for (i, t) in tokens.iter().enumerate() {
        let next = tokens.get(i + 1).copied().unwrap_or("");
        if let Some((v, rest, ambiguous)) = ko_native(t) {
            let separate = rest.is_empty() && counter_word(next, KO_NATIVE_COUNTERS);
            let attached = !ambiguous && !rest.is_empty() && counter_word(rest, KO_NATIVE_COUNTERS);
            let alone = !ambiguous && KO_PARTICLES.contains(&rest) && !separate;
            if separate || attached || alone {
                values.push(v);
                continue;
            }
        }
        if let Some((v, rest, single)) = ko_sino(t)
            && !t.starts_with('이')
        {
            let separate = rest.is_empty() && counter_word(next, KO_SINO_COUNTERS);
            let attached = !single && !rest.is_empty() && counter_word(rest, KO_SINO_COUNTERS);
            if separate || attached {
                values.push(v);
            }
        }
    }
    values.retain(|v| *v != 1);
    values
}
/// Digit integers, English number words and Korean number expressions.
fn number_values(text: &str) -> Vec<u64> {
    let mut values = text
        .split(|c: char| !c.is_ascii_digit())
        .filter(|d| !d.is_empty() && d.len() <= 15)
        .filter_map(|d| d.parse::<u64>().ok())
        .collect::<Vec<_>>();
    values.extend(en_number_values(text).into_iter().filter(|v| *v != 1));
    values.extend(ko_number_values(text));
    values
}
/// Date literal and its components (`2026-11-14`, 2026, 11, 14) of a record
/// timestamp or visit period; times of day are not evidence.
fn stamp_evidence(stamp: &str) -> (String, Vec<u64>) {
    let date = stamp.split('T').next().unwrap_or("");
    let parts = date
        .split('-')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect::<Vec<_>>();
    (date.to_owned(), parts)
}
fn ko_term_at(text: &str, term: &str) -> bool {
    let tokens = ko_tokens(text);
    let words = term.split(' ').collect::<Vec<_>>();
    let (last, head) = words.split_last().expect("non-empty term");
    tokens.windows(words.len()).any(|w| {
        w[..head.len()] == *head
            && w[head.len()]
                .strip_prefix(last)
                .is_some_and(|rest| KO_PARTICLES.contains(&rest) || KO_DATE_ENDINGS.contains(&rest))
    })
}
/// Whether `body` uses a date word of either language that `corpus` lacks.
fn ungrounded_date(body: &str, corpus: &str) -> bool {
    let body = body.to_lowercase();
    EN_DATE_TERMS
        .iter()
        .any(|t| word_at(&body, t) && !word_at(corpus, t))
        || KO_DATE_TERMS.iter().any(|group| {
            group.iter().any(|t| ko_term_at(&body, t))
                && !group.iter().any(|t| ko_term_at(corpus, t))
        })
}
/// Bounded check of one derived line (`briefing-line@1`): plain text of at
/// most two sentences, no link/markup/code/action phrase, numbers only when
/// `numbers` has them and date words only when `dates` has them. Reuses the
/// `memo-draft@2` helpers (`candidate_text`, `sentence_count`,
/// `link_or_markup`, the shared action scanner, `numeric_literals`,
/// `number_values`, `ungrounded_date`) with caller-chosen corpora; unlike a
/// memo draft, no record timestamp is number evidence. Not semantic proof.
pub(super) fn check_derived_line(
    body: &str,
    numbers: &str,
    dates: &str,
    max_bytes: usize,
) -> Result<(), InferenceError> {
    use InferenceErrorClass::*;
    if !candidate_text(body, max_bytes) || sentence_count(body) > 2 {
        return Err(InferenceError::of(SchemaViolation));
    }
    if link_or_markup(body) || super::explain::link_code_or_action(body) {
        return Err(InferenceError::of(OutOfScopeInstruction));
    }
    let literals = numeric_literals(numbers)
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>();
    let values = number_values(numbers);
    if numeric_literals(body).iter().any(|n| {
        !literals.contains(n)
            && !(n.bytes().all(|b| b.is_ascii_digit())
                && n.parse::<u64>().is_ok_and(|v| values.contains(&v)))
    }) || number_values(body).iter().any(|v| !values.contains(v))
    {
        return Err(InferenceError::grounding(GroundingKind::Number));
    }
    if ungrounded_date(body, &dates.to_lowercase()) {
        return Err(InferenceError::grounding(GroundingKind::Date));
    }
    Ok(())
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
            // Bounded literal/word checks, not a proof of semantic fidelity,
            // geography or paraphrase accuracy (see the contract's limits).
            // Timestamps are literal evidence only; prose also supplies values.
            let stamps = c
                .records
                .iter()
                .map(|r| r.original.captured_at.as_str())
                .chain(
                    c.records
                        .iter()
                        .filter_map(|r| r.visit.as_ref().map(|v| v.period.as_str())),
                )
                .collect::<Vec<_>>();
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
                // Grounding corpus: this ContextSet's transcripts and the
                // bodies of the records this item cites.
                let prose = artifact
                    .transcripts
                    .iter()
                    .map(|t| t.text.as_str())
                    .chain(
                        c.records
                            .iter()
                            .filter(|r| {
                                item.evidence_refs
                                    .iter()
                                    .any(|e| e.original_id == r.original.id)
                            })
                            .filter_map(|r| r.content.as_ref().map(|b| b.body.as_str())),
                    )
                    .collect::<Vec<_>>()
                    .join("\n");
                // Record timestamps and visit periods ground their date
                // (`2026-11-14`) and its year, month and day values.
                let stamp_dates = stamps.iter().map(|s| stamp_evidence(s)).collect::<Vec<_>>();
                let literals = stamps
                    .iter()
                    .copied()
                    .chain([prose.as_str()])
                    .flat_map(numeric_literals)
                    .chain(stamp_dates.iter().map(|(d, _)| d.as_str()))
                    .collect::<std::collections::BTreeSet<_>>();
                let mut values = number_values(&prose);
                values.extend(stamp_dates.iter().flat_map(|(_, v)| v.iter().copied()));
                if numeric_literals(&item.body).iter().any(|n| {
                    !literals.contains(n)
                        && !(n.bytes().all(|b| b.is_ascii_digit())
                            && n.parse::<u64>().is_ok_and(|v| values.contains(&v)))
                }) || number_values(&item.body)
                    .iter()
                    .any(|v| !values.contains(v))
                {
                    return Err(InferenceError::grounding(Number));
                }
                let date_corpus = format!("{}\n{}", prose, stamps.join("\n")).to_lowercase();
                if ungrounded_date(&item.body, &date_corpus) {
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
/// Output shapes of a request stored before schema ids existed (12428f7).
#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PreA1Output {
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
        items: Vec<LegacyMemoDraft>,
    },
}
/// Validates the output of a pending pre-A1 request (no schema id) under the
/// contract it was dispatched with, so a restored checkpoint completes as
/// written. Plan/Explain/Extract shapes are unchanged; ASR/OCR/memo use the
/// previous shapes and checks, and memo drafts are stored in the previous form.
pub fn validate_pre_a1_output(
    task: Task,
    raw: serde_json::Value,
    c: &OutputContext,
    artifact: &mut RuntimeArtifact,
) -> Result<Vec<ReadCommand>, InferenceError> {
    use InferenceErrorClass::*;
    let schema = || InferenceError::of(SchemaViolation);
    let affiliation = || InferenceError::grounding(GroundingKind::Affiliation);
    if !matches!(
        task,
        Task::PttAsr | Task::CaptureAsr | Task::Vision | Task::Memo
    ) {
        let output = serde_json::from_value(raw).map_err(|_| schema())?;
        return validate_task_output(task, output, c, artifact);
    }
    let output: PreA1Output = serde_json::from_value(raw).map_err(|_| schema())?;
    match (task, output) {
        (
            Task::PttAsr | Task::CaptureAsr,
            PreA1Output::Transcript {
                input_ref: target,
                text,
            },
        ) => {
            if target != c.input_ref {
                return Err(affiliation());
            }
            if !candidate_text(&text, 8192) || artifact.transcripts.len() >= 12 {
                return Err(schema());
            }
            artifact.transcripts.push(TranscriptCandidate {
                input_ref: target,
                text,
                anchor: None,
                method: Some(task),
                frame_refs: vec![],
                uncertainty: None,
                candidate_method: None,
                source_revision: c.source_revision,
            });
            Ok(vec![])
        }
        (
            Task::Vision,
            PreA1Output::Vision {
                input_ref: target,
                text,
                sources,
            },
        ) => {
            if target != c.input_ref || !refs(&sources, c.allowed) {
                return Err(affiliation());
            }
            if !candidate_text(&text, 8192) {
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
                uncertainty: None,
                candidate_method: None,
                source_revision: c.source_revision,
            });
            Ok(vec![])
        }
        (Task::Memo, PreA1Output::Memo { context_ref, items }) => {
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
            if context_ref != c.input_ref || items.iter().any(|i| i.target_ref != c.input_ref) {
                return Err(affiliation());
            }
            if items.is_empty()
                || items.len() > 3
                || items.iter().any(|i| {
                    !candidate_text(&i.body, 2048)
                        || i.sources.is_empty()
                        || sentence_count(&i.body) > 2
                })
            {
                return Err(schema());
            }
            if items.iter().any(|i| !refs(&i.sources, c.allowed)) {
                return Err(affiliation());
            }
            if items.iter().any(|i| link_or_markup(&i.body)) {
                return Err(InferenceError::of(OutOfScopeInstruction));
            }
            if items.iter().any(|i| {
                numeric_literals(&i.body)
                    .iter()
                    .any(|n| !allowed_numbers.contains(n))
            }) {
                return Err(InferenceError::grounding(GroundingKind::Number));
            }
            let mut drafts = Vec::with_capacity(items.len());
            for mut item in items {
                validate_dependencies(c.records, &item.sources).map_err(|_| affiliation())?;
                item.needs_review = true;
                drafts.push(MemoDraft::Legacy(item));
            }
            artifact.drafts = drafts;
            Ok(vec![])
        }
        _ => Err(schema()),
    }
}
