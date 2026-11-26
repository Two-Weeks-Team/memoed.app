//! Verify a search selection against the latest protected Store snapshot and original.
use super::{
    OriginalAvailability, SearchMatchOrigin, SourceDescriptor, SourceOrigin, SourceSearchCard,
    SourceStatus, SourceVersion, opaque_id, revision, validate_source,
};
use crate::collection::{CaptureRegion, ObservedInput};
use crate::{
    CoreResult, ErrorCode, MAX_INPUT_BYTES, SourceKind,
    content::{EvidenceAnchor, PhotoPixelRect, sha256},
};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum OriginalResolution {
    Denied,
    Stale,
    OtherDevice,
    Missing,
    UnverifiedAnchor,
    VerificationRequired,
    PhotoOriginalRequired {
        pixel_range: Option<PhotoPixelRect>,
    },
    VideoOriginalRequired {
        at_ms: u32,
    },
    AudioOriginalRequired {
        start_ms: u32,
        end_ms: u32,
    },
    ContextMemberRequired {
        handle: String,
        bytes: u64,
        sha256: String,
        mime_type: String,
        pending_target: OriginalTarget,
    },
    Local {
        target: OriginalTarget,
    },
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum OriginalTarget {
    Text {
        start_byte: usize,
        end_byte: usize,
        start_utf16: usize,
        end_utf16: usize,
        quote: String,
    },
    ContextAudio {
        asset_id: String,
        clock_domain: String,
        start_ms: u32,
        end_ms: u32,
    },
    ContextScreen {
        asset_id: String,
        target_id: String,
        clock_domain: String,
        acquired_start_ms: u32,
        acquired_end_ms: u32,
        selection: CaptureRegion,
    },
    ContextEvent {
        context_id: String,
        admission_revision: u64,
        start_ms: u32,
        end_ms: u32,
        event: ObservedInput,
    },
}

/// Hosts hold the same Store read boundary for preflight, decryption and the
/// media verification. The required statuses instruct the Store to read or
/// verify an original. Neither the card nor the original is an authority snapshot.
pub fn resolve_original(
    owner_id: &str,
    expected_generation: u64,
    current_generation: u64,
    source: &SourceDescriptor,
    card: &SourceSearchCard,
    original_text: Option<&str>,
) -> CoreResult<OriginalResolution> {
    opaque_id(owner_id)?;
    revision(expected_generation)?;
    revision(current_generation)?;
    // The local Store has no fresh per-source entitlement for shared assets.
    if source.owner_id != owner_id
        || source.id != card.source_id
        || source.origin == SourceOrigin::Shared
        || !matches!(
            source.status,
            SourceStatus::Active | SourceStatus::OriginMissing
        )
    {
        return Ok(OriginalResolution::Denied);
    }
    validate_source(source)?;
    if expected_generation != current_generation
        || card.version != SourceVersion::from(source)
        || card.correction_revision != source.correction.as_ref().map(|c| c.revision)
    {
        return Ok(OriginalResolution::Stale);
    }
    let original = source.original.as_ref().ok_or(ErrorCode::InvalidState)?;
    let content = source.content.as_ref().ok_or(ErrorCode::OriginalMismatch)?;
    if original.sha256 != card.original_sha256
        || source.kind != card.source_kind
        || content.anchor != card.original_anchor
    {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    match original.availability {
        OriginalAvailability::OtherDevice => return Ok(OriginalResolution::OtherDevice),
        OriginalAvailability::Missing => return Ok(OriginalResolution::Missing),
        OriginalAvailability::Local => {}
    }
    if let (
        SourceKind::Audio,
        EvidenceAnchor::Audio {
            start_ms: 0,
            end_ms,
        },
    ) = (&source.kind, &content.anchor)
    {
        verify_media_card(source, card)?;
        // The host must verify immutable bytes and that this is the complete
        // recording duration. A model's arbitrary timestamp cannot open audio.
        return Ok(OriginalResolution::AudioOriginalRequired {
            start_ms: 0,
            end_ms: *end_ms,
        });
    }
    if source.kind == SourceKind::Photo {
        let pixel_range = match &content.anchor {
            EvidenceAnchor::PhotoRegion { rect } => Some(*rect),
            EvidenceAnchor::Frame {
                at_ms: 0,
                frame_sha256,
            } if *frame_sha256 == original.sha256 => None,
            _ => return Ok(OriginalResolution::UnverifiedAnchor),
        };
        verify_media_card(source, card)?;
        return Ok(OriginalResolution::PhotoOriginalRequired { pixel_range });
    }
    if let (SourceKind::Video, EvidenceAnchor::VideoPresentation { at_ms }) =
        (&source.kind, &content.anchor)
    {
        verify_media_card(source, card)?;
        return Ok(OriginalResolution::VideoOriginalRequired { at_ms: *at_ms });
    }
    if matches!(
        (&content.anchor, &source.kind, source.origin),
        (
            EvidenceAnchor::Audio { .. }
                | EvidenceAnchor::Frame { .. }
                | EvidenceAnchor::ContextEvent { .. },
            SourceKind::Capture,
            SourceOrigin::OwnCapture
        )
    ) {
        verify_media_card(source, card)?;
        // A frame can belong to an ordinary capture. Let the Store establish
        // ContextSet provenance before applying the manifest input bound.
        if original.bytes > MAX_INPUT_BYTES as u64
            && (original_text.is_some() || matches!(content.anchor, EvidenceAnchor::Audio { .. }))
        {
            return Err(ErrorCode::InputTooLarge.into());
        }
        return match original_text {
            Some(text) => {
                verify_bytes(original, text)?;
                super::context_media::select(source, text, &content.anchor)
            }
            None => Ok(OriginalResolution::VerificationRequired),
        };
    }
    let EvidenceAnchor::Text {
        start_byte,
        end_byte,
    } = content.anchor
    else {
        return Ok(OriginalResolution::UnverifiedAnchor);
    };
    if original.bytes > MAX_INPUT_BYTES as u64 {
        return Err(ErrorCode::InputTooLarge.into());
    }
    let start = start_byte as usize;
    let end = end_byte as usize;
    let selected = if source.correction.is_some() {
        if card.match_origin != SearchMatchOrigin::UserCorrection
            || card.original_text_range.is_some()
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        start..end
    } else {
        text_selection(card, &content.body, start)?
    };
    let Some(text) = original_text else {
        return Ok(OriginalResolution::VerificationRequired);
    };
    verify_bytes(original, text)?;
    if text.get(start..end) != Some(content.body.as_str()) {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let start_utf16 = text[..selected.start].encode_utf16().count();
    let quote = &text[selected.clone()];
    Ok(OriginalResolution::Local {
        target: OriginalTarget::Text {
            start_byte: selected.start,
            end_byte: selected.end,
            start_utf16,
            end_utf16: start_utf16 + quote.encode_utf16().count(),
            quote: quote.into(),
        },
    })
}

fn verify_media_card(source: &SourceDescriptor, card: &SourceSearchCard) -> CoreResult<()> {
    let match_origin = if source.correction.is_some() {
        SearchMatchOrigin::UserCorrection
    } else {
        SearchMatchOrigin::Extraction
    };
    if card.match_origin != match_origin || card.original_text_range.is_some() {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    Ok(())
}

fn verify_bytes(original: &super::OriginalDescriptor, text: &str) -> CoreResult<()> {
    if text.len() as u64 != original.bytes || sha256(text.as_bytes()) != original.sha256 {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    Ok(())
}

fn text_selection(
    card: &SourceSearchCard,
    body: &str,
    offset: usize,
) -> CoreResult<std::ops::Range<usize>> {
    let range = card.match_range;
    let start = range.start_byte as usize;
    let end = range.end_byte as usize;
    let invalid = ErrorCode::OriginalMismatch;
    if card.match_origin != SearchMatchOrigin::OriginalText
        || start >= end
        || !body.is_char_boundary(start)
        || !body.is_char_boundary(end)
    {
        return Err(invalid.into());
    }
    let absolute = (offset + start)..(offset + end);
    let range_matches = card.original_text_range.as_ref().is_some_and(|r| {
        r.start_byte as usize == absolute.start && r.end_byte as usize == absolute.end
    });
    if !range_matches
        || body[..start].encode_utf16().count() != range.start_utf16 as usize
        || body[..end].encode_utf16().count() != range.end_utf16 as usize
    {
        return Err(invalid.into());
    }
    Ok(absolute)
}
