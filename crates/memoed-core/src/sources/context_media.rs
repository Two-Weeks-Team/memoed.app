use super::{OriginalResolution, OriginalTarget, SourceDescriptor, hash_valid, opaque_id};
use crate::{
    CoreResult, ErrorCode,
    collection::{AcquisitionTiming, CapturedAsset, ContextManifest, InputAction},
    content::{ContextEventSelection, EvidenceAnchor},
};

/// The Store supplies the exact manifest saved by a claimed StoreContext
/// effect. A matching member still requires the Store to open its own bytes.
pub(super) fn select(
    source: &SourceDescriptor,
    text: &str,
    anchor: &EvidenceAnchor,
) -> CoreResult<OriginalResolution> {
    let manifest: ContextManifest =
        serde_json::from_str(text).map_err(|_| ErrorCode::OriginalMismatch)?;
    if manifest.owner_id != source.owner_id || manifest.context_id != source.id {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    match anchor {
        EvidenceAnchor::Audio { start_ms, end_ms } => {
            unique(manifest.audio.iter().filter_map(|a| {
                if a.mime_type != "audio/wav"
                    || *end_ms - *start_ms > 10_000
                    || asset_interval(&manifest, a)? != (*start_ms, *end_ms)
                {
                    return None;
                }
                Some((
                    a,
                    OriginalTarget::ContextAudio {
                        asset_id: a.asset_id.clone(),
                        clock_domain: manifest.clock_domain.clone(),
                        start_ms: *start_ms,
                        end_ms: *end_ms,
                    },
                ))
            }))
        }
        EvidenceAnchor::Frame {
            at_ms,
            frame_sha256,
        } => unique(manifest.images.iter().filter_map(|image| {
            let a = &image.asset;
            let (start, end) = asset_interval(&manifest, a)?;
            let selection = image.selection.as_ref()?;
            if start != *at_ms
                || !a.sha256.eq_ignore_ascii_case(frame_sha256)
                || a.timing.lower_ms < image.requested_at_ms
                || !matches!(
                    a.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/webp"
                )
            {
                return None;
            }
            Some((
                a,
                OriginalTarget::ContextScreen {
                    asset_id: a.asset_id.clone(),
                    target_id: image.target_id.clone(),
                    clock_domain: manifest.clock_domain.clone(),
                    acquired_start_ms: start,
                    acquired_end_ms: end,
                    selection: selection.clone(),
                },
            ))
        })),
        EvidenceAnchor::ContextEvent { selection } => select_event(manifest, selection),
        _ => Ok(OriginalResolution::UnverifiedAnchor),
    }
}

fn select_event(
    manifest: ContextManifest,
    selection: &ContextEventSelection,
) -> CoreResult<OriginalResolution> {
    let key = format!("event:{}", selection.event_id);
    let Some(&admission) = manifest.admissions.get(&key) else {
        return Ok(OriginalResolution::UnverifiedAnchor);
    };
    let mut matches = manifest
        .events
        .iter()
        .filter(|event| event.event_id == selection.event_id);
    let Some(event) = matches.next() else {
        return Ok(OriginalResolution::UnverifiedAnchor);
    };
    if matches.next().is_some() {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let expected_range = (selection.start_ms, selection.end_ms);
    if admission > manifest.ended_at_revision
        || event.action == InputAction::Move
        || event.target_id != selection.target_id
        || event.coordinate_space != selection.coordinate_space
        || event.timing.raw_clock_domain != selection.raw_clock_domain
        || manifest.clock_domain != selection.clock_domain
        || relative_interval(&manifest, &event.timing, admission) != Some(expected_range)
    {
        return Ok(OriginalResolution::UnverifiedAnchor);
    }
    Ok(OriginalResolution::Local {
        target: OriginalTarget::ContextEvent {
            context_id: manifest.context_id,
            admission_revision: admission,
            start_ms: selection.start_ms,
            end_ms: selection.end_ms,
            event: event.clone(),
        },
    })
}

fn asset_interval(manifest: &ContextManifest, asset: &CapturedAsset) -> Option<(u32, u32)> {
    let admitted = *manifest
        .admissions
        .get(&format!("asset:{}", asset.asset_id))?;
    relative_interval(manifest, &asset.timing, admitted)
}

fn relative_interval(
    manifest: &ContextManifest,
    timing: &AcquisitionTiming,
    admitted: u64,
) -> Option<(u32, u32)> {
    if admitted == 0
        || !timing.verified
        || timing.mapped_clock_domain != manifest.clock_domain
        || timing.lower_ms > timing.upper_ms
        || timing.upper_ms > manifest.ended_at_ms
        || (timing.upper_ms == manifest.ended_at_ms && admitted > manifest.ended_at_revision)
    {
        return None;
    }
    Some((
        u32::try_from(timing.lower_ms.checked_sub(manifest.active_at_ms)?).ok()?,
        u32::try_from(timing.upper_ms.checked_sub(manifest.active_at_ms)?).ok()?,
    ))
}

fn unique<'a>(
    mut matches: impl Iterator<Item = (&'a CapturedAsset, OriginalTarget)>,
) -> CoreResult<OriginalResolution> {
    let Some((member, target)) = matches.next() else {
        return Ok(OriginalResolution::UnverifiedAnchor);
    };
    // Collection admission accepts either hex case. Resolution returns the lowercase digest that host
    // Stores record; Web, Windows and Swift still compare the verbatim digest when saving (#82 follow-up).
    let sha256 = member.sha256.to_ascii_lowercase();
    if matches.next().is_some() || !hash_valid(&sha256) || member.bytes == 0 {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    opaque_id(&member.asset_id)?;
    opaque_id(&member.handle)?;
    Ok(OriginalResolution::ContextMemberRequired {
        handle: member.handle.clone(),
        bytes: member.bytes,
        sha256,
        mime_type: member.mime_type.clone(),
        pending_target: target,
    })
}
