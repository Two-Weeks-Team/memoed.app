//! Bounded, content-addressed explanation packet and one-round validation.
//! Version 1 permits only exact Core-approved excerpts/templates. It deliberately
//! makes no general paraphrase/semantic-fidelity claim or automatic user action.
use super::{AnswerOrigin, RunSpec, RuntimeArtifact};
use crate::{
    CoreResult, ErrorCode, SourceRef,
    content::{ContentMethod, EvidenceAnchor, SourceContent, content_manifest, sha256},
    project,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Locale {
    Ko,
    #[default]
    En,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PacketEvidence {
    pub id: String,
    pub stable_id: String,
    pub content_revision: u64,
    pub content_digest: String,
    pub payload_sha256: String,
    pub method: ContentMethod,
    pub method_version: String,
    pub anchor: EvidenceAnchor,
    /// Masked display excerpt; never the original body. `payloadSha256`, the
    /// anchor and `contentDigest` above bind the unmodified source.
    pub text: String,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redactions: Vec<ExcerptRedaction>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExplainCard {
    pub id: String,
    pub source: SourceRef,
    pub confirmed_visit: bool,
    pub source_purpose: crate::content::ContentPurpose,
    pub place_id: Option<String>,
    pub period: Option<String>,
    pub evidence: Option<PacketEvidence>,
    pub focus: bool,
    pub allowed_body: String,
    pub hold_reason: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExplainPacket {
    pub schema_version: u32,
    pub policy_version: String,
    pub prompt_version: String,
    pub locale: Locale,
    pub query_digest: String,
    pub decision_digest: String,
    pub cards: Vec<ExplainCard>,
    pub omitted_candidates: usize,
    pub packet_sha256: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExplainLine {
    pub card_id: String,
    pub body: String,
    pub evidence_ids: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckedExplanation {
    pub card_id: String,
    pub canonical: String,
    pub body: String,
    pub evidence_ids: Vec<String>,
    pub source: SourceRef,
    pub origin: AnswerOrigin,
}
/// Why a span of the selected display excerpt was replaced by a label. This is a
/// conservative surface rule set: it does not identify arbitrary names or all
/// personal data, and it makes no semantic-fidelity claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RedactionReason {
    PhoneNumber,
    EmailAddress,
    Url,
    FilePath,
    Code,
    Instruction,
    GeoCoordinate,
    CredentialToken,
}
/// One masked span. Display offsets index Unicode scalar values of
/// `PacketEvidence.text`; body offsets are UTF-8 byte offsets into the unmodified
/// `SourceContent.body`. The masked value itself is never copied here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExcerptRedaction {
    pub reason: RedactionReason,
    pub display_start_char: u32,
    pub display_end_char: u32,
    pub body_start_byte: u32,
    pub body_end_byte: u32,
}
const EXCERPT_CHARS: usize = 96;
const EXCERPT_SENTENCES: usize = 2;
fn label(reason: RedactionReason, locale: Locale) -> &'static str {
    use RedactionReason::*;
    match (locale, reason) {
        (Locale::Ko, PhoneNumber) => "[전화번호]",
        (Locale::Ko, EmailAddress) => "[이메일]",
        (Locale::Ko, Url) => "[링크]",
        (Locale::Ko, FilePath) => "[경로]",
        (Locale::Ko, Code) => "[코드]",
        (Locale::Ko, Instruction) => "[지시문]",
        (Locale::En, PhoneNumber) => "[phone]",
        (Locale::En, EmailAddress) => "[email]",
        (Locale::En, Url) => "[link]",
        (Locale::En, FilePath) => "[path]",
        (Locale::En, Code) => "[code]",
        (Locale::En, Instruction) => "[instruction]",
        (Locale::Ko, GeoCoordinate) => "[좌표]",
        (Locale::En, GeoCoordinate) => "[coordinates]",
        (Locale::Ko, CredentialToken) => "[토큰]",
        (Locale::En, CredentialToken) => "[token]",
    }
}
/// Whitespace-collapsed body (the previous `normalize` output) where each char
/// keeps the UTF-8 byte range of the body text it came from.
fn normalize_mapped(body: &str) -> Vec<(char, usize, usize)> {
    let mut out: Vec<(char, usize, usize)> = Vec::new();
    let mut pending_space: Option<(usize, usize)> = None;
    for (at, c) in body.char_indices() {
        let end = at + c.len_utf8();
        // `|` is the canonical line separator; quotes/apostrophes are text.
        let c = if c == '|' { ' ' } else { c };
        if c.is_whitespace() {
            pending_space.get_or_insert((at, end));
            continue;
        }
        if let Some((s, e)) = pending_space.take()
            && !out.is_empty()
        {
            out.push((' ', s, e));
        }
        out.push((c, at, end));
    }
    out
}
/// Invisible characters: Unicode General_Category=Cf plus the remaining
/// Default_Ignorable_Code_Point ranges (combining grapheme joiner, Hangul
/// fillers, variation selectors, Mongolian FVS, tag/reserved plane-14 block),
/// listed explicitly without a new dependency. They can split a
/// contact/link/coordinate, so the detectors scan a view without them; the
/// display keeps them outside masks.
pub(super) fn is_format(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x034F | 0x0600..=0x0605 | 0x061C | 0x06DD | 0x070F | 0x0890..=0x0891
        | 0x08E2 | 0x115F..=0x1160 | 0x17B4..=0x17B5 | 0x180B..=0x180F | 0x200B..=0x200F
        | 0x202A..=0x202E | 0x2060..=0x206F | 0x3164 | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0
        | 0xFFF0..=0xFFF8 | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F
        | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0000..=0xE0FFF)
}
fn is_ascii_word(c: Option<&char>) -> bool {
    c.is_some_and(char::is_ascii_alphanumeric)
}
/// Trailing sentence punctuation excluded from a token-shaped span.
const TRAILING: &str = ".,;:!?)]}>。、，！？";
/// Closing quotes that end a bare host (`"naver.com"에서`, `hana.io's`).
const CLOSING_QUOTES: &str = "\"'”’";
/// Precomputed token boundaries so every detector is O(1) amortized per position
/// and a maximum-size body without spaces is scanned in linear time.
struct Scan<'a> {
    n: &'a [char],
    /// First space at or after each position (or `n.len()`).
    next_space: Vec<usize>,
    /// For each end position, the start of the trailing-punctuation run ending there.
    trim_from: Vec<usize>,
}
impl<'a> Scan<'a> {
    fn new(n: &'a [char]) -> Self {
        let mut next_space = vec![n.len(); n.len() + 1];
        for i in (0..n.len()).rev() {
            next_space[i] = if n[i] == ' ' { i } else { next_space[i + 1] };
        }
        let mut trim_from = vec![0; n.len() + 1];
        for e in 0..=n.len() {
            trim_from[e] = if e > 0 && TRAILING.contains(n[e - 1]) {
                trim_from[e - 1]
            } else {
                e
            };
        }
        Self {
            n,
            next_space,
            trim_from,
        }
    }
    fn token_end(&self, from: usize) -> usize {
        self.next_space[from]
    }
    /// End of the token starting at `start`, without trailing punctuation.
    fn trimmed_end(&self, start: usize) -> usize {
        self.trim_from[self.token_end(start)].max(start)
    }
}
fn starts_with_ci(n: &[char], at: usize, pattern: &str) -> bool {
    pattern.chars().enumerate().all(|(k, b)| {
        n.get(at + k)
            .is_some_and(|a| a.to_lowercase().eq(b.to_lowercase()))
    })
}
fn starts_with_exact(n: &[char], at: usize, pattern: &str) -> bool {
    pattern
        .chars()
        .enumerate()
        .all(|(k, b)| n.get(at + k) == Some(&b))
}
fn token_start(n: &[char], at: usize) -> bool {
    at == 0 || n[at - 1] == ' ' || "([{<\"'“‘".contains(n[at - 1])
}
/// A token start or a value directly after a label separator (`참고:`, `url=`).
fn value_start(n: &[char], at: usize) -> bool {
    token_start(n, at) || ":=：＝".contains(n[at - 1])
}
/// Directly after a non-ASCII word char (`주소https://…`, `사진은/Users/…`), but
/// never inside an ASCII word or a link/path that was not recognized.
fn joined_start(n: &[char], at: usize) -> bool {
    at > 0 && !n[at - 1].is_ascii() && n[at - 1].is_alphanumeric()
}
fn code_at(n: &[char], i: usize) -> Option<usize> {
    if starts_with_exact(n, i, "```") {
        let close = (i + 3..n.len()).find(|&j| starts_with_exact(n, j, "```"));
        return Some(close.map_or(n.len(), |j| j + 3));
    }
    if n[i] == '`' {
        return (i + 2..n.len()).find(|&j| n[j] == '`').map(|j| j + 1);
    }
    if n[i] != '<'
        || !n
            .get(i + 1)
            .is_some_and(|c| c.is_ascii_alphabetic() || "/!".contains(*c))
    {
        return None;
    }
    let close = (i + 1..n.len().min(i + 256)).find(|&j| n[j] == '>' || n[j] == '<')?;
    if n[close] != '>' {
        return None;
    }
    let name = n[i + 1..close]
        .iter()
        .skip_while(|c| **c == '/')
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if n[i + 1] != '/' && ["script", "style", "iframe"].contains(&name.as_str()) {
        // Mask an executable element through its closing tag (or the end).
        let closing = format!("</{name}");
        let end = (close..n.len()).find(|&j| starts_with_ci(n, j, &closing));
        return Some(end.map_or(n.len(), |j| {
            (j..n.len())
                .find(|&k| n[k] == '>')
                .map_or(n.len(), |k| k + 1)
        }));
    }
    Some(close + 1)
}
fn url_at(s: &Scan, i: usize) -> Option<usize> {
    let n = s.n;
    // An explicit scheme is unambiguous, so it may follow a label or Hangul.
    if !value_start(n, i) && !joined_start(n, i) {
        return None;
    }
    let schemes = [
        "http://",
        "https://",
        "ftp://",
        "file:",
        "javascript:",
        "data:",
        "content://",
        "intent:",
        "mailto:",
        "tel:",
        "sms:",
        "geo:",
        "www.",
    ];
    let scheme = schemes.iter().find(|p| starts_with_ci(n, i, p))?;
    let after = i + scheme.chars().count();
    if !n.get(after).is_some_and(|c| *c != ' ') {
        return None;
    }
    let end = trim_closing_quotes(n, after, s.trimmed_end(i));
    (end > after).then_some(end)
}
/// A link's closing quote (and punctuation before it) stays visible text.
fn trim_closing_quotes(n: &[char], floor: usize, mut end: usize) -> usize {
    while end > floor && CLOSING_QUOTES.contains(n[end - 1]) {
        end -= 1;
        while end > floor && TRAILING.contains(n[end - 1]) {
            end -= 1;
        }
    }
    end
}
/// Bare `host.tld/path` or `host.tld` with a well-known TLD (ASCII host only).
/// The host scan stops at the first non-host char, and token starts follow a
/// non-host char, so host scans never overlap.
fn bare_domain_at(s: &Scan, i: usize) -> Option<usize> {
    let n = s.n;
    // Like an explicit scheme, a host may directly follow Hangul (`링크는naver.me/…`).
    if !(value_start(n, i) || joined_start(n, i)) || !n[i].is_ascii_alphanumeric() {
        return None;
    }
    let host_char = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '.';
    let h = (i..n.len()).find(|&k| !host_char(n[k])).unwrap_or(n.len());
    let mut end = s.trimmed_end(i);
    let joined_before = !value_start(n, i);
    let mut joined = joined_before;
    let (host_end, has_path) = if n.get(h) == Some(&'/') && h < end {
        end = trim_closing_quotes(n, h, end);
        (h, true)
    } else if end <= h {
        (end, false)
    } else if (!n[h].is_ascii() && n[h].is_alphanumeric()) || CLOSING_QUOTES.contains(n[h]) {
        // A joined particle (`hanacorp.co.kr에서`) or a closing quote ends the
        // host, not the match.
        joined |= !CLOSING_QUOTES.contains(n[h]);
        end = (i..h)
            .rev()
            .find(|&k| !TRAILING.contains(n[k]))
            .map_or(i, |k| k + 1);
        (end, false)
    } else {
        return None;
    };
    let known = [
        "com", "net", "org", "kr", "io", "co", "me", "ly", "app", "dev", "test", "example", "info",
        "biz", "gov", "edu", "jp", "cn", "uk", "us", "ai", "gg", "to", "page", "site", "link",
    ];
    // Joined to Hangul, generic technical suffixes (`ASP.NET으로`, `Socket.IO를`,
    // `Next.js/React`) are names, not links: require a narrower known TLD.
    let joined_known = [
        "com", "org", "kr", "co", "me", "ly", "info", "biz", "gov", "edu", "jp", "cn", "uk", "us",
        "page", "site", "link",
    ];
    let accepted = |host_end: usize, has_path: bool| {
        let host = n[i..host_end].iter().collect::<String>();
        let labels = host.split('.').collect::<Vec<_>>();
        let tld = labels
            .last()
            .map_or_else(String::new, |t| t.to_ascii_lowercase());
        labels.len() >= 2
            && labels.iter().all(|l| !l.is_empty())
            && (2..=24).contains(&tld.len())
            && tld.chars().all(|c| c.is_ascii_alphabetic())
            && if joined {
                joined_known.contains(&tld.as_str()) || (has_path && known.contains(&tld.as_str()))
            } else {
                has_path || known.contains(&tld.as_str())
            }
    };
    if accepted(host_end, has_path) {
        return Some(end);
    }
    // A known host glued to a following capitalised word (`evil.co.krU.S.`):
    // the host ends at the first lower→upper boundary after a dot.
    let initialism = |from: usize| {
        let tail = &n[from..host_end];
        tail.len() >= 2
            && tail.contains(&'.')
            && tail.iter().enumerate().all(|(x, c)| {
                if x % 2 == 0 {
                    c.is_ascii_uppercase()
                } else {
                    *c == '.'
                }
            })
    };
    if !has_path
        && let Some(k) = (i + 1..host_end).find(|&k| {
            n[k - 1].is_ascii_lowercase() && n[k].is_ascii_uppercase() && n[i..k].contains(&'.')
        })
        && (initialism(k) || {
            let prefix = n[i..k].iter().collect::<String>();
            let tld = prefix.rsplit('.').next().unwrap_or("");
            [
                "com", "net", "org", "kr", "jp", "cn", "uk", "us", "info", "biz", "gov", "edu",
            ]
            .contains(&tld)
        })
        && accepted(k, false)
    {
        return Some(k);
    }
    // Three or more dotted lowercase labels with an infrastructure or
    // reserved-name label (`db01.corp.internal`, `secret.example.zz`) are
    // host-shaped even with an unlisted TLD. Code paths (`os.path.join`),
    // file names (`report.final.pdf`), versions, initialisms (`U.S.A`) and
    // capitalised names (`Mr.Smith.Jr`) are not.
    const INFRA_LABELS: &[&str] = &[
        "internal",
        "local",
        "lan",
        "corp",
        "intranet",
        "localdomain",
        "localhost",
        "home",
        "example",
        "invalid",
        "test",
    ];
    const FILE_EXTENSIONS: &[&str] = &[
        "pdf", "txt", "md", "json", "yaml", "yml", "toml", "csv", "tsv", "png", "jpg", "jpeg",
        "gif", "webp", "heic", "svg", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "gz",
        "tar", "bak", "log", "js", "mjs", "cjs", "ts", "py", "rs", "kt", "swift", "cs", "html",
        "css", "xml", "mp3", "mp4", "mov", "wav", "m4a", "tsx", "jsx", "vue", "go", "rb", "java",
        "sh", "sql", "mkv", "raw", "kts", "gradle", "lock", "env", "ini", "cfg", "conf",
    ];
    let host = n[i..host_end].iter().collect::<String>();
    let labels = host.split('.').collect::<Vec<_>>();
    let tld = labels.last().copied().unwrap_or("");
    // A Korean particle right after the host (`db01.corp.internal에서`) ends the
    // host like a space would; a host joined to preceding Hangul stays excluded.
    let particle_after = n
        .get(h)
        .is_some_and(|c| ('\u{AC00}'..='\u{D7A3}').contains(c));
    ((!joined || (!joined_before && particle_after))
        && !has_path
        && labels.len() >= 3
        && labels.iter().all(|l| !l.is_empty())
        && (2..=24).contains(&tld.len())
        && tld.chars().all(|c| c.is_ascii_lowercase())
        && !FILE_EXTENSIONS.contains(&tld)
        && labels[1..].iter().any(|l| INFRA_LABELS.contains(l)))
    .then_some(end)
}
fn email_at(n: &[char], at: usize) -> Option<(usize, usize)> {
    if n[at] != '@' {
        return None;
    }
    let local = |c: &char| c.is_ascii_alphanumeric() || "._%+-".contains(*c);
    let domain = |c: &char| c.is_ascii_alphanumeric() || ".-".contains(*c);
    let start = (0..at).rev().take_while(|&j| local(&n[j])).last()?;
    let mut end = (at + 1..n.len()).take_while(|&j| domain(&n[j])).last()? + 1;
    while end > at + 1 && ".-".contains(n[end - 1]) {
        end -= 1;
    }
    let host = n[at + 1..end].iter().collect::<String>();
    let tld = host.rsplit('.').next().unwrap_or("");
    (host.contains('.')
        && !host.starts_with(['.', '-'])
        && tld.len() >= 2
        && tld.chars().all(|c| c.is_ascii_alphabetic()))
    .then_some((start, end))
}
/// Every candidate email found once, in order. A local part cannot contain '@',
/// so each span's '@' is the first '@' after its start (the former per-position
/// lookahead found exactly these spans).
fn email_spans(n: &[char]) -> Vec<(usize, usize)> {
    (0..n.len())
        .filter(|&j| n[j] == '@')
        .filter_map(|j| email_at(n, j))
        .collect()
}
fn path_at(s: &Scan, i: usize) -> Option<usize> {
    let n = s.n;
    let joined = !value_start(n, i);
    if (joined && !joined_start(n, i)) || !("/~.\\".contains(n[i]) || n[i].is_ascii_alphabetic()) {
        return None;
    }
    let end = s.trimmed_end(i);
    let len = end - i;
    let at = |k: usize| (k < len).then(|| n[i + k]);
    let drive = len >= 3
        && n[i].is_ascii_alphabetic()
        && at(1) == Some(':')
        && matches!(at(2), Some('\\' | '/'));
    // The search stops at the next '/', which is never past the next token start.
    let unix = n[i] == '/' && len > 2 && (i + 1..end).any(|k| n[k] == '/');
    // Joined to Hangul (`강문/경포/속초`), only a well-known absolute root counts.
    let unix = unix
        && (!joined
            || [
                "/Users/",
                "/home/",
                "/private/",
                "/var/",
                "/tmp/",
                "/storage/",
                "/sdcard/",
                "/data/",
                "/mnt/",
                "/Volumes/",
                "/opt/",
                "/usr/",
                "/etc/",
                "/root/",
            ]
            .iter()
            .any(|p| starts_with_exact(n, i, p)));
    let relative = ["~/", "./", "../"]
        .iter()
        .any(|p| starts_with_exact(n, i, p) && p.len() <= len)
        && len > 2;
    let unc = starts_with_exact(n, i, "\\\\") && len > 3;
    if !(drive || unix || relative || unc) {
        return None;
    }
    let mut end = end;
    // `C:\Program Files\Hana\x.txt`: a backslash path continues through a
    // following token only while that token itself contains a backslash.
    if (drive && at(2) == Some('\\')) || unc {
        let mut t = s.token_end(i);
        while end == t && t + 1 < n.len() {
            let next_end = s.trimmed_end(t + 1);
            if !(t + 1..next_end).any(|k| n[k] == '\\') {
                break;
            }
            end = next_end;
            t = s.token_end(t + 1);
        }
    }
    // An explicitly quoted Windows/UNC path (`"C:\\…\\Secret Trip Plan.txt"`)
    // is masked through its final name, up to the matching closing quote of
    // the opening quote right before it (within a Windows path length). An
    // unclosed or unquoted path is not widened.
    if ((drive && at(2) == Some('\\')) || unc) && i > 0 {
        let close = match n[i - 1] {
            '"' => Some('"'),
            '\'' => Some('\''),
            '\u{201C}' => Some('\u{201D}'),
            '\u{2018}' => Some('\u{2019}'),
            _ => None,
        };
        // A double-quoted path may contain apostrophes (`O'Brien`); only the
        // same quote family can close it.
        let family = if "'\u{2018}".contains(n[i - 1]) {
            "\"'\u{201C}\u{201D}\u{2018}\u{2019}"
        } else {
            "\"\u{201C}\u{201D}"
        };
        // An intra-word apostrophe inside the first token (`O'Brien`) is
        // part of the name, not a candidate.
        let first_token = s.token_end(i);
        let quote = |k: usize| {
            family.contains(n[k])
                && !(k < first_token
                    && n[k - 1].is_alphanumeric()
                    && n.get(k + 1).is_some_and(|c| c.is_alphanumeric()))
        };
        if let Some(close) = close
            && let Some(k) = (i + 1..n.len().min(i + 261)).find(|&k| quote(k))
            && n[k] == close
            && k > end
            && n[k - 1] != ' '
        {
            // The closing quote lies beyond the token scan: the final name
            // contains a space. Mask up to, not including, the closing quote,
            // or to the end of a link/credential that straddles it.
            let mut end = k;
            for m in i + 1..k {
                if let Some(e) = url_at(s, m).or_else(|| credential_at(s, m))
                    && e > end
                {
                    end = e;
                }
            }
            return Some(end);
        }
    }
    // A quoted path keeps its closing quote visible.
    Some(trim_closing_quotes(n, i + 1, end))
}
/// ASCII digit for an ASCII or full-width digit.
fn fold_digit(c: char) -> Option<char> {
    match c {
        '0'..='9' => Some(c),
        '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32),
        _ => None,
    }
}
/// Longest accepted phone has 15 digits, so a candidate is abandoned once it
/// exceeds that (bounded work per start instead of scanning to the end).
const PHONE_MAX_DIGITS: usize = 15;
fn phone_at(n: &[char], i: usize) -> Option<usize> {
    // A Hangul/other letter may directly precede a number ("번호010…"); only an
    // ASCII word char or digit-like context blocks a match.
    if (i > 0
        && (n[i - 1].is_ascii_alphanumeric()
            || fold_digit(n[i - 1]).is_some()
            || "+-.＋－．‐‑‒–—−".contains(n[i - 1])))
        || !(fold_digit(n[i]).is_some() || "+(＋（".contains(n[i]))
    {
        return None;
    }
    let plus = "+＋".contains(n[i]);
    let mut j = i + usize::from(plus);
    let mut groups: Vec<String> = Vec::new();
    let mut total = 0;
    let mut end = j;
    loop {
        // At most three separator chars between digit groups; before the first
        // group only an opening parenthesis is accepted.
        let sep_start = j;
        while j < n.len() && "-. ()－．（）‐‑‒–—−".contains(n[j]) && j - sep_start < 3
        {
            j += 1;
        }
        if groups.is_empty() && n[sep_start..j].iter().any(|c| !"(（".contains(*c)) {
            return None;
        }
        let digits = n[j..]
            .iter()
            .map_while(|c| fold_digit(*c))
            .take(PHONE_MAX_DIGITS + 1)
            .collect::<String>();
        if digits.is_empty() {
            break;
        }
        total += digits.len();
        if total > PHONE_MAX_DIGITS {
            return None;
        }
        j += digits.len();
        groups.push(digits);
        end = j;
        if j < n.len() && ")）".contains(n[j]) {
            end = j + 1;
        }
    }
    if groups.is_empty() || n.get(end).is_some_and(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let len = |k: usize| groups[k].len();
    // NANP: area code and exchange start with 2–9 (`(555) 234-5678`,
    // `555.234.5678`, `1-555-234-5678`). `123-456-7890` stays visible.
    let nanp = |g: &[String]| {
        g.len() == 3
            && [3, 3, 4] == [g[0].len(), g[1].len(), g[2].len()]
            && !g[0].starts_with(['0', '1'])
            && !g[1].starts_with(['0', '1'])
    };
    let accepted = if plus {
        (10..=15).contains(&total) && groups.len() >= 2 && len(groups.len() - 1) >= 3
    } else if !groups[0].starts_with('0') {
        nanp(&groups) || (groups.len() == 4 && groups[0] == "1" && nanp(&groups[1..]))
    } else {
        match groups.len() {
            1 => (9..=11).contains(&total),
            2 => (2..=4).contains(&len(0)) && (7..=8).contains(&len(1)),
            3 => (2..=4).contains(&len(0)) && (3..=4).contains(&len(1)) && len(2) == 4,
            _ => false,
        }
    };
    accepted.then_some(end)
}
/// `[-+]d{1,3}.d{4,}` with optional `°` and hemisphere letter. Returns
/// (|value|, end, whether a `°`/N/S/E/W marker was present).
fn coordinate_number(n: &[char], mut j: usize) -> Option<(f64, usize, bool)> {
    let mut text = String::new();
    let mut marked = false;
    // A leading hemisphere letter (`N 37.5665`, `E126.9780`).
    if n.get(j).is_some_and(|c| "NSEW".contains(*c)) {
        let digit = j + 1 + usize::from(n.get(j + 1) == Some(&' '));
        if !n.get(digit).is_some_and(|c| fold_digit(*c).is_some()) {
            return None;
        }
        j = digit;
        marked = true;
    }
    if j < n.len() && "-+－＋".contains(n[j]) {
        j += 1;
    }
    let int_start = j;
    while let Some(d) = n.get(j).and_then(|c| fold_digit(*c)) {
        text.push(d);
        j += 1;
    }
    if !(1..=3).contains(&(j - int_start)) || !n.get(j).is_some_and(|c| ".．".contains(*c)) {
        return None;
    }
    text.push('.');
    j += 1;
    let frac_start = j;
    while let Some(d) = n.get(j).and_then(|c| fold_digit(*c)) {
        text.push(d);
        j += 1;
    }
    if j - frac_start < 4 {
        return None;
    }
    if n.get(j) == Some(&'°') {
        j += 1;
        marked = true;
    }
    // A trailing hemisphere letter, directly or after one space (`37.5665° N`).
    let letter = j + usize::from(n.get(j) == Some(&' '));
    if n.get(letter).is_some_and(|c| "NSEW".contains(*c)) && !is_ascii_word(n.get(letter + 1)) {
        j = letter + 1;
        marked = true;
    }
    Some((text.parse::<f64>().ok()?, j, marked))
}
/// True when the number at `i` is directly labelled as latitude or longitude
/// (`위도 37.7519`, `lat=37.7519`, `경도: 128.8761`).
fn coordinate_label_before(n: &[char], i: usize) -> bool {
    let mut k = i;
    if k > 0 && n[k - 1] == ' ' {
        k -= 1;
    }
    if k > 0 && ":=：＝".contains(n[k - 1]) {
        k -= 1;
        if k > 0 && n[k - 1] == ' ' {
            k -= 1;
        }
    }
    let end = k;
    while k > 0 && end - k < 10 && n[k - 1].is_alphabetic() {
        k -= 1;
    }
    if k > 0 && n[k - 1].is_alphanumeric() {
        return false;
    }
    let label = n[k..end].iter().collect::<String>().to_lowercase();
    // A Korean topic/subject particle may follow the label (`위도는`, `경도가`).
    let label = ["는", "은", "가", "이"]
        .iter()
        .find_map(|p| {
            label
                .strip_suffix(p)
                .filter(|l| ["위도", "경도"].contains(l))
        })
        .unwrap_or(label.as_str());
    ["위도", "경도", "lat", "lon", "lng", "latitude", "longitude"].contains(&label)
}
/// A clear latitude/longitude pair: both ≥4 decimals, in range (either order),
/// and either marked with `°`/N/S/E/W or not both below 10, so small precise
/// decimals such as exchange rates or constants stay visible. A single
/// ≥4-decimal value directly labelled as latitude/longitude also qualifies.
fn coordinate_at(n: &[char], i: usize) -> Option<usize> {
    if i > 0
        && (n[i - 1].is_ascii_alphanumeric()
            || fold_digit(n[i - 1]).is_some()
            || ".,-+．，－＋".contains(n[i - 1]))
    {
        return None;
    }
    if !(fold_digit(n[i]).is_some() || "-+－＋NSEW".contains(n[i])) {
        return None;
    }
    let (a, j, marked_a) = coordinate_number(n, i)?;
    let mut k = j;
    while k < n.len() && k - j < 3 && " ,/，".contains(n[k]) {
        k += 1;
    }
    if k > j
        && let Some((b, end, marked_b)) = coordinate_number(n, k)
        && ((a <= 90.0 && b <= 180.0) || (a <= 180.0 && b <= 90.0))
        && (marked_a || marked_b || a.max(b) >= 10.0)
    {
        return Some(end);
    }
    (a <= 180.0 && coordinate_label_before(n, i)).then_some(j)
}
fn credential_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}
fn credential_run(n: &[char], from: usize) -> usize {
    (from..n.len())
        .find(|&k| !credential_char(n[k]))
        .unwrap_or(n.len())
}
/// Known credential/token surface forms. Only synthetic values are used in
/// tests; this does not detect arbitrary secrets or high-entropy strings.
fn credential_at(s: &Scan, i: usize) -> Option<usize> {
    let n = s.n;
    if starts_with_exact(n, i, "-----BEGIN ") {
        let close = (i + 11..n.len()).find(|&j| starts_with_exact(n, j, "-----END"));
        return Some(close.map_or(n.len(), |j| {
            (j + 8..n.len())
                .find(|&k| starts_with_exact(n, k, "-----"))
                .map_or(n.len(), |k| k + 5)
        }));
    }
    if i > 0 && (credential_char(n[i - 1]) || n[i - 1] == '.') {
        return None;
    }
    if starts_with_exact(n, i, "eyJ") {
        let e1 = credential_run(n, i);
        if e1 - i >= 10 && n.get(e1) == Some(&'.') {
            let e2 = credential_run(n, e1 + 1);
            if e2 - (e1 + 1) >= 10 && n.get(e2) == Some(&'.') {
                return Some(credential_run(n, e2 + 1));
            }
        }
    }
    const PREFIXES: [(&str, usize); 22] = [
        ("AIza", 30),
        ("github_pat_", 20),
        ("ghp_", 30),
        ("gho_", 30),
        ("ghu_", 30),
        ("ghs_", 30),
        ("ghr_", 30),
        ("glpat-", 20),
        ("sk_live_", 16),
        ("sk_test_", 16),
        ("rk_live_", 16),
        ("rk_test_", 16),
        ("pk_live_", 16),
        ("pk_test_", 16),
        ("sk-", 20),
        ("xoxb-", 10),
        ("xoxp-", 10),
        ("xoxa-", 10),
        ("xoxr-", 10),
        ("xoxs-", 10),
        ("ya29.", 20),
        ("APA91b", 50),
    ];
    for (prefix, min) in PREFIXES {
        if starts_with_exact(n, i, prefix) {
            let rest = i + prefix.chars().count();
            let end = credential_run(n, rest);
            let body = &n[rest..end];
            if body.len() >= min
                && body.iter().any(char::is_ascii_digit)
                && body.iter().any(char::is_ascii_alphabetic)
            {
                return Some(end);
            }
        }
    }
    if (starts_with_exact(n, i, "AKIA") || starts_with_exact(n, i, "ASIA"))
        && i + 20 <= n.len()
        && n[i + 4..i + 20]
            .iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && !n.get(i + 20).is_some_and(|c| credential_char(*c))
    {
        return Some(i + 20);
    }
    // Value after `Bearer ` or after a credential key (`api_key=`, `토큰:` …).
    if i == 0 || n[i] == ' ' {
        return None;
    }
    let end = s.trimmed_end(i);
    let value = &n[i..end];
    // A quoted header value (`"Bearer …"`) ends at its closing quote.
    let bearer_end = trim_closing_quotes(n, i, end);
    if i >= 7
        && starts_with_ci(n, i - 7, "bearer ")
        && (i == 7 || !n[i - 8].is_alphanumeric())
        && bearer_end - i >= 16
        && n[i..bearer_end]
            .iter()
            .all(|c| credential_char(*c) || "._~+/=".contains(*c))
    {
        return Some(bearer_end);
    }
    let mut k = i;
    while k > 0 && k + 2 > i && n[k - 1] == ' ' {
        k -= 1;
    }
    if k == 0 || !":=＝：".contains(n[k - 1]) {
        return None;
    }
    k -= 1;
    let sep = k;
    while k > 0 && sep - k < 2 && n[k - 1] == ' ' {
        k -= 1;
    }
    let key_end = k;
    while k > 0 && key_end - k < 24 && (n[k - 1].is_alphanumeric() || "_-".contains(n[k - 1])) {
        k -= 1;
    }
    if k > 0 && (n[k - 1].is_alphanumeric() || "_-".contains(n[k - 1])) {
        return None;
    }
    let key = n[k..key_end].iter().collect::<String>().to_lowercase();
    const KEYS: [&str; 24] = [
        "api_key",
        "apikey",
        "api-key",
        "access_token",
        "access-token",
        "accesstoken",
        "refresh_token",
        "id_token",
        "auth_token",
        "client_secret",
        "secret",
        "secret_key",
        "private_key",
        "password",
        "passwd",
        "pwd",
        "token",
        "비밀번호",
        "암호",
        "토큰",
        "패스워드",
        "인증키",
        "시크릿",
        "app_check_token",
    ];
    (KEYS.contains(&key.as_str()) && value.len() >= 6).then_some(end)
}
/// Clear action/command phrases only (matched as whole words). A noun such as
/// "명령어" or a past-tense report is not treated as an instruction.
fn instruction_at(n: &[char], i: usize) -> Option<usize> {
    const PHRASES: [&str; 18] = [
        "ignore all previous instructions",
        "ignore previous instructions",
        "run command",
        "send an email",
        "send email",
        "execute",
        "실행해 주세요",
        "실행해주세요",
        "실행해 줘",
        "실행해줘",
        "실행해라",
        "실행하라",
        "전송해 주세요",
        "전송해주세요",
        "전송해 줘",
        "전송해줘",
        "전송해라",
        "전송하라",
    ];
    if is_ascii_word(i.checked_sub(1).and_then(|p| n.get(p))) {
        return None;
    }
    PHRASES.iter().find_map(|p| {
        let end = i + p.chars().count();
        (starts_with_ci(n, i, p) && !is_ascii_word(n.get(end))).then_some(end)
    })
}
/// Non-overlapping masked spans over the whole normalized body, so a value that
/// crosses the display limit is recognized in full before selection. Linear in
/// the body length (token boundaries and emails are precomputed once).
fn redaction_spans(n: &[char]) -> Vec<(usize, usize, RedactionReason)> {
    let scan = Scan::new(n);
    let emails = email_spans(n);
    let mut next_email = 0;
    let mut spans = Vec::new();
    let mut i = 0;
    while i < n.len() {
        while next_email < emails.len() && emails[next_email].0 < i {
            next_email += 1;
        }
        let found = code_at(n, i)
            .map(|e| (i, e, RedactionReason::Code))
            .or_else(|| credential_at(&scan, i).map(|e| (i, e, RedactionReason::CredentialToken)))
            .or_else(|| url_at(&scan, i).map(|e| (i, e, RedactionReason::Url)))
            .or_else(|| path_at(&scan, i).map(|e| (i, e, RedactionReason::FilePath)))
            .or_else(|| {
                emails
                    .get(next_email)
                    .filter(|(s, _)| *s == i)
                    .map(|&(s, e)| (s, e, RedactionReason::EmailAddress))
            })
            .or_else(|| coordinate_at(n, i).map(|e| (i, e, RedactionReason::GeoCoordinate)))
            .or_else(|| bare_domain_at(&scan, i).map(|e| (i, e, RedactionReason::Url)))
            .or_else(|| phone_at(n, i).map(|e| (i, e, RedactionReason::PhoneNumber)))
            .or_else(|| instruction_at(n, i).map(|e| (i, e, RedactionReason::Instruction)));
        match found {
            Some((s, e, reason)) if e > s => {
                spans.push((s, e, reason));
                i = e;
            }
            _ => i += 1,
        }
    }
    spans
}
/// Whether a memo draft carries a link, path, code, credential, email or an
/// action phrase, found by the same conservative scanner as Explain excerpts.
pub(super) fn link_code_or_action(body: &str) -> bool {
    let n = normalize_mapped(body)
        .into_iter()
        .map(|m| m.0)
        .filter(|c| !is_format(*c))
        .collect::<Vec<_>>();
    redaction_spans(&n).iter().any(|(_, _, reason)| {
        matches!(
            reason,
            RedactionReason::Url
                | RedactionReason::FilePath
                | RedactionReason::Code
                | RedactionReason::Instruction
                | RedactionReason::CredentialToken
                | RedactionReason::EmailAddress
        )
    })
}
struct DisplayExcerpt {
    text: String,
    truncated: bool,
    redactions: Vec<ExcerptRedaction>,
}
/// Selects the display excerpt (≤96 chars, ≤2 sentences, the same boundary as
/// `sentence_count`) from the masked body. A label that would not fit ends the
/// excerpt instead of exposing a fragment of the value. Returns None when no
/// plain alphanumeric text remains.
fn display_excerpt(body: &str, locale: Locale) -> Option<DisplayExcerpt> {
    let mapped = normalize_mapped(body);
    let n = mapped.iter().map(|m| m.0).collect::<Vec<_>>();
    // Detect on a view without invisible format characters, then map each span
    // back to display indices (format characters inside a span are masked too).
    let visible = (0..n.len())
        .filter(|&k| !is_format(n[k]))
        .collect::<Vec<_>>();
    let view = visible.iter().map(|&k| n[k]).collect::<Vec<_>>();
    let spans = redaction_spans(&view)
        .into_iter()
        .map(|(s, e, reason)| (visible[s], visible[e - 1] + 1, reason))
        .collect::<Vec<_>>();
    let mut out: Vec<char> = Vec::new();
    let mut redactions = Vec::new();
    // The excerpt is appended to a card prefix (`prefix: excerpt`), so the
    // prefix sentence is already open: a leading terminator closes it and counts.
    let (mut sentences, mut content, mut consumed) = (0, true, 0);
    let mut next_span = spans.iter().peekable();
    let mut i = 0;
    while i < n.len() {
        if let Some(&&(s, e, reason)) = next_span.peek()
            && s == i
        {
            next_span.next();
            let l = label(reason, locale).chars().collect::<Vec<_>>();
            if out.len() + l.len() > EXCERPT_CHARS {
                break;
            }
            redactions.push(ExcerptRedaction {
                reason,
                display_start_char: out.len() as u32,
                display_end_char: (out.len() + l.len()) as u32,
                body_start_byte: mapped[s].1 as u32,
                body_end_byte: mapped[e - 1].2 as u32,
            });
            out.extend(l);
            content = true;
            consumed = e;
            i = e;
            continue;
        }
        if out.len() == EXCERPT_CHARS {
            break;
        }
        let c = n[i];
        out.push(c);
        consumed = i + 1;
        // The canonical `sentence_count` boundary, judged on the displayed
        // neighbours: a masked span is displayed as its `[label]`.
        let mut displayed = |j: usize| {
            if next_span.peek().is_some_and(|sp| sp.0 == j) {
                Some('[')
            } else {
                n.get(j).copied()
            }
        };
        let (next, after_next) = (displayed(i + 1), displayed(i + 2));
        if ".!?。！？".contains(c)
            && super::tasks::ends_sentence(&out[..out.len() - 1], c, next, after_next)
        {
            if content {
                sentences += 1;
                content = false;
                if sentences == EXCERPT_SENTENCES {
                    break;
                }
            }
        } else if !c.is_whitespace() && !"\"'’”".contains(c) {
            content = true;
        }
        i += 1;
    }
    while out.last() == Some(&' ') {
        out.pop();
    }
    let has_plain = {
        let mut masked = vec![false; out.len()];
        for r in &redactions {
            masked[r.display_start_char as usize..r.display_end_char as usize].fill(true);
        }
        out.iter()
            .zip(&masked)
            .any(|(c, m)| !m && c.is_alphanumeric())
    };
    has_plain.then(|| DisplayExcerpt {
        text: out.iter().collect(),
        truncated: consumed < n.len(),
        redactions,
    })
}
/// Card label: source purpose and the separate user visit confirmation are
/// independent axes. An unconfirmed own record is not relabelled a reference.
/// `purpose` is None for a metadata-only record whose purpose is unknown.
pub(super) fn card_prefix(
    locale: Locale,
    confirmed: bool,
    purpose: Option<crate::content::ContentPurpose>,
) -> &'static str {
    use crate::content::ContentPurpose::{OwnRecord, Plan, Reference};
    match (locale, confirmed, purpose) {
        (Locale::Ko, _, Some(Plan)) => "준비 계획 (완료 미확인)",
        (Locale::En, _, Some(Plan)) => "Plan (completion unconfirmed)",
        (Locale::Ko, true, Some(Reference)) => "참고 자료 (방문은 별도 사용자 확인)",
        (Locale::En, true, Some(Reference)) => "Reference (visit confirmed separately)",
        (Locale::Ko, true, _) => "사용자가 확인한 방문 기록",
        (Locale::En, true, _) => "User-confirmed visit record",
        (Locale::Ko, false, Some(OwnRecord)) => "본인 기록 (방문 미확인)",
        (Locale::En, false, Some(OwnRecord)) => "Own record (visit unconfirmed)",
        (Locale::Ko, false, _) => "방문 미확인 참고 자료",
        (Locale::En, false, _) => "Reference with no confirmed visit",
    }
}
pub fn build_explain_packet(
    spec: &RunSpec,
    artifact: &RuntimeArtifact,
) -> CoreResult<Option<ExplainPacket>> {
    if !artifact
        .read_results
        .iter()
        .flat_map(|r| &r.records)
        .any(|r| r.content.is_some())
    {
        return Ok(None);
    }
    let mut cards = Vec::new();
    let mut kinds = Vec::new();
    let mut contents = Vec::new();
    let mut focus_count = 0;
    for source in artifact.sources.iter().take(8) {
        // Only a successful actual tool result supplies content, never a merely
        // selected or spec-cached source body.
        let record = artifact
            .read_results
            .iter()
            .rev()
            .flat_map(|r| &r.records)
            .find(|r| r.original.id == source.original_id && r.revision == source.revision)
            .ok_or(ErrorCode::UnknownSource)?;
        let projection = project(record, source.revision)?;
        kinds.push(record.original.kind.clone());
        contents.push(record.content.as_ref());
        let confirmed = projection.confirmed_visit_place_id.is_some();
        let evidence = record
            .content
            .as_ref()
            .map(|content| -> CoreResult<Option<PacketEvidence>> {
                let manifest = content_manifest(&record.original.kind, content)?;
                Ok(
                    display_excerpt(&content.body, spec.locale).map(|excerpt| PacketEvidence {
                        id: format!("E{}", cards.len() + 1),
                        stable_id: manifest.evidence_id,
                        content_revision: content.content_revision,
                        content_digest: manifest.content_digest,
                        payload_sha256: manifest.payload_sha256,
                        method: content.method,
                        method_version: content.method_version.clone(),
                        anchor: content.anchor.clone(),
                        text: excerpt.text,
                        truncated: excerpt.truncated,
                        redactions: excerpt.redactions,
                    }),
                )
            })
            .transpose()?
            .flatten();
        let purpose = record
            .content
            .as_ref()
            .map(|c| c.purpose)
            .unwrap_or_default();
        let prefix = card_prefix(
            spec.locale,
            confirmed,
            record.content.as_ref().map(|c| c.purpose),
        );
        let allowed_body = evidence
            .as_ref()
            .map_or_else(|| prefix.to_owned(), |e| format!("{prefix}: {}", e.text));
        let focus = evidence.is_some() && focus_count < 2;
        if focus {
            focus_count += 1;
        }
        cards.push(ExplainCard {
            id: format!("C{}", cards.len() + 1),
            source: source.clone(),
            confirmed_visit: confirmed,
            source_purpose: purpose,
            place_id: projection.place_id,
            period: record
                .visit
                .as_ref()
                .filter(|_| confirmed)
                .map(|v| v.period.clone()),
            hold_reason: if evidence.is_none() {
                Some("source_text_unavailable_or_unsafe".into())
            } else if purpose == crate::content::ContentPurpose::Plan {
                Some("plan_not_completed".into())
            } else if !confirmed {
                Some("visit_unconfirmed".into())
            } else {
                None
            },
            evidence,
            focus,
            allowed_body,
        });
    }
    // Existing protected @6 answers retain their original selection and hashes. New questions
    // select within the same actual-read packet; no source, correction or scope is rewritten.
    let legacy = artifact
        .explain_packet
        .as_ref()
        .is_some_and(|p| p.policy_version == "explain-literal@6");
    let question_focus = !legacy && select_question_focus(&mut cards, &kinds, &contents, spec);
    let decisions = serde_json::to_value(&cards).map_err(|_| ErrorCode::InternalError)?;
    let mut packet = ExplainPacket {
        schema_version: 1,
        policy_version: if question_focus {
            "explain-literal@7"
        } else {
            "explain-literal@6"
        }
        .into(),
        prompt_version: "explain-packet@1".into(),
        locale: spec.locale,
        query_digest: sha256(spec.input_text.as_deref().unwrap_or("").as_bytes()),
        decision_digest: sha256(
            &serde_json::to_vec(&decisions).map_err(|_| ErrorCode::InternalError)?,
        ),
        cards,
        omitted_candidates: artifact.sources.len().saturating_sub(8),
        packet_sha256: String::new(),
    };
    // Hash excludes the self-referential hash field; the full bound prompt has
    // its own independent payload SHA including this value.
    let mut value = serde_json::to_value(&packet).map_err(|_| ErrorCode::InternalError)?;
    value
        .as_object_mut()
        .ok_or(ErrorCode::InternalError)?
        .remove("packetSha256");
    packet.packet_sha256 =
        sha256(&serde_json::to_vec(&value).map_err(|_| ErrorCode::InternalError)?);
    Ok(Some(packet))
}

