//! Model wording never changes the current source/confirmation projection.
use super::{AnswerOrigin, RuntimeAnswer, RuntimeAnswerClaim};
use crate::{
    AnswerClaim, AnswerStatus, CoreResult, ErrorCode, Record, SourceRef, check_answer, project,
    validate_dependencies,
};
use std::collections::BTreeSet;
fn checked(
    records: &[Record],
    claim: AnswerClaim,
    rejected: bool,
    reason: Option<&str>,
) -> CoreResult<RuntimeAnswer> {
    let a = check_answer(records, &claim)?;
    Ok(RuntimeAnswer {
        status: a.status,
        visited: a.visited,
        place_id: Some(a.place_id),
        sources: a.sources,
        message: a.message,
        reason: reason.map(str::to_owned),
        origin: if rejected {
            AnswerOrigin::DeterministicTemplate
        } else {
            AnswerOrigin::CheckedCandidate
        },
        model_output_rejected: rejected,
        generation_reason: None,
    })
}
pub(super) fn validate_answer(
    records: &[Record],
    read: &[SourceRef],
    candidate: RuntimeAnswerClaim,
) -> CoreResult<RuntimeAnswer> {
    if !read.is_empty() {
        validate_dependencies(records, read)?;
    }
    let mut projections = Vec::new();
    for s in read {
        let r = records
            .iter()
            .find(|r| r.original.id == s.original_id)
            .ok_or(ErrorCode::UnknownSource)?;
        projections.push((s.clone(), project(r, s.revision)?));
    }
    let places = projections
        .iter()
        .filter_map(|(_, p)| p.place_id.clone())
        .collect::<BTreeSet<_>>();
    let requested = candidate.place_id.0;
    let target = requested
        .clone()
        .filter(|p| places.contains(p))
        .or_else(|| {
            // An omitted or unread requested place falls back to the same single
            // current place as the deterministic template, so model wording can
            // never downgrade a current user confirmation.
            if places.len() == 1 {
                places.iter().next().cloned()
            } else {
                None
            }
        });
    if let Some(place) = target {
        let known = projections
            .iter()
            .filter(|(_, p)| p.place_id.as_deref() == Some(place.as_str()))
            .map(|(s, _)| s.clone())
            .collect::<Vec<_>>();
        let confirmed = projections
            .iter()
            .filter(|(_, p)| p.confirmed_visit_place_id.as_deref() == Some(place.as_str()))
            .map(|(s, _)| s.clone())
            .collect::<Vec<_>>();
        let visited = !confirmed.is_empty();
        let compatible = candidate.sources.iter().all(|source| {
            projections.iter().any(|(s, p)| {
                s == source
                    && p.place_id.as_deref() == Some(place.as_str())
                    && (!visited || p.confirmed_visit_place_id.as_deref() == Some(place.as_str()))
            })
        });
        // Validate proposed citations independently; an invented/unread source
        // is rejected by the task validator before deterministic composition.
        if requested.as_deref() == Some(place.as_str())
            && candidate.visited == visited
            && !candidate.sources.is_empty()
            && compatible
        {
            return checked(
                records,
                AnswerClaim {
                    place_id: place,
                    visited,
                    sources: candidate.sources,
                },
                false,
                None,
            );
        }
        let reason = if requested.is_none() {
            "model_omitted_known_place"
        } else if requested.as_deref() != Some(place.as_str()) {
            "requested_place_not_in_read_sources"
        } else if candidate.visited != visited {
            "model_changed_confirmation_state"
        } else if !compatible {
            "model_cited_incompatible_evidence"
        } else {
            "model_omitted_selected_evidence"
        };
        return checked(
            records,
            AnswerClaim {
                place_id: place,
                visited,
                sources: if visited { confirmed } else { known },
            },
            true,
            Some(reason),
        );
    }
    if candidate.visited {
        return Err(ErrorCode::UnconfirmedVisit.into());
    }
    // A scope with multiple known places is ambiguous; never choose a place
    // merely because it is first. The UI can still open every actually read source.
    let reason = if read.is_empty() {
        "no_read_sources"
    } else if requested.is_some() && !places.contains(requested.as_ref().unwrap()) {
        "requested_place_not_in_read_sources"
    } else if places.len() > 1 {
        "ambiguous_place"
    } else {
        "no_resolved_place"
    };
    let rejected = requested.is_some() || (!read.is_empty() && candidate.sources.is_empty());
    Ok(RuntimeAnswer {
        status: AnswerStatus::InsufficientEvidence,
        visited: false,
        place_id: None,
        sources: read.to_vec(),
        message:
            "No supported place or confirmed visit could be resolved from the selected evidence."
                .into(),
        reason: Some(reason.into()),
        origin: if rejected {
            AnswerOrigin::DeterministicTemplate
        } else {
            AnswerOrigin::CheckedCandidate
        },
        model_output_rejected: rejected,
        generation_reason: None,
    })
}

/// A skipped optional model step is not a rejected model response. Current
/// source projections still govern every confirmation and citation.
pub(super) fn template_answer(
    records: &[Record],
    read: &[SourceRef],
    why: &str,
) -> CoreResult<RuntimeAnswer> {
    let mut answer = validate_answer(
        records,
        read,
        RuntimeAnswerClaim {
            place_id: super::NullablePlace(None),
            visited: false,
            sources: vec![],
        },
    )?;
    answer.origin = AnswerOrigin::DeterministicTemplate;
    answer.model_output_rejected = false;
    answer.generation_reason = Some(why.into());
    if answer
        .reason
        .as_deref()
        .is_some_and(|r| r.starts_with("model_"))
    {
        answer.reason = Some("current_evidence_template".into());
    }
    Ok(answer)
}
