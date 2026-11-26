use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Ios,
    Android,
    Macos,
    Windows,
    Chrome,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Surface {
    FirebaseWeb,
    FirebaseAndroid,
    FirebaseApple,
    Unavailable,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferenceMode {
    PreferOnDevice,
    OnlyOnDevice,
    PreferInCloud,
    OnlyInCloud,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Task {
    Plan,
    Explain,
    PttAsr,
    CaptureAsr,
    Vision,
    Memo,
    Extract,
    Prepare,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Chat,
    Streaming,
    FunctionCalling,
    CodeExecution,
    GroundingSearch,
    GroundingMaps,
    UrlContext,
    Live,
    ServerTemplate,
    CountTokens,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCapabilities {
    pub platform: Platform,
    pub surface: Surface,
    pub sdk_version: String,
    pub local_api: bool,
    pub local_ready: bool,
    pub secure_context: bool,
    pub user_activation: bool,
    pub no_cloud_guard_verified: bool,
    pub cloud_api: bool,
    pub app_check_ready: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub companion_api: bool,
}
fn is_false(value: &bool) -> bool {
    !*value
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputEnvelope {
    /// A verified conservative upper bound; this is not a countTokens observation.
    pub input_token_upper_bound: u32,
    pub output_tokens: u32,
    pub image_count: u16,
    pub audio_ms: u32,
    pub video_ms: u32,
    pub document_count: u16,
    pub serialized_bytes: u64,
    #[serde(default)]
    pub image_mime_types: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DispatchBound {
    pub maximum: u16,
    pub cloud_maximum: u16,
    /// Host evidence for this exact SDK/config/transport, not a universal SDK promise.
    pub evidence_id: String,
    #[serde(default)]
    pub binding: Option<DispatchBinding>,
}
/// Evidence names an exact caller contract; it is supplied by the authenticated
/// host, never by model output. It is not provider-internal billing attestation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DispatchBinding {
    pub platform: Platform,
    pub surface: Surface,
    pub sdk_version: String,
    pub mode: InferenceMode,
    pub task: Task,
    pub features: Vec<Feature>,
    pub transport_id: String,
    pub model_profile_id: String,
    pub model_config_digest: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Modality {
    Text,
    Image,
    Audio,
    Video,
    Document,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelProfile {
    pub id: String,
    pub cloud_model: Option<String>,
    pub local_model: Option<String>,
    pub config_digest: String,
    pub evidence_id: String,
    pub input_token_limit: u32,
    pub output_token_limit: u32,
    pub modalities: Vec<Modality>,
    pub features: Vec<Feature>,
    #[serde(default)]
    pub thinking_level: Option<ThinkingLevel>,
    /// Locales verified for this exact profile on its host. Empty (absent in
    /// profiles registered before A1) means unverified: Core neither measures
    /// nor invokes, and never translates (`unsupported_language`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub languages: Vec<super::Locale>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ThinkingLevel {
    Minimal,
    Low,
    Medium,
    High,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyInput {
    pub host: HostCapabilities,
    pub mode: InferenceMode,
    pub cloud_allowed: bool,
    pub local_allowed: bool,
    pub task: Task,
    #[serde(default)]
    pub transport_id: String,
    #[serde(default)]
    pub model_profile: Option<ModelProfile>,
    pub features: Vec<Feature>,
    pub input: InputEnvelope,
    pub dispatch_bound: Option<DispatchBound>,
    pub remaining_goal_attempts: u16,
    pub remaining_stage_attempts: u16,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyStatus {
    Ready,
    Blocked,
    NeedsDeviceSetup,
    NeedsCompanion,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Route {
    NoInference,
    LocalOnly,
    CloudOnly,
    OfficialHybrid,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyReason {
    Eligible,
    InvalidConfiguration,
    TaskEnvelopeExceeded,
    SdkContractUnverified,
    LocalUnavailable,
    LocalInputUnsupported,
    NoCloudGuardUnverified,
    LocalPreparationRequired,
    CloudNotAllowed,
    CloudUnavailable,
    AppCheckRequired,
    DispatchBoundUnverified,
    AttemptBudgetExhausted,
    ExplicitCompanionRequired,
    ModelProfileUnverified,
    ModelProfileUnsupported,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDecision {
    pub status: PolicyStatus,
    pub reason: PolicyReason,
    pub route: Route,
    pub mode: Option<InferenceMode>,
    pub reserved_attempts: u16,
    pub reserved_cloud_attempts: u16,
    /// Routing eligibility never authorizes a side effect on its own.
    pub requires_dispatch_permit: bool,
}
impl PolicyDecision {
    fn blocked(reason: PolicyReason) -> Self {
        Self {
            status: PolicyStatus::Blocked,
            reason,
            route: Route::NoInference,
            mode: None,
            reserved_attempts: 0,
            reserved_cloud_attempts: 0,
            requires_dispatch_permit: true,
        }
    }
}
fn known_contract(h: &HostCapabilities) -> bool {
    matches!(
        (h.platform, h.surface, h.sdk_version.as_str()),
        (
            Platform::Chrome | Platform::Windows,
            Surface::FirebaseWeb,
            "13.3.0"
        ) | (
            Platform::Android,
            Surface::FirebaseAndroid,
            "18.2.0" | "18.2.0+ondevice16.0.0-beta08"
        ) | (
            Platform::Ios | Platform::Macos,
            Surface::FirebaseApple,
            "13.1.1" | "13.2.0"
        )
    )
}
pub(super) fn app_task_limits(task: Task) -> (u32, u32, u32, u16) {
    match task {
        Task::Plan => (4096, 512, 0, 0),
        Task::Explain => (2048, 256, 0, 0),
        Task::PttAsr => (4096, 1024, 30_000, 0),
        Task::CaptureAsr => (4096, 512, 10_000, 0),
        Task::Vision => (8192, 1024, 0, 3),
        Task::Memo | Task::Extract | Task::Prepare => (4096, 1024, 0, 0),
    }
}
fn task_envelope(p: &PolicyInput) -> bool {
    let i = &p.input;
    let (tokens, output, audio, images) = app_task_limits(p.task);
    i.input_token_upper_bound > 0
        && i.input_token_upper_bound <= tokens
        && i.output_tokens > 0
        && i.output_tokens <= output
        && i.audio_ms <= audio
        && i.image_count <= images
        && i.video_ms == 0
        && i.document_count == 0
        && i.serialized_bytes > 0
        && i.serialized_bytes <= 10 * 1024 * 1024
        && i.image_mime_types.len() <= 3
        && (!matches!(p.task, Task::PttAsr | Task::CaptureAsr) || i.audio_ms > 0)
        && (p.task != Task::Vision || i.image_count > 0)
}
fn local_input(p: &PolicyInput) -> bool {
    let i = &p.input;
    if i.audio_ms > 0
        || i.video_ms > 0
        || i.document_count > 0
        || p.features.iter().any(|f| !matches!(f, Feature::Streaming))
    {
        return false;
    }
    if i.image_count > 0
        && (i.image_mime_types.len() != usize::from(i.image_count)
            || i.image_mime_types
                .iter()
                .any(|s| s != "image/jpeg" && s != "image/png"))
    {
        return false;
    }
    match p.host.surface {
        // The pinned port has no verified Bitmap conversion/tokenizer binding.
        // Upstream image support alone does not register this host capability.
        Surface::FirebaseAndroid => i.input_token_upper_bound <= 4000 && i.image_count == 0,
        // The current official-SDK port measures text only. Raw image grammar
        // support upstream does not prove a complete multimodal token envelope.
        Surface::FirebaseWeb => i.input_token_upper_bound <= 9216 && i.image_count == 0,
        Surface::FirebaseApple => {
            apple_native_local(p) && i.input_token_upper_bound <= 4096 && i.image_count == 0
        }
        _ => false,
    }
}
// D-23 registers the native iOS 27 text port only. Its host reports actual
// availability and locale support; neither older Apple SDKs nor macOS inherit it.
fn apple_native_local(p: &PolicyInput) -> bool {
    p.host.platform == Platform::Ios
        && p.host.surface == Surface::FirebaseApple
        && p.host.sdk_version == "13.2.0"
        && p.transport_id == "ios-question-native-v1"
        && p.mode == InferenceMode::OnlyOnDevice
}
/// Historical owned Node stdio route for a Windows requester (D3). Node has no
/// local provider, so it carries only the Web SDK cloud branch.
pub const NODE_COMPANION_TRANSPORT: &str = "node-sdk-stdio-v1";
/// The product companion (D3): a top-level document of a supported branded
/// Chrome that executes bound `measure_input`/`invoke_sdk` effects for an
/// extension or Windows requester (`apps/companion`).
pub const CHROME_DOCUMENT_COMPANION_TRANSPORT: &str = "chrome-document-companion-v1";
fn node_companion(p: &PolicyInput) -> bool {
    p.host.companion_api
        && !p.host.local_api
        && p.host.surface == Surface::FirebaseWeb
        && p.host.sdk_version == "13.3.0"
        && p.transport_id == NODE_COMPANION_TRANSPORT
}
/// A browser realm: the companion document reports its own secure context,
/// and the Web local route keeps every gate it has in Chrome.
fn chrome_document_companion(p: &PolicyInput) -> bool {
    p.host.companion_api
        && p.host.secure_context
        && p.host.surface == Surface::FirebaseWeb
        && p.host.sdk_version == "13.3.0"
        && p.transport_id == CHROME_DOCUMENT_COMPANION_TRANSPORT
}
/// A requester that delegates SDK effects names a registered transport. Only
/// Windows may use the Node route; Chrome uses the document companion.
fn registered_companion(p: &PolicyInput) -> bool {
    chrome_document_companion(p) || (p.host.platform == Platform::Windows && node_companion(p))
}
/// The pinned Web SDK captures no local adapter if the realm has no API.
/// Its port must recheck that absence immediately before model construction.
pub(super) fn sdk_cloud_fallback(p: &PolicyInput) -> bool {
    p.mode == InferenceMode::PreferOnDevice
        && p.local_allowed
        && !p.host.local_api
        && p.host.surface == Surface::FirebaseWeb
        && p.host.sdk_version == "13.3.0"
        && p.features.is_empty()
        && local_input(p)
        && ((p.host.platform == Platform::Chrome && p.host.secure_context)
            || (p.host.platform == Platform::Windows && registered_companion(p)))
}
fn identity(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
fn model_supports(p: &PolicyInput, m: &ModelProfile, route: Route) -> bool {
    [&m.id, &m.config_digest, &m.evidence_id, &p.transport_id]
        .into_iter()
        .all(|s| identity(s))
        && (route == Route::LocalOnly || m.cloud_model.as_deref().is_some_and(identity))
        && (route == Route::CloudOnly || m.local_model.as_deref().is_some_and(identity))
        && m.input_token_limit >= p.input.input_token_upper_bound
        && m.output_token_limit >= p.input.output_tokens
        && m.modalities.len() <= 5
        && !m
            .modalities
            .iter()
            .enumerate()
            .any(|(i, v)| m.modalities[..i].contains(v))
        && m.languages.len() <= 2
        && !m
            .languages
            .iter()
            .enumerate()
            .any(|(i, v)| m.languages[..i].contains(v))
        && m.features.len() <= 10
        && !m
            .features
            .iter()
            .enumerate()
            .any(|(i, v)| m.features[..i].contains(v))
        && p.features.iter().all(|f| m.features.contains(f))
        && [
            (true, Modality::Text),
            (p.input.image_count > 0, Modality::Image),
            (p.input.audio_ms > 0, Modality::Audio),
            (p.input.video_ms > 0, Modality::Video),
            (p.input.document_count > 0, Modality::Document),
        ]
        .into_iter()
        .all(|(needed, modality)| !needed || m.modalities.contains(&modality))
}
/// Pure route eligibility. The runtime must still verify scope, model profile, live
/// authority, deadline and an atomic host reservation before issuing an SDK effect.
pub fn select_policy(p: &PolicyInput) -> PolicyDecision {
    use InferenceMode::*;
    use PolicyReason::*;
    if p.features.len() > 10
        || p.features
            .iter()
            .enumerate()
            .any(|(n, f)| p.features[..n].contains(f))
    {
        return PolicyDecision::blocked(InvalidConfiguration);
    }
    if !task_envelope(p) {
        return PolicyDecision::blocked(TaskEnvelopeExceeded);
    }
    // A registered companion transport id is never a direct document route:
    // it requires the companion report (`companionApi`), and the Node route
    // is Windows-only.
    let names_companion = [
        NODE_COMPANION_TRANSPORT,
        CHROME_DOCUMENT_COMPANION_TRANSPORT,
    ]
    .contains(&p.transport_id.as_str());
    if (p.host.platform == Platform::Windows || p.host.companion_api || names_companion)
        && !registered_companion(p)
    {
        let mut d = PolicyDecision::blocked(ExplicitCompanionRequired);
        if p.cloud_allowed && p.mode != OnlyOnDevice {
            d.status = PolicyStatus::NeedsCompanion;
        }
        return d;
    }
    if !known_contract(&p.host) {
        return PolicyDecision::blocked(SdkContractUnverified);
    }
    if p.host.platform == Platform::Windows && (!local_input(p) || !p.features.is_empty()) {
        return PolicyDecision::blocked(ModelProfileUnsupported);
    }
    let local_available = p.local_allowed
        && p.host.local_api
        && (p.host.surface != Surface::FirebaseAndroid
            || p.host.sdk_version == "18.2.0+ondevice16.0.0-beta08")
        && (matches!(
            p.host.surface,
            Surface::FirebaseWeb | Surface::FirebaseAndroid
        ) || apple_native_local(p));
    let input_supported = local_input(p);
    let local_route = || {
        if !local_available {
            return Err(LocalUnavailable);
        }
        if !input_supported {
            return Err(LocalInputUnsupported);
        }
        if !p.host.no_cloud_guard_verified {
            return Err(NoCloudGuardUnverified);
        }
        if p.host.surface == Surface::FirebaseWeb
            && (!p.host.secure_context || !p.host.user_activation)
        {
            return Err(LocalPreparationRequired);
        }
        if !p.host.local_ready {
            return Err(LocalPreparationRequired);
        }
        Ok((OnlyOnDevice, Route::LocalOnly))
    };
    let cloud_route = || {
        if !p.cloud_allowed {
            return Err(CloudNotAllowed);
        }
        if !p.host.cloud_api {
            return Err(CloudUnavailable);
        }
        if !p.host.app_check_ready {
            return Err(AppCheckRequired);
        }
        Ok((OnlyInCloud, Route::CloudOnly))
    };
    let selected = match p.mode {
        OnlyOnDevice => local_route(),
        OnlyInCloud => cloud_route(),
        PreferOnDevice | PreferInCloud if !p.cloud_allowed => local_route(),
        PreferOnDevice if sdk_cloud_fallback(p) => {
            cloud_route().map(|_| (PreferOnDevice, Route::OfficialHybrid))
        }
        PreferOnDevice | PreferInCloud
            if !local_available || !input_supported || !p.host.local_ready =>
        {
            cloud_route()
        }
        PreferOnDevice | PreferInCloud => cloud_route().map(|_| (p.mode, Route::OfficialHybrid)),
    };
    let (mode, route) = match selected {
        Ok(v) => v,
        Err(reason) => {
            let mut d = PolicyDecision::blocked(reason);
            if reason == LocalPreparationRequired {
                d.status = PolicyStatus::NeedsDeviceSetup;
            }
            return d;
        }
    };
    let Some(profile) = &p.model_profile else {
        return PolicyDecision::blocked(ModelProfileUnverified);
    };
    if !model_supports(p, profile, route) {
        return PolicyDecision::blocked(ModelProfileUnsupported);
    }
    let Some(bound) = &p.dispatch_bound else {
        return PolicyDecision::blocked(DispatchBoundUnverified);
    };
    let Some(binding) = &bound.binding else {
        return PolicyDecision::blocked(DispatchBoundUnverified);
    };
    // A verified hybrid bound also bounds its cloud subset. When local is not
    // eligible, invoke the explicit cloud-only SDK mode: do not invent local
    // token measurements or allow a readiness race to dispatch unmeasured local.
    // Ready hosts retain their original official PREFER orchestration.
    let cloud_subset = route == Route::CloudOnly
        && mode == OnlyInCloud
        && matches!(p.mode, PreferOnDevice | PreferInCloud)
        && binding.mode == p.mode;
    if binding.platform != p.host.platform
        || binding.surface != p.host.surface
        || binding.sdk_version != p.host.sdk_version
        || (binding.mode != mode && !cloud_subset)
        || binding.task != p.task
        || binding.features != p.features
        || binding.transport_id != p.transport_id
        || binding.model_profile_id != profile.id
        || binding.model_config_digest != profile.config_digest
    {
        return PolicyDecision::blocked(DispatchBoundUnverified);
    }
    // The pinned Web PREFER_IN_CLOUD path can dispatch cloud, then local on
    // an eligible error. A host attestation cannot undercut that source bound.
    // These are client dispatches, not provider-internal physical inference.
    let attested_mode = if cloud_subset { p.mode } else { mode };
    let minimum = if (p.host.surface == Surface::FirebaseWeb && attested_mode == PreferInCloud)
        || (p.host.surface == Surface::FirebaseAndroid && attested_mode == PreferOnDevice)
    {
        2
    } else {
        1
    };
    if bound.maximum < minimum
        || bound.cloud_maximum > bound.maximum
        || bound.maximum > 14
        || bound.evidence_id.is_empty()
        || bound.evidence_id.len() > 128
        || bound
            .evidence_id
            .bytes()
            .any(|b| !(b.is_ascii_alphanumeric() || b"._:-".contains(&b)))
    {
        return PolicyDecision::blocked(DispatchBoundUnverified);
    }
    let cloud = if route == Route::LocalOnly {
        0
    } else {
        bound.cloud_maximum
    };
    if route != Route::LocalOnly && cloud == 0 {
        return PolicyDecision::blocked(DispatchBoundUnverified);
    }
    let maximum = if cloud_subset { cloud } else { bound.maximum };
    if maximum > p.remaining_goal_attempts || maximum > p.remaining_stage_attempts {
        return PolicyDecision::blocked(AttemptBudgetExhausted);
    }
    PolicyDecision {
        status: PolicyStatus::Ready,
        reason: Eligible,
        route,
        mode: Some(mode),
        reserved_attempts: maximum,
        reserved_cloud_attempts: cloud,
        requires_dispatch_permit: true,
    }
}
