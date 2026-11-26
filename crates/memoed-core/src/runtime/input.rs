//! Tokenizer observations are bound to the exact pending SDK request. A declared
//! envelope/profile is a limit, not evidence that the actual prompt fits it.
use super::{Authority, Effect, InferenceMode, RunState};
use crate::{CoreResult, ErrorCode, MAX_REVISION};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(super) fn output_admission(
    request: &super::RequestIdentity,
    observation: &super::InferenceObservation,
    output: &serde_json::Value,
    now: u64,
) -> CoreResult<&'static str> {
    let Some(bound) = &observation.output_token_upper_bound else {
        return Ok("local_output_tokens_unverified");
    };
    let raw = match output {
        serde_json::Value::String(raw) => raw.as_bytes().to_vec(),
        value => serde_json::to_vec(value).map_err(|_| ErrorCode::InternalError)?,
    };
    let digest = Sha256::digest(&raw)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if bound.raw_sha256 != digest
        || bound.payload_sha256 != request.payload.sha256
        || bound.model_config_digest != request.model_profile.config_digest
        || bound.total_tokens == 0
        || bound.total_tokens > MAX_REVISION
        || bound.started_at_ms < observation.finished_at_ms
        || bound.started_at_ms > bound.finished_at_ms
        || bound.finished_at_ms > now
        || bound.finished_at_ms >= request.deadline_ms
        || now - bound.finished_at_ms > 30_000
        || bound.response_sha256.len() != 64
        || !bound.response_sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok("local_output_tokens_unverified");
    }
    let maximum = request
        .envelope
        .output_tokens
        .min(request.model_profile.output_token_limit)
        .min(super::policy::app_task_limits(request.task).1);
    Ok(if bound.total_tokens > u64::from(maximum) {
        "output_token_limit_exceeded"
    } else {
        "output_verified"
    })
}

