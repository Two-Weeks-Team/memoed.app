//! Receiver decisions over an authenticated sync snapshot and a protected Store receipt.
use super::{
    PreparedOriginalMetadata, SourceVersionRef, TransferCollection, TransferExcerpt,
    TransferPayload, TransferPurpose, hash_valid, opaque_id, revision,
};
use crate::{CoreResult, ErrorCode, MAX_REVISION, content::sha256};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncScope {
    owner_id: String,
    workspace_id: String,
    scope_id: String,
    sender_device_id: String,
    recipient_device_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SourceAccess {
    Active,
    Hidden,
    AccessRevoked,
    Deleted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum OriginalPhase {
    Unselected,
    Pending,
    Uploaded,
    Active,
    Purging,
    Removed,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceAuthority {
    source: SourceVersionRef,
    status: SourceAccess,
    excerpt_allowed: bool,
    original: OriginalPhase,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncAuthority {
    scope: SyncScope,
    sequence: u64,
    observed_at_ms: u64,
    consent_epoch: u64,
    payload_sha256: String,
    sync: bool,
    commit: Option<PublicationCommit>,
    sources: Vec<SourceAuthority>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublicationCommit {
    receipt_id: String,
    sequence: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncPublication {
    receipt_id: String,
    sequence: u64,
    consent_epoch: u64,
    payload_json: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Watermark {
    scope: SyncScope,
    sequence: u64,
    snapshot_sha256: String,
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyReceipt {
    authority_watermark: Watermark,
    projection_sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncInput {
    scope: SyncScope,
    now_ms: u64,
    connected_at_ms: u64,
    authority: Option<SyncAuthority>,
    publication: Option<SyncPublication>,
    watermark: Option<Watermark>,
    applied: Option<ApplyReceipt>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum ReceiverState {
    Offline,
    RefreshingAuthority,
    AwaitingPublication,
    PublicationRejected,
    ApplyRequired,
    Unavailable,
    Current,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum Availability {
    OriginMissing,
    Pending,
    Local,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OriginalProjection {
    source_id: String,
    availability: Availability,
    #[serde(skip_serializing_if = "Option::is_none")]
    prepared: Option<PreparedOriginalMetadata>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    collections: Vec<TransferCollection>,
    excerpts: Vec<TransferExcerpt>,
    originals: Vec<OriginalProjection>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyPlan {
    authority_watermark: Watermark,
    receipt: ApplyReceipt,
    #[serde(flatten)]
    projection: Projection,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDecision {
    state: ReceiverState,
    verified_at_ms: Option<u64>,
    observed_watermark: Option<Watermark>,
    plan: Option<ApplyPlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rejection_code: Option<ErrorCode>,
}

fn withheld(state: ReceiverState) -> SyncDecision {
    SyncDecision {
        state,
        verified_at_ms: None,
        observed_watermark: None,
        plan: None,
        rejection_code: None,
    }
}

fn validate_scope(scope: &SyncScope) -> CoreResult<()> {
    for id in [
        &scope.owner_id,
        &scope.workspace_id,
        &scope.scope_id,
        &scope.sender_device_id,
        &scope.recipient_device_id,
    ] {
        opaque_id(id)?;
    }
    if scope.sender_device_id == scope.recipient_device_id {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(())
}

fn validate_version(source: &SourceVersionRef) -> CoreResult<()> {
    opaque_id(&source.source_id)?;
    revision(source.version.row_revision)?;
    revision(source.version.content_revision)?;
    revision(source.version.source_epoch)
}

fn commitment(
    authority: &SyncAuthority,
    controls: &BTreeMap<&str, &SourceAuthority>,
) -> CoreResult<Watermark> {
    let bytes = serde_json::to_vec(&(
        &authority.scope,
        authority.sequence,
        authority.consent_epoch,
        &authority.payload_sha256,
        authority.sync,
        &authority.commit,
        controls,
    ))
    .map_err(|_| ErrorCode::InternalError)?;
    Ok(Watermark {
        scope: authority.scope.clone(),
        sequence: authority.sequence,
        snapshot_sha256: sha256(&bytes),
    })
}

fn project(
    publication: &SyncPublication,
    commit: &PublicationCommit,
    authority: &SyncAuthority,
    controls: &BTreeMap<&str, &SourceAuthority>,
) -> CoreResult<Projection> {
    if publication.receipt_id != commit.receipt_id
        || publication.sequence != commit.sequence
        || publication.consent_epoch != authority.consent_epoch
        || publication.payload_json.len() > 256 * 1024
        || sha256(publication.payload_json.as_bytes()) != authority.payload_sha256
    {
        return Err(ErrorCode::StaleRevision.into());
    }
    let payload: TransferPayload =
        serde_json::from_str(&publication.payload_json).map_err(|_| ErrorCode::InvalidJson)?;
    if payload.schema_version != 1
        || payload.policy_version != "memoed-transfer@1"
        || payload.owner_id != authority.scope.owner_id
        || payload.purpose != TransferPurpose::Sync
        || !(1..=8).contains(&payload.sources.len())
        || payload.collections.len() > 8
        || payload.excerpts.len() > 8
        || payload.originals.len() > 8
        || (payload.collections.is_empty()
            && payload.excerpts.is_empty()
            && payload.originals.is_empty())
    {
        return Err(ErrorCode::InvalidField.into());
    }

    let mut manifest_sources = BTreeMap::new();
    for source in &payload.sources {
        validate_version(source)?;
        if manifest_sources
            .insert(source.source_id.as_str(), source)
            .is_some()
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    if manifest_sources.keys().ne(controls.keys()) {
        return Err(ErrorCode::StaleRevision.into());
    }
    let check_reference = |source: &SourceVersionRef| -> CoreResult<()> {
        if manifest_sources.get(source.source_id.as_str()).copied() != Some(source) {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        Ok(())
    };
    let current_control = |source: &SourceVersionRef| {
        controls
            .get(source.source_id.as_str())
            .copied()
            .filter(|known| known.status == SourceAccess::Active && &known.source == source)
    };

    let mut projection = Projection::default();
    let mut visible_sources = BTreeSet::new();
    let mut excerpt_sources = BTreeSet::new();
    let mut selected_originals = BTreeMap::new();
    for excerpt in payload.excerpts {
        check_reference(&excerpt.source)?;
        if !excerpt_sources.insert(excerpt.source.source_id.clone())
            || !hash_valid(&excerpt.original_sha256)
            || excerpt.body.is_empty()
            || excerpt.body.len() > 32_768 + 32 * "[redacted]".len()
            || excerpt.original_range.start_byte >= excerpt.original_range.end_byte
            || excerpt.original_range.end_byte > 32_768
            || excerpt.redactions.len() > 32
            || sha256(excerpt.body.as_bytes()) != excerpt.body_sha256
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        if current_control(&excerpt.source).is_some_and(|known| known.excerpt_allowed) {
            visible_sources.insert(excerpt.source.source_id.clone());
            projection.excerpts.push(excerpt);
        }
    }
    let mut collection_ids = BTreeSet::new();
    for collection in payload.collections {
        opaque_id(&collection.id)?;
        if !collection_ids.insert(collection.id.clone())
            || collection.body.trim().is_empty()
            || collection.body.len() > 32_768
            || collection
                .body
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || !(1..=8).contains(&collection.sources.len())
        {
            return Err(ErrorCode::InvalidField.into());
        }
        let mut seen = BTreeSet::new();
        for source in &collection.sources {
            check_reference(source)?;
            if !seen.insert(source.source_id.as_str()) {
                return Err(ErrorCode::DuplicateSource.into());
            }
        }
        if collection.sources.iter().all(|source| {
            current_control(source).is_some_and(|known| {
                known.excerpt_allowed || !excerpt_sources.contains(&source.source_id)
            })
        }) {
            visible_sources.extend(
                collection
                    .sources
                    .iter()
                    .map(|source| source.source_id.clone()),
            );
            projection.collections.push(collection);
        }
    }
    for original in payload.originals {
        check_reference(&original.source)?;
        let prepared = original.prepared.ok_or(ErrorCode::OriginalMismatch)?;
        if !hash_valid(&original.original_sha256)
            || !hash_valid(&prepared.sha256)
            || !matches!(
                prepared.mime.as_str(),
                "text/plain"
                    | "application/pdf"
                    | "application/json"
                    | "image/png"
                    | "image/jpeg"
                    | "audio/wav"
                    | "audio/mp4"
                    | "video/mp4"
            )
            || prepared.metadata_policy != "memoed-export@1"
            || !(1..=100 * 1024 * 1024).contains(&prepared.bytes)
            || selected_originals
                .insert(original.source.source_id.clone(), prepared)
                .is_some()
        {
            return Err(ErrorCode::OriginalMismatch.into());
        }
        if current_control(&original.source).is_some_and(|known| {
            matches!(
                known.original,
                OriginalPhase::Pending | OriginalPhase::Uploaded | OriginalPhase::Active
            )
        }) {
            visible_sources.insert(original.source.source_id);
        }
    }
    if selected_originals
        .values()
        .map(|original| original.bytes)
        .sum::<u64>()
        > 100 * 1024 * 1024
    {
        return Err(ErrorCode::OutputTooLarge.into());
    }
    for source_id in visible_sources {
        let phase = controls
            .get(source_id.as_str())
            .ok_or(ErrorCode::UnknownSource)?
            .original;
        let (availability, prepared) = match (selected_originals.remove(&source_id), phase) {
            (Some(prepared), OriginalPhase::Active) => (Availability::Local, Some(prepared)),
            (Some(_), OriginalPhase::Pending | OriginalPhase::Uploaded) => {
                (Availability::Pending, None)
            }
            (None, OriginalPhase::Pending | OriginalPhase::Uploaded | OriginalPhase::Active) => {
                return Err(ErrorCode::OriginalMismatch.into());
            }
            _ => (Availability::OriginMissing, None),
        };
        projection.originals.push(OriginalProjection {
            source_id,
            availability,
            prepared,
        });
    }
    Ok(projection)
}

/// The Shell obtains authority after connecting, and supplies only receipts read
/// from the same protected Store. A plan replaces the projection for one scope.
pub fn receive_sync(input: SyncInput) -> CoreResult<SyncDecision> {
    validate_scope(&input.scope)?;
    if input.connected_at_ms > input.now_ms || input.now_ms > MAX_REVISION {
        return Err(ErrorCode::InvalidField.into());
    }
    let Some(authority) = input.authority else {
        return Ok(withheld(ReceiverState::Offline));
    };
    if authority.scope != input.scope {
        return Err(ErrorCode::InvalidField.into());
    }
    if authority.observed_at_ms < input.connected_at_ms
        || authority.observed_at_ms > input.now_ms
        || input.now_ms - authority.observed_at_ms > 5_000
    {
        return Ok(withheld(ReceiverState::RefreshingAuthority));
    }
    revision(authority.sequence)?;
    revision(authority.consent_epoch)?;
    if !hash_valid(&authority.payload_sha256) || authority.sources.len() > 8 {
        return Err(ErrorCode::InvalidField.into());
    }
    if let Some(commit) = &authority.commit {
        opaque_id(&commit.receipt_id)?;
        revision(commit.sequence)?;
        if commit.sequence > authority.sequence {
            return Err(ErrorCode::StaleRevision.into());
        }
    }
    let mut controls = BTreeMap::new();
    for control in &authority.sources {
        validate_version(&control.source)?;
        if controls
            .insert(control.source.source_id.as_str(), control)
            .is_some()
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    let watermark = commitment(&authority, &controls)?;
    if let Some(previous) = &input.watermark {
        revision(previous.sequence)?;
        if previous.scope != input.scope || !hash_valid(&previous.snapshot_sha256) {
            return Err(ErrorCode::InvalidField.into());
        }
        if previous.sequence > watermark.sequence
            || (previous.sequence == watermark.sequence && previous != &watermark)
        {
            return Err(ErrorCode::StaleRevision.into());
        }
    }
    let scope_unavailable = !authority.sync
        || (!controls.is_empty()
            && controls
                .values()
                .all(|known| known.status != SourceAccess::Active));
    let projection = if scope_unavailable {
        Projection::default()
    } else if let (Some(commit), Some(publication)) = (&authority.commit, input.publication) {
        match project(&publication, commit, &authority, &controls) {
            Ok(projected) => projected,
            Err(error) => {
                return Ok(SyncDecision {
                    observed_watermark: Some(watermark),
                    rejection_code: Some(error.code),
                    ..withheld(ReceiverState::PublicationRejected)
                });
            }
        }
    } else {
        return Ok(SyncDecision {
            observed_watermark: Some(watermark),
            ..withheld(ReceiverState::AwaitingPublication)
        });
    };
    let projection_sha256 =
        sha256(&serde_json::to_vec(&projection).map_err(|_| ErrorCode::InternalError)?);
    let receipt = ApplyReceipt {
        authority_watermark: watermark.clone(),
        projection_sha256,
    };
    if input.watermark.as_ref() == Some(&watermark) && input.applied.as_ref() == Some(&receipt) {
        return Ok(SyncDecision {
            state: if projection.collections.is_empty()
                && projection.excerpts.is_empty()
                && projection.originals.is_empty()
            {
                ReceiverState::Unavailable
            } else {
                ReceiverState::Current
            },
            verified_at_ms: Some(authority.observed_at_ms),
            observed_watermark: Some(watermark),
            plan: None,
            rejection_code: None,
        });
    }
    Ok(SyncDecision {
        state: ReceiverState::ApplyRequired,
        verified_at_ms: None,
        observed_watermark: Some(watermark.clone()),
        plan: Some(ApplyPlan {
            authority_watermark: watermark,
            receipt,
            projection,
        }),
        rejection_code: None,
    })
}
