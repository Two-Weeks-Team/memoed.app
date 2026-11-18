use crate::{CoreResult, ErrorCode, content::sha256};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::{
    UnicodeNormalization,
    char::{decompose_compatible, is_combining_mark},
};

/// Half-open offsets in the unchanged body of the matched layer.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchMatchRange {
    pub start_byte: u32,
    pub end_byte: u32,
    pub start_utf16: u32,
    pub end_utf16: u32,
}

fn without_particle(word: &str) -> Option<&str> {
    // Longest suffix first. This covers only these surface forms.
    let suffixes = [
        "에서", "으로", "은", "는", "이", "가", "을", "를", "에", "도", "로",
    ];
    if word.chars().all(|ch| ('가'..='힣').contains(&ch)) {
        for suffix in suffixes {
            if let Some(stem) = word.strip_suffix(suffix)
                && stem.len() >= 6
            {
                return Some(stem);
            }
        }
    }
    None
}

/// Tokenize compatibility decompositions, retaining original UTF-8 and UTF-16
/// coordinates. Composing a whole word also recombines Hangul Jamo and orders
/// combining marks from adjacent original scalars before Unicode lowercase.
fn words(text: &str, mut emit: impl FnMut(&str, SearchMatchRange)) {
    let mut pending = String::new();
    let mut key = String::new();
    let mut range = SearchMatchRange::default();
    let mut utf16 = 0;
    let mut finish = |pending: &mut String, range| {
        if !pending.is_empty() {
            key.extend(pending.nfc().flat_map(char::to_lowercase));
            emit(&key, range);
            key.clear();
            pending.clear();
        }
    };
    for (byte, original) in text.char_indices() {
        let next_utf16 = utf16 + original.len_utf16() as u32;
        decompose_compatible(original, |ch| {
            if ch.is_alphanumeric() || (!pending.is_empty() && is_combining_mark(ch)) {
                if pending.is_empty() {
                    range.start_byte = byte as u32;
                    range.start_utf16 = utf16;
                }
                pending.push(ch);
                range.end_byte = (byte + original.len_utf8()) as u32;
                range.end_utf16 = next_utf16;
            } else {
                finish(&mut pending, range);
            }
        });
        utf16 = next_utf16;
    }
    finish(&mut pending, range);
}

fn forms(word: &str) -> impl Iterator<Item = &str> {
    std::iter::once(word).chain(without_particle(word))
}

fn distinct_words(text: &str) -> BTreeSet<String> {
    let mut terms = BTreeSet::new();
    words(text, |key, _| {
        terms.insert(key.to_owned());
    });
    terms
}

/// An OR group per distinct word. Prefixing fixed-width digests makes every
/// key a single ASCII FTS token, regardless of the host SQLite tokenizer.
pub(crate) fn source_search_terms(text: &str) -> CoreResult<Vec<Vec<String>>> {
    if text.len() > 32_768 {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(distinct_words(text)
        .iter()
        .map(|word| {
            forms(word)
                .map(|form| format!("m{}", sha256(form.as_bytes())))
                .collect()
        })
        .collect())
}

#[derive(Clone, Default)]
struct TermMatches {
    count: u32,
    last_word: usize,
}

pub(super) struct SearchTerms {
    term_indices: BTreeMap<String, Vec<usize>>,
    matches: Vec<TermMatches>,
}

impl SearchTerms {
    pub(super) fn new(query: &str) -> Self {
        let terms = distinct_words(query);
        let matches = vec![TermMatches::default(); terms.len()];
        let mut term_indices = BTreeMap::<_, Vec<_>>::new();
        for (index, term) in terms.iter().enumerate() {
            for form in forms(term) {
                term_indices.entry(form.to_owned()).or_default().push(index);
            }
        }
        Self {
            term_indices,
            matches,
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.matches.is_empty()
    }

    pub(super) fn matches(&mut self, body: &str) -> Option<(SearchMatchRange, u32)> {
        self.matches.fill(TermMatches::default());
        let mut first = None;
        let mut word_number = 0;
        words(body, |key, range| {
            word_number += 1;
            for index in forms(key)
                .filter_map(|form| self.term_indices.get(form))
                .flatten()
            {
                let matched = &mut self.matches[*index];
                // Both forms can match a single term. Count the surface word once.
                if matched.last_word != word_number {
                    first.get_or_insert(range);
                    matched.last_word = word_number;
                    matched.count = (matched.count + 1).min(128);
                }
            }
        });
        if self.matches.iter().any(|matched| matched.count == 0) {
            return None;
        }
        first.map(|range| {
            (
                range,
                self.matches.iter().map(|matched| matched.count).sum(),
            )
        })
    }
}
