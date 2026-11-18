use super::{OriginalResolution, OriginalTarget, SourceDescriptor, hash_valid, opaque_id};
use crate::{CoreResult, ErrorCode, collection::ContextManifest};

/// The Store supplies the exact manifest saved by a claimed StoreContext
/// effect. A matching member still requires the Store to open its own bytes.
pub(super) fn select(
    source: &SourceDescriptor,
    text: &str,
    start_ms: u32,
    end_ms: u32,
) -> CoreResult<OriginalResolution> {
    let manifest: ContextManifest =
        serde_json::from_str(text).map_err(|_| ErrorCode::OriginalMismatch)?;
    if manifest.owner_id != source.owner_id || manifest.context_id != source.id {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    let mut matches = manifest.audio.iter().filter(|a| {
        let t = &a.timing;
        let admission = manifest.admissions.get(&format!("asset:{}", a.asset_id));
        a.mime_type == "audio/wav"
            && t.verified
            && t.mapped_clock_domain == manifest.clock_domain
            && (t.upper_ms < manifest.ended_at_ms
                || (t.upper_ms == manifest.ended_at_ms
                    && admission.is_some_and(|r| *r <= manifest.ended_at_revision)))
            && admission.is_some_and(|r| *r > 0)
            && t.lower_ms.checked_sub(manifest.active_at_ms) == Some(u64::from(start_ms))
            && t.upper_ms.checked_sub(manifest.active_at_ms) == Some(u64::from(end_ms))
            && end_ms - start_ms <= 10_000
    });
    let Some(member) = matches.next() else {
        return Ok(OriginalResolution::UnverifiedAnchor);
    };
    if matches.next().is_some() || !hash_valid(&member.sha256) || member.bytes == 0 {
        return Err(ErrorCode::OriginalMismatch.into());
    }
    opaque_id(&member.asset_id)?;
    opaque_id(&member.handle)?;
    Ok(OriginalResolution::ContextMemberRequired {
        handle: member.handle.clone(),
        bytes: member.bytes,
        sha256: member.sha256.clone(),
        pending_target: OriginalTarget::ContextAudio {
            asset_id: member.asset_id.clone(),
            clock_domain: manifest.clock_domain,
            start_ms,
            end_ms,
        },
    })
}
