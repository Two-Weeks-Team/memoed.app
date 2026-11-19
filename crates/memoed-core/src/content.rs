//! Source text is distinct from model interpretations and explicit corrections.
//! The host hashes original media bytes; Rust verifies original UTF-8 text itself
//! and binds derived text, method/version and the host's actual acquisition anchor.
use crate::{CoreResult, ErrorCode, MAX_REVISION, SourceKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn hash_valid(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContentMethod {
    OriginalText,
    OriginalTextExcerpt,
    Asr,
    Ocr,
    ObservedInput,
    UserCorrection,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ContentPurpose {
    #[default]
    OwnRecord,
    Reference,
    Plan,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum EvidenceAnchor {
    Text {
        start_byte: u32,
        end_byte: u32,
    },
    Audio {
        start_ms: u32,
        end_ms: u32,
    },
    Frame {
        at_ms: u32,
        frame_sha256: String,
    },
    /// A region of the original photo after applying its image orientation.
    PhotoRegion {
        rect: PhotoPixelRect,
    },
    /// A host-observed presentation timestamp on the original video's clock.
    VideoPresentation {
        at_ms: u32,
    },
    ContextEvent {
        selection: ContextEventSelection,
    },
    UserCorrection {
        correction_revision: u64,
        base_content_revision: u64,
        original_anchor: Box<EvidenceAnchor>,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PhotoPixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}
impl PhotoPixelRect {
    fn valid(self) -> bool {
        self.width > 0
            && self.height > 0
            && self.x.checked_add(self.width).is_some()
            && self.y.checked_add(self.height).is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextEventSelection {
    pub event_id: String,
    pub target_id: String,
    pub coordinate_space: String,
    pub raw_clock_domain: String,
    pub clock_domain: String,
    pub start_ms: u32,
    pub end_ms: u32,
}
impl ContextEventSelection {
    fn valid(&self) -> bool {
        self.start_ms <= self.end_ms
            && [
                &self.event_id,
                &self.target_id,
                &self.coordinate_space,
                &self.raw_clock_domain,
                &self.clock_domain,
            ]
            .into_iter()
            .all(|id| crate::sources::opaque_id(id).is_ok())
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceContent {
    pub purpose: ContentPurpose,
    pub schema_version: u32,
    pub content_revision: u64,
    pub original_sha256: String,
    pub body: String,
    pub method: ContentMethod,
    pub method_version: String,
    pub anchor: EvidenceAnchor,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentManifest {
    pub content_digest: String,
    pub payload_sha256: String,
    pub evidence_id: String,
}
/// Canonical sorted-key JSON is shared by every binding, including WASM.
/// For derived media, the original hash/anchor are trusted host assertions; a
/// successful manifest is not proof Rust accessed the camera/audio/image bytes.
pub fn content_manifest(kind: &SourceKind, content: &SourceContent) -> CoreResult<ContentManifest> {
    let invalid = || crate::CoreError::from(ErrorCode::InvalidField);
    if content.schema_version != 1
        || content.content_revision == 0
        || content.content_revision > MAX_REVISION
        || !hash_valid(&content.original_sha256)
        || content.body.trim().is_empty()
        || content.body.len() > 32_768
        || content
            .body
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
        || content.method_version.is_empty()
        || content.method_version.len() > 64
        || !content
            .method_version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return Err(invalid());
    }
    let payload_sha256 = sha256(content.body.as_bytes());
    let compatible = match (&content.method, &content.anchor, kind) {
        (
            ContentMethod::UserCorrection,
            EvidenceAnchor::UserCorrection {
                correction_revision,
                base_content_revision,
                original_anchor,
            },
            _,
        ) => {
            let original_compatible = match (original_anchor.as_ref(), kind) {
                (
                    EvidenceAnchor::Text {
                        start_byte,
                        end_byte,
                    },
                    SourceKind::Note | SourceKind::Web | SourceKind::Event,
                ) => start_byte < end_byte,
                (
                    EvidenceAnchor::Audio { start_ms, end_ms },
                    SourceKind::Audio | SourceKind::Video | SourceKind::Capture,
                ) => start_ms < end_ms && end_ms - start_ms <= 120000,
                (
                    EvidenceAnchor::Frame { frame_sha256, .. },
                    SourceKind::Photo | SourceKind::Video | SourceKind::Capture,
                ) => hash_valid(frame_sha256),
                (EvidenceAnchor::PhotoRegion { rect }, SourceKind::Photo) => rect.valid(),
                (EvidenceAnchor::VideoPresentation { .. }, SourceKind::Video) => true,
                (EvidenceAnchor::ContextEvent { selection }, SourceKind::Capture) => {
                    selection.valid()
                }
                _ => false,
            };
            *correction_revision > 0
                && *correction_revision <= MAX_REVISION
                && *base_content_revision == content.content_revision
                && original_compatible
                && content.method_version == "user-text-v1"
        }
        (
            ContentMethod::OriginalText,
            EvidenceAnchor::Text {
                start_byte,
                end_byte,
            },
            SourceKind::Note | SourceKind::Web | SourceKind::Event,
        ) => {
            *start_byte == 0
                && *end_byte as usize == content.body.len()
                && payload_sha256 == content.original_sha256
        }
        (
            ContentMethod::OriginalTextExcerpt,
            EvidenceAnchor::Text {
                start_byte,
                end_byte,
            },
            SourceKind::Note | SourceKind::Web | SourceKind::Event,
        ) => start_byte < end_byte && (*end_byte - *start_byte) as usize == content.body.len(),
        (
            ContentMethod::Asr,
            EvidenceAnchor::Audio { start_ms, end_ms },
            SourceKind::Audio | SourceKind::Video | SourceKind::Capture,
        ) => start_ms < end_ms && end_ms - start_ms <= 120_000,
        (
            ContentMethod::Ocr,
            EvidenceAnchor::Frame { frame_sha256, .. },
            SourceKind::Photo | SourceKind::Video | SourceKind::Capture,
        ) => hash_valid(frame_sha256),
        (ContentMethod::Ocr, EvidenceAnchor::PhotoRegion { rect }, SourceKind::Photo) => {
            rect.valid()
        }
        (ContentMethod::Ocr, EvidenceAnchor::VideoPresentation { .. }, SourceKind::Video) => true,
        (
            ContentMethod::ObservedInput,
            EvidenceAnchor::ContextEvent { selection },
            SourceKind::Capture,
        ) => selection.valid() && content.body == "입력 이벤트",
        _ => false,
    };
    if !compatible {
        return Err(invalid());
    }
    let canonical = serde_json::to_value(content).map_err(|_| invalid())?;
    let content_digest = sha256(&serde_json::to_vec(&canonical).map_err(|_| invalid())?);
    let identity = serde_json::json!({"schemaVersion":1,"kind":kind,"originalSha256":content.original_sha256,
        "method":content.method,"methodVersion":content.method_version,"anchor":content.anchor,"payloadSha256":payload_sha256});
    let evidence_id = sha256(&serde_json::to_vec(&identity).map_err(|_| invalid())?);
    Ok(ContentManifest {
        content_digest,
        payload_sha256,
        evidence_id,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextRange {
    pub start_byte: u32,
    pub end_byte: u32,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextContent {
    pub content: SourceContent,
    pub manifest: ContentManifest,
    pub original_bytes: usize,
    pub covered_bytes: usize,
    pub truncated: bool,
}
/// Select an exact bounded range in Rust, preserving the full UTF-8 original's
/// hash and byte offsets. Shells pass Store text rather than implementing
/// clipping/normalization policy themselves. The enclosing API caps all input.
pub fn text_content(
    kind: &SourceKind,
    revision: u64,
    purpose: ContentPurpose,
    text: &str,
    range: Option<&TextRange>,
) -> CoreResult<TextContent> {
    let invalid = || crate::CoreError::from(ErrorCode::InvalidField);
    if !matches!(kind, SourceKind::Note | SourceKind::Web | SourceKind::Event)
        || text.len() > crate::MAX_INPUT_BYTES
    {
        return Err(invalid());
    }
    let (start, requested_end) = range
        .map(|r| (r.start_byte as usize, r.end_byte as usize))
        .unwrap_or((0, text.len()));
    if start >= requested_end
        || requested_end > text.len()
        || !text.is_char_boundary(start)
        || !text.is_char_boundary(requested_end)
    {
        return Err(invalid());
    }
    let mut end = requested_end.min(start.saturating_add(32_768));
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let truncated = start != 0 || end != text.len();
    let content = SourceContent {
        purpose,
        schema_version: 1,
        content_revision: revision,
        original_sha256: sha256(text.as_bytes()),
        body: text[start..end].into(),
        method: if truncated {
            ContentMethod::OriginalTextExcerpt
        } else {
            ContentMethod::OriginalText
        },
        method_version: "utf8-v1".into(),
        anchor: EvidenceAnchor::Text {
            start_byte: start as u32,
            end_byte: end as u32,
        },
    };
    let manifest = content_manifest(kind, &content)?;
    Ok(TextContent {
        content,
        manifest,
        original_bytes: text.len(),
        covered_bytes: end - start,
        truncated,
    })
}