pub(super) fn admission_matches(state: &RunState, request: &super::RequestIdentity) -> bool {
    let Some(measured) = &state.input_request else {
        return false;
    };
    if state.input_measurements.is_empty() {
        return false;
    }
    let mut bound = measured.as_ref().clone();
    bound.effect_id = request.effect_id.clone();
    bound.dispatched_at_ms = request.dispatched_at_ms;
    bound.reservation_id = request.reservation_id.clone();
    bound == *request
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenMeasurementMethod {
    FirebaseCloudCountTokens,
    ChromePromptMeasureContext,
    FirebaseAndroidOnDeviceCountTokens,
    MlKitAndroidTypedPlanCountTokensV1,
    AppleSystemTokenCount,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputMeasurement {
    pub method: TokenMeasurementMethod,
    pub payload_sha256: String,
    pub media_sha256: Option<String>,
    pub sdk_version: String,
    pub model_id: String,
    pub model_config_digest: String,
    pub total_tokens: u64,
    pub started_at_ms: u64,
    pub finished_at_ms: u64,
    pub complete_envelope: bool,
    pub response_sha256: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputAdmission {
    pub permitted: bool,
    pub reason: &'static str,
    pub maximum_input_tokens: u32,
    pub measured_input_tokens: u64,
}
/// Read-only, immediately before generation. The Shell supplies an authentic
/// tokenizer response and fresh authority. Neither this pure check nor a JSON
/// snapshot provides authentication, atomic server reservation or crash storage.
pub fn admit_input(
    state: &RunState,
    expected: u64,
    now: u64,
    authority: &Authority,
    measurements: &[InputMeasurement],
) -> CoreResult<InputAdmission> {
    super::workflow::validate_state(state)?;
    if expected != state.revision {
        return Err(ErrorCode::StaleRevision.into());
    }
    if now > MAX_REVISION || now < state.last_now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    let request = match &state.pending {
        Some(Effect::InvokeSdk { request, .. } | Effect::MeasureInput { request, .. }) => request,
        _ => return Err(ErrorCode::InvalidState.into()),
    };
    let maximum = request
        .envelope
        .input_token_upper_bound
        .min(request.model_profile.input_token_limit)
        .min(super::policy::app_task_limits(request.task).0);
    let decision = |reason| InputAdmission {
        permitted: reason == "input_verified",
        reason,
        maximum_input_tokens: maximum,
        measured_input_tokens: measurements
            .iter()
            .map(|m| m.total_tokens)
            .max()
            .unwrap_or(0),
    };
    if now >= state.deadline()
        || now >= request.deadline_ms
        || (matches!(state.pending, Some(Effect::InvokeSdk { .. }))
            && state
                .permit_expires_at_ms
                .is_none_or(|expires| now >= expires))
    {
        return Ok(decision("execution_expired"));
    }
    if !state.authority_matches(authority, now) {
        return Ok(decision("authority_changed"));
    }
    use TokenMeasurementMethod::{
        AppleSystemTokenCount, ChromePromptMeasureContext, FirebaseAndroidOnDeviceCountTokens,
        FirebaseCloudCountTokens, MlKitAndroidTypedPlanCountTokensV1,
    };
    let local_method = if super::request::is_typed_plan(request) {
        MlKitAndroidTypedPlanCountTokensV1
    } else if request.surface == super::Surface::FirebaseAndroid {
        FirebaseAndroidOnDeviceCountTokens
    } else if request.surface == super::Surface::FirebaseApple {
        AppleSystemTokenCount
    } else {
        ChromePromptMeasureContext
    };
    if request.local_api_unavailable
        && (request.mode != InferenceMode::PreferOnDevice
            || request.surface != super::Surface::FirebaseWeb
            || request.sdk_version != "13.3.0"
            || !state
                .spec
                .policies
                .iter()
                .any(|p| p.task == request.task && super::policy::sdk_cloud_fallback(p)))
    {
        return Ok(decision("measurement_route_unverified"));
    }
    let required: &[TokenMeasurementMethod] = match request.mode {
        InferenceMode::PreferOnDevice if request.local_api_unavailable => {
            &[FirebaseCloudCountTokens]
        }
        InferenceMode::OnlyInCloud => &[FirebaseCloudCountTokens],
        InferenceMode::OnlyOnDevice => std::slice::from_ref(&local_method),
        _ => &[FirebaseCloudCountTokens, local_method.clone()],
    };
    if measurements.len() != required.len()
        || required
            .iter()
            .any(|method| measurements.iter().filter(|m| &m.method == method).count() != 1)
    {
        return Ok(decision("measurement_route_unverified"));
    }
    for measurement in measurements {
        let model = match measurement.method {
            FirebaseCloudCountTokens => request.model_profile.cloud_model.as_deref(),
            FirebaseAndroidOnDeviceCountTokens | MlKitAndroidTypedPlanCountTokensV1 => {
                if request.surface != super::Surface::FirebaseAndroid
                    || request.sdk_version != "18.2.0+ondevice16.0.0-beta08"
                {
                    return Ok(decision("measurement_route_unverified"));
                }
                request.model_profile.local_model.as_deref()
            }
            ChromePromptMeasureContext => {
                if request.surface != super::Surface::FirebaseWeb || request.sdk_version != "13.3.0"
                {
                    return Ok(decision("measurement_route_unverified"));
                }
                request.model_profile.local_model.as_deref()
            }
            AppleSystemTokenCount => {
                if request.surface != super::Surface::FirebaseApple
                    || request.sdk_version != "13.2.0"
                    || request.transport_id != "ios-question-native-v1"
                    || request.mode != InferenceMode::OnlyOnDevice
                {
                    return Ok(decision("measurement_route_unverified"));
                }
                request.model_profile.local_model.as_deref()
            }
        };
        if measurement.payload_sha256 != request.payload.sha256
            || measurement.media_sha256 != super::request::media_digest(&request.media)?
            || measurement.sdk_version != request.sdk_version
            || Some(measurement.model_id.as_str()) != model
            || measurement.model_config_digest != request.model_profile.config_digest
            || !measurement.complete_envelope
            || measurement.response_sha256.len() != 64
            || !measurement
                .response_sha256
                .bytes()
                .all(|c| c.is_ascii_hexdigit())
            || measurement.total_tokens == 0
            || measurement.total_tokens > MAX_REVISION
            || measurement.started_at_ms
                < state
                    .input_request
                    .as_ref()
                    .map_or(request.dispatched_at_ms, |r| r.dispatched_at_ms)
            || measurement.started_at_ms > measurement.finished_at_ms
            || measurement.finished_at_ms > now
            || now - measurement.finished_at_ms > 30_000
        {
            return Ok(decision("measurement_identity_mismatch"));
        }
        if measurement.total_tokens > u64::from(maximum) {
            return Ok(decision("input_token_limit_exceeded"));
        }
    }
    Ok(decision("input_verified"))
}