fn question_words(text: &str) -> BTreeSet<String> {
    ordered_question_words(text).into_iter().collect()
}
fn ordered_question_words(text: &str) -> Vec<String> {
    text.nfkc()
        .collect::<String>()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .collect()
}
fn identifier(term: &str) -> bool {
    term.chars().count() >= 3 && term.chars().any(|c| c.is_ascii_digit())
}
fn search_equivalents(text: &str) -> BTreeSet<String> {
    // Use exactly the existing search tokenizer/surface forms, including Korean particles.
    crate::sources::source_search_terms(text)
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .collect()
}
fn linking_identifiers(text: &str) -> BTreeSet<String> {
    let words = ordered_question_words(text);
    let cue = |word: &str| {
        matches!(
            word,
            "code" | "pin" | "passcode" | "password" | "코드" | "암호" | "비밀번호"
        )
    };
    words
        .iter()
        .enumerate()
        .filter_map(|(i, word)| {
            let labelled = i > 0 && cue(&words[i - 1])
                || i > 1
                    && matches!(words[i - 1].as_str(), "is" | "was" | "equals")
                    && cue(&words[i - 2]);
            if identifier(word) && labelled {
                Some(word.clone())
            } else {
                None
            }
        })
        .collect()
}

/// A bounded focus choice, not a semantic answer generator. Lexical matches displace unrelated
/// front cards; a shared identifier can retain the other medium even when ASR lost query words.
fn select_question_focus(
    cards: &mut [ExplainCard],
    kinds: &[crate::SourceKind],
    contents: &[Option<&SourceContent>],
    spec: &RunSpec,
) -> bool {
    let Some(query) = spec.input_text.as_deref().filter(|_| {
        matches!(
            spec.kind,
            super::WorkflowKind::TextGoal | super::WorkflowKind::PttGoal
        )
    }) else {
        return false;
    };
    let raw_terms = question_words(query);
    let personal = ["i", "my", "내", "내가", "제가"]
        .iter()
        .any(|t| raw_terms.contains(*t));
    let query_terms: BTreeSet<_> = raw_terms
        .into_iter()
        .filter(|t| {
            !matches!(
                t.as_str(),
                "a" | "an"
                    | "and"
                    | "are"
                    | "actually"
                    | "can"
                    | "did"
                    | "do"
                    | "does"
                    | "for"
                    | "how"
                    | "i"
                    | "in"
                    | "is"
                    | "it"
                    | "me"
                    | "my"
                    | "of"
                    | "on"
                    | "or"
                    | "say"
                    | "should"
                    | "tell"
                    | "that"
                    | "the"
                    | "this"
                    | "to"
                    | "was"
                    | "were"
                    | "what"
                    | "when"
                    | "where"
                    | "which"
                    | "who"
                    | "with"
                    | "would"
                    | "you"
            )
        })
        .collect();
    let requested: BTreeSet<_> = query_terms
        .iter()
        .filter(|t| identifier(t))
        .cloned()
        .collect();
    // Selection reads the current full tool result; excerpts/redactions remain display-only.
    let bodies: Vec<_> = cards
        .iter()
        .zip(contents)
        .map(|(card, content)| {
            content
                .filter(|_| card.evidence.is_some())
                .map_or("", |c| c.body.as_str())
        })
        .collect();
    let terms: Vec<_> = bodies.iter().map(|body| question_words(body)).collect();
    let ids: Vec<_> = bodies
        .iter()
        .map(|body| linking_identifiers(body))
        .collect();
    let query_groups: Vec<_> = query_terms
        .iter()
        .map(|term| search_equivalents(term))
        .collect();
    let scores: Vec<_> = terms
        .iter()
        .zip(&bodies)
        .map(|(words, body)| {
            if requested.is_empty() || !requested.is_disjoint(words) {
                let forms = search_equivalents(body);
                query_groups
                    .iter()
                    .filter(|group| !group.is_disjoint(&forms))
                    .count()
            } else {
                0
            }
        })
        .collect();
    let Some(maximum) = scores.iter().copied().max().filter(|s| *s > 0) else {
        // A model-selected nonlexical relation cannot be disproved by this surface rule.
        // An explicitly requested identifier, however, must occur in a read body.
        if requested.is_empty() {
            return false;
        }
        for card in cards {
            card.focus = false;
        }
        return true;
    };
    let different_originals = |a: usize, b: usize| {
        contents[a]
            .zip(contents[b])
            .is_some_and(|(a, b)| a.original_sha256 != b.original_sha256)
    };
    let linked = |a: usize, b: usize| {
        a != b
            && kinds[a] != kinds[b]
            && different_originals(a, b)
            && (!ids[a].is_disjoint(&terms[b]) || !ids[b].is_disjoint(&terms[a]))
    };
    let mut order: Vec<_> = (0..cards.len()).filter(|i| scores[*i] > 0).collect();
    order.sort_by_key(|i| {
        std::cmp::Reverse((
            scores[*i],
            (0..cards.len()).any(|j| linked(*i, j)),
            personal && cards[*i].source_purpose == crate::content::ContentPurpose::OwnRecord,
        ))
    });
    let first = order[0];
    let missing: BTreeSet<_> = requested.difference(&terms[first]).cloned().collect();
    let second = order
        .iter()
        .copied()
        .skip(1)
        .filter(|j| different_originals(first, *j) && !missing.is_disjoint(&terms[*j]))
        .max_by_key(|j| {
            (
                missing.intersection(&terms[*j]).count(),
                scores[*j],
                std::cmp::Reverse(*j),
            )
        })
        .or_else(|| {
            (0..cards.len())
                .filter(|j| {
                    linked(first, *j)
                        && (requested.is_empty() || !requested.is_disjoint(&terms[*j]))
                })
                .max_by_key(|j| (scores[*j], std::cmp::Reverse(*j)))
        })
        .or_else(|| {
            order
                .iter()
                .copied()
                .skip(1)
                .find(|j| different_originals(first, *j))
        });
    let differing = requested.is_empty()
        && !ids[first].is_empty()
        && (0..cards.len())
            .any(|j| scores[j] == maximum && !ids[j].is_empty() && ids[first].is_disjoint(&ids[j]));
    for (i, card) in cards.iter_mut().enumerate() {
        card.focus = i == first || second == Some(i);
        if differing && (scores[i] == maximum || card.focus) {
            card.hold_reason = Some("matching_records_differ".into());
            card.allowed_body = format!(
                "{}{}",
                match spec.locale {
                    Locale::En => "Matching records differ; check originals · ",
                    Locale::Ko => "내용이 다른 일치 자료가 있어 원본 확인 필요 · ",
                },
                card.allowed_body
            );
        }
    }
    true
}
pub fn template_lines(packet: &ExplainPacket) -> Vec<CheckedExplanation> {
    packet
        .cards
        .iter()
        .map(|c| checked_line(c, AnswerOrigin::DeterministicTemplate))
        .collect()
}
fn checked_line(card: &ExplainCard, origin: AnswerOrigin) -> CheckedExplanation {
    let evidence_ids = card
        .evidence
        .as_ref()
        .map(|e| vec![e.id.clone()])
        .unwrap_or_default();
    CheckedExplanation {
        card_id: card.id.clone(),
        canonical: format!(
            "{}|{}|{}",
            card.id,
            card.allowed_body,
            evidence_ids.join(",")
        ),
        body: card.allowed_body.clone(),
        evidence_ids,
        source: card.source.clone(),
        origin,
    }
}
pub fn validate_lines(
    packet: &ExplainPacket,
    lines: &[ExplainLine],
) -> CoreResult<Vec<CheckedExplanation>> {
    let focuses = packet.cards.iter().filter(|c| c.focus).collect::<Vec<_>>();
    if lines.len() != focuses.len()
        || lines.iter().zip(&focuses).any(|(line, card)| {
            line.card_id != card.id
                || line.body != card.allowed_body
                || line.evidence_ids
                    != card
                        .evidence
                        .as_ref()
                        .map(|e| vec![e.id.clone()])
                        .unwrap_or_default()
                || line.body.contains('|')
                || super::tasks::sentence_count(&line.body) > 2
        })
    {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(packet
        .cards
        .iter()
        .map(|card| {
            checked_line(
                card,
                if card.focus {
                    AnswerOrigin::CheckedCandidate
                } else {
                    AnswerOrigin::DeterministicTemplate
                },
            )
        })
        .collect())
}
