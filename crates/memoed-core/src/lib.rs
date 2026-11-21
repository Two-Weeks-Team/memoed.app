//! Deterministic decisions over host-owned, trusted snapshots. No I/O or persistence.
#![forbid(unsafe_code)]
pub mod audio;
pub mod collection;
pub mod content;
pub mod domain;
pub mod runtime;
pub mod sources;
pub mod time;

pub use audio::{AudioReport, audio_gate};
pub use domain::*;
use serde::{Deserialize, Serialize};

pub const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InputTooLarge,
    OutputTooLarge,
    InvalidUtf8,
    InvalidJson,
    UnsupportedSchema,
    InvalidWav,
    UnsupportedAudio,
    DurationExceeded,
    InvalidField,
    OriginalMismatch,
    StaleRevision,
    RevisionExhausted,
    Deleted,
    UnknownSource,
    DuplicateSource,
    PlaceMismatch,
    UnconfirmedVisit,
    InvalidState,
    InternalError,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreError {
    pub code: ErrorCode,
}
impl From<ErrorCode> for CoreError {
    fn from(code: ErrorCode) -> Self {
        Self { code }
    }
}
pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    SourceInferenceSnapshot {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "ownerId")]
        owner_id: String,
        sources: Vec<sources::SourceDescriptor>,
        #[serde(default)]
        judgments: Vec<Record>,
    },
    SourceSyncReceive {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        input: Box<sources::SyncInput>,
    },
    SourceTransferBegin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: sources::TransferRunSpec,
    },
    SourceTransferWithholdView {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::TransferState>,
    },
    SourceTransferPrepareEffect {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::TransferState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::TransferAuthority,
    },
    SourceTransferRestore {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::TransferState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::TransferAuthority,
    },
    SourceTransferAdvance {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::TransferState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::TransferAuthority,
        event: sources::TransferEvent,
    },

    SourceTransferPreview {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        intent: sources::TransferIntent,
        sources: Vec<sources::SourceDescriptor>,
    },
    SourceSearch {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: sources::SearchQueryPlan,
        sources: Vec<sources::SourceDescriptor>,
        #[serde(rename = "indexHits", default)]
        index_hits: Vec<sources::SourceIndexHit>,
    },
    SourceSearchMerge {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        limit: usize,
        batches: Vec<sources::SourceSearchResult>,
    },
    SourceSearchTerms {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        text: String,
    },
    SourceOriginalResolve {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(rename = "expectedGeneration")]
        expected_generation: u64,
        #[serde(rename = "currentGeneration")]
        current_generation: u64,
        source: Box<sources::SourceDescriptor>,
        card: Box<sources::SourceSearchCard>,
        #[serde(rename = "originalText")]
        original_text: Option<String>,
    },
    SourceBegin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: sources::SourceRunSpec,
    },
    SourceWithholdView {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::SourceState>,
    },
    SourcePrepareEffect {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::SourceState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::SourceAuthority,
    },
    SourceRestore {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::SourceState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::SourceAuthority,
    },
    SourceAdvance {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<sources::SourceState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: sources::SourceAuthority,
        event: sources::SourceEvent,
    },

    SourceValidate {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        source: Box<sources::SourceDescriptor>,
    },
    TimeRange {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        precision: time::TimePrecision,
        local: String,
        zone: Option<String>,
        #[serde(default)]
        resolution: time::TimeResolution,
    },
    CollectionBegin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: collection::CollectionSpec,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
    },
    CollectionPrepareEffect {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<collection::CollectionState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: collection::CaptureAuthority,
    },
    CollectionWithholdView {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<collection::CollectionState>,
    },
    CollectionRestore {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<collection::CollectionState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: collection::CaptureAuthority,
    },
    CollectionAdvance {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<collection::CollectionState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        #[serde(rename = "clockDomain")]
        clock_domain: String,
        authority: collection::CaptureAuthority,
        event: collection::CollectionEvent,
    },
    TextContent {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "sourceKind")]
        source_kind: SourceKind,
        #[serde(rename = "contentRevision")]
        content_revision: u64,
        purpose: content::ContentPurpose,
        text: String,
        #[serde(default)]
        range: Option<content::TextRange>,
    },
    ContentManifest {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        #[serde(rename = "sourceKind")]
        source_kind: SourceKind,
        content: content::SourceContent,
    },
    RuntimeBegin {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: runtime::RunSpec,
        configuration: runtime::RuntimeConfiguration,
    },
    RuntimeStart {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        spec: runtime::RunSpec,
    },
    RuntimeAdvance {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<runtime::RunState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        authority: runtime::Authority,
        event: runtime::RuntimeEvent,
    },
    RuntimePrepareEffect {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<runtime::RunState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        authority: runtime::Authority,
    },
    RuntimeRestore {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<runtime::RunState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        authority: runtime::Authority,
    },
    RuntimeWithholdView {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<runtime::RunState>,
    },
    RuntimeInputAdmission {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        state: Box<runtime::RunState>,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "nowMs")]
        now_ms: u64,
        authority: runtime::Authority,
        measurements: Vec<runtime::InputMeasurement>,
    },
    RuntimePolicy {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        policy: runtime::PolicyInput,
    },
    AudioGate {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        wav: Vec<u8>,
    },
    Create {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        original: Original,
    },
    Apply {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        record: Record,
        #[serde(rename = "originalId")]
        original_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        event: Event,
    },
    Project {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        record: Record,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
    },
    ValidateDependencies {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        records: Vec<Record>,
        sources: Vec<SourceRef>,
    },
    CheckAnswer {
        #[serde(rename = "schemaVersion")]
        schema_version: u32,
        records: Vec<Record>,
        claim: AnswerClaim,
    },
}
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Decision {
    SourceInferenceSnapshot(sources::InferenceSourceSnapshot),
    SourceSyncReceive(Box<sources::SyncDecision>),
    SourceTransfer(Box<sources::TransferResult>),
    SourceTransferView(sources::TransferView),
    SourceTransferPreview(sources::TransferPreview),
    SourceSearch(sources::SourceSearchResult),
    SourceSearchTerms(Vec<Vec<String>>),
    SourceOriginal(sources::OriginalResolution),
    Source(Box<sources::SourceResult>),
    SourceView(sources::SourceView),
    SourceProjection(sources::SourceProjection),
    TimeRange(time::TimeRange),
    Collection(Box<collection::CollectionResult>),
    CollectionView(collection::CollectionView),
    TextContent(content::TextContent),
    ContentManifest(content::ContentManifest),
    Runtime(Box<runtime::RuntimeResult>),
    RuntimeView(Box<runtime::RuntimeView>),
    RuntimePolicy(runtime::PolicyDecision),
    InputAdmission(runtime::InputAdmission),
    Audio(AudioReport),
    Record(Box<Record>),
    Projection(Projection),
    Answer(CheckedAnswer),
    Dependencies(DependencyCheck),
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    pub schema_version: u32,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Decision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CoreError>,
}
impl Response {
    pub fn from_result(result: CoreResult<Decision>) -> Self {
        match result {
            Ok(result) => Self {
                schema_version: 1,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => Self {
                schema_version: 1,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }
}
pub fn decide(request: Request) -> CoreResult<Decision> {
    decide_with_original(request, None)
}

fn decide_with_original(request: Request, original_bytes: Option<&[u8]>) -> CoreResult<Decision> {
    let schema = match &request {
        Request::SourceInferenceSnapshot { schema_version, .. }
        | Request::SourceSyncReceive { schema_version, .. }
        | Request::SourceTransferBegin { schema_version, .. }
        | Request::SourceTransferAdvance { schema_version, .. }
        | Request::SourceTransferPrepareEffect { schema_version, .. }
        | Request::SourceTransferRestore { schema_version, .. }
        | Request::SourceTransferWithholdView { schema_version, .. }
        | Request::SourceTransferPreview { schema_version, .. }
        | Request::SourceSearch { schema_version, .. }
        | Request::SourceSearchTerms { schema_version, .. }
        | Request::SourceSearchMerge { schema_version, .. }
        | Request::SourceOriginalResolve { schema_version, .. }
        | Request::SourceBegin { schema_version, .. }
        | Request::SourceAdvance { schema_version, .. }
        | Request::SourcePrepareEffect { schema_version, .. }
        | Request::SourceRestore { schema_version, .. }
        | Request::SourceWithholdView { schema_version, .. }
        | Request::SourceValidate { schema_version, .. }
        | Request::TimeRange { schema_version, .. }
        | Request::CollectionBegin { schema_version, .. }
        | Request::CollectionAdvance { schema_version, .. }
        | Request::CollectionRestore { schema_version, .. }
        | Request::CollectionPrepareEffect { schema_version, .. }
        | Request::CollectionWithholdView { schema_version, .. }
        | Request::TextContent { schema_version, .. }
        | Request::ContentManifest { schema_version, .. }
        | Request::RuntimeBegin { schema_version, .. }
        | Request::RuntimeStart { schema_version, .. }
        | Request::RuntimeAdvance { schema_version, .. }
        | Request::RuntimePrepareEffect { schema_version, .. }
        | Request::RuntimeRestore { schema_version, .. }
        | Request::RuntimeWithholdView { schema_version, .. }
        | Request::RuntimePolicy { schema_version, .. }
        | Request::RuntimeInputAdmission { schema_version, .. }
        | Request::AudioGate { schema_version, .. }
        | Request::Create { schema_version, .. }
        | Request::Apply { schema_version, .. }
        | Request::Project { schema_version, .. }
        | Request::ValidateDependencies { schema_version, .. }
        | Request::CheckAnswer { schema_version, .. } => *schema_version,
    };
    if schema != SCHEMA_VERSION {
        return Err(ErrorCode::UnsupportedSchema.into());
    }
    match request {
        Request::SourceInferenceSnapshot {
            owner_id,
            sources,
            judgments,
            ..
        } => sources::inference_snapshot(&owner_id, sources, judgments)
            .map(Decision::SourceInferenceSnapshot),
        Request::SourceSyncReceive { input, .. } => sources::receive_sync(*input)
            .map(|result| Decision::SourceSyncReceive(Box::new(result))),
        Request::SourceTransferBegin { spec, .. } => {
            sources::begin_transfer(spec).map(|r| Decision::SourceTransfer(Box::new(r)))
        }
        Request::SourceTransferWithholdView { state, .. } => {
            sources::withhold_transfer_view(&state).map(Decision::SourceTransferView)
        }
        Request::SourceTransferAdvance {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            event,
            ..
        } => sources::advance_transfer(
            *state,
            expected_revision,
            now_ms,
            &clock_domain,
            authority,
            event,
        )
        .map(|r| Decision::SourceTransfer(Box::new(r))),
        Request::SourceTransferPrepareEffect {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => sources::prepare_transfer_effect(
            *state,
            expected_revision,
            now_ms,
            &clock_domain,
            authority,
        )
        .map(|r| Decision::SourceTransfer(Box::new(r))),
        Request::SourceTransferRestore {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => sources::restore_transfer(*state, expected_revision, now_ms, &clock_domain, authority)
            .map(|r| Decision::SourceTransfer(Box::new(r))),

        Request::SourceTransferPreview {
            intent, sources, ..
        } => sources::transfer_preview(intent, sources).map(Decision::SourceTransferPreview),
        Request::SourceSearch {
            spec,
            sources,
            index_hits,
            ..
        } => sources::search_sources(spec, sources, index_hits).map(Decision::SourceSearch),
        Request::SourceSearchMerge { limit, batches, .. } => {
            sources::merge_search_batches(limit, batches).map(Decision::SourceSearch)
        }
        Request::SourceSearchTerms { text, .. } => {
            sources::source_search_terms(&text).map(Decision::SourceSearchTerms)
        }
        Request::SourceOriginalResolve {
            owner_id,
            expected_generation,
            current_generation,
            source,
            card,
            original_text,
            ..
        } => sources::resolve_original(
            &owner_id,
            expected_generation,
            current_generation,
            &source,
            &card,
            original_bytes
                .map(std::str::from_utf8)
                .transpose()
                .map_err(|_| ErrorCode::InvalidUtf8)?
                .or(original_text.as_deref()),
        )
        .map(Decision::SourceOriginal),
        Request::SourceBegin { spec, .. } => {
            sources::begin_source(spec).map(|r| Decision::Source(Box::new(r)))
        }
        Request::SourceWithholdView { state, .. } => {
            sources::withhold_source_view(&state).map(Decision::SourceView)
        }
        Request::SourceAdvance {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            event,
            ..
        } => sources::advance_source(
            *state,
            expected_revision,
            now_ms,
            &clock_domain,
            authority,
            event,
        )
        .map(|r| Decision::Source(Box::new(r))),
        Request::SourcePrepareEffect {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => sources::prepare_source_effect(
            *state,
            expected_revision,
            now_ms,
            &clock_domain,
            authority,
        )
        .map(|r| Decision::Source(Box::new(r))),
        Request::SourceRestore {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => sources::restore_source(*state, expected_revision, now_ms, &clock_domain, authority)
            .map(|r| Decision::Source(Box::new(r))),

        Request::CollectionPrepareEffect {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => collection::prepare_collection_effect(
            &state,
            expected_revision,
            now_ms,
            &clock_domain,
            &authority,
        )
        .map(|v| Decision::Collection(Box::new(v))),
        Request::CollectionWithholdView { state, .. } => {
            collection::withhold_collection_view(&state).map(Decision::CollectionView)
        }
        Request::TimeRange {
            precision,
            local,
            zone,
            resolution,
            ..
        } => time::resolve_time_range(precision, &local, zone.as_deref(), resolution)
            .map(Decision::TimeRange),
        Request::SourceValidate { source, .. } => {
            sources::source_projection(&source).map(Decision::SourceProjection)
        }
        Request::CollectionBegin {
            spec, clock_domain, ..
        } => collection::begin_collection(spec, &clock_domain)
            .map(|v| Decision::Collection(Box::new(v))),
        Request::CollectionRestore {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            ..
        } => collection::restore_collection(
            &state,
            expected_revision,
            now_ms,
            &clock_domain,
            &authority,
        )
        .map(|v| Decision::Collection(Box::new(v))),
        Request::CollectionAdvance {
            state,
            expected_revision,
            now_ms,
            clock_domain,
            authority,
            event,
            ..
        } => collection::advance_collection(
            &state,
            expected_revision,
            now_ms,
            &clock_domain,
            &authority,
            event,
        )
        .map(|v| Decision::Collection(Box::new(v))),
        Request::TextContent {
            source_kind,
            content_revision,
            purpose,
            text,
            range,
            ..
        } => content::text_content(
            &source_kind,
            content_revision,
            purpose,
            &text,
            range.as_ref(),
        )
        .map(Decision::TextContent),
        Request::ContentManifest {
            source_kind,
            content,
            ..
        } => content::content_manifest(&source_kind, &content).map(Decision::ContentManifest),
        Request::RuntimeBegin {
            spec,
            configuration,
            ..
        } => runtime::begin_run(spec, configuration).map(|r| Decision::Runtime(Box::new(r))),
        Request::RuntimeStart { spec, .. } => {
            runtime::start_run(spec).map(|r| Decision::Runtime(Box::new(r)))
        }
        Request::RuntimeAdvance {
            state,
            expected_revision,
            now_ms,
            authority,
            event,
            ..
        } => runtime::advance_run(&state, expected_revision, now_ms, &authority, event)
            .map(|r| Decision::Runtime(Box::new(r))),
        Request::RuntimePrepareEffect {
            state,
            expected_revision,
            now_ms,
            authority,
            ..
        } => runtime::prepare_effect(&state, expected_revision, now_ms, &authority)
            .map(|r| Decision::Runtime(Box::new(r))),
        Request::RuntimeRestore {
            state,
            expected_revision,
            now_ms,
            authority,
            ..
        } => runtime::restore_run(&state, expected_revision, now_ms, &authority)
            .map(|r| Decision::Runtime(Box::new(r))),
        Request::RuntimeWithholdView { state, .. } => {
            runtime::withhold_view(&state).map(|v| Decision::RuntimeView(Box::new(v)))
        }
        Request::RuntimeInputAdmission {
            state,
            expected_revision,
            now_ms,
            authority,
            measurements,
            ..
        } => runtime::admit_input(&state, expected_revision, now_ms, &authority, &measurements)
            .map(Decision::InputAdmission),
        Request::RuntimePolicy { policy, .. } => {
            Ok(Decision::RuntimePolicy(runtime::select_policy(&policy)))
        }
        Request::AudioGate { wav, .. } => {
            audio_gate(original_bytes.unwrap_or(&wav)).map(Decision::Audio)
        }
        Request::Create { original, .. } => {
            Record::new(original).map(|record| Decision::Record(Box::new(record)))
        }
        Request::Apply {
            record,
            original_id,
            expected_revision,
            event,
            ..
        } => apply(&record, &original_id, expected_revision, event)
            .map(|record| Decision::Record(Box::new(record))),
        Request::Project {
            record,
            expected_revision,
            ..
        } => project(&record, expected_revision).map(Decision::Projection),
        Request::ValidateDependencies {
            records, sources, ..
        } => validate_dependencies(&records, &sources).map(Decision::Dependencies),
        Request::CheckAnswer { records, claim, .. } => {
            check_answer(&records, &claim).map(Decision::Answer)
        }
    }
}
/// One UTF-8 JSON document, at most 4 MiB; always returns one bounded JSON response.
pub fn process_json(input: &[u8]) -> Vec<u8> {
    process_request(input, None)
}

/// Open a Source original or validate a WAV with the JSON metadata and original bytes in separate
/// bounded buffers. JSON escaping and the Source snapshot do not consume the
/// original's byte budget. Both transports use the same Core resolver.
pub fn process_original_bytes(input: &[u8], original: &[u8]) -> Vec<u8> {
    process_request(input, Some(original))
}

fn process_request(input: &[u8], original: Option<&[u8]>) -> Vec<u8> {
    let result = if input.len() > MAX_INPUT_BYTES {
        Err(ErrorCode::InputTooLarge.into())
    } else if std::str::from_utf8(input).is_err() {
        Err(ErrorCode::InvalidUtf8.into())
    } else {
        serde_json::from_slice(input)
            .map_err(|_| ErrorCode::InvalidJson.into())
            .and_then(|request| {
                let Some(bytes) = original else {
                    return decide(request);
                };
                if !matches!(
                    &request,
                    Request::SourceOriginalResolve {
                        original_text: None,
                        ..
                    }
                ) && !matches!(&request, Request::AudioGate { wav, .. } if wav.is_empty())
                {
                    return Err(ErrorCode::InvalidField.into());
                }
                if bytes.len() > MAX_INPUT_BYTES {
                    return Err(ErrorCode::InputTooLarge.into());
                }
                decide_with_original(request, Some(bytes))
            })
    };
    let response = Response::from_result(result);
    match serde_json::to_vec(&response) {
        Ok(bytes) if bytes.len() <= MAX_OUTPUT_BYTES => bytes,
        Ok(_) => br#"{"schemaVersion":1,"ok":false,"error":{"code":"output_too_large"}}"#.to_vec(),
        Err(_) => br#"{"schemaVersion":1,"ok":false,"error":{"code":"internal_error"}}"#.to_vec(),
    }
}
