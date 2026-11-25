//! Preparing a collection is a Core-owned projection over actual Store reads.
//! Model planning may select reads, but cannot invent experience/completion,
//! erase a hold reason or choose dependency revisions.
use super::{ExplainPacket, SourceVersion};
use crate::{CoreResult, ErrorCode, SourceRef, content::ContentPurpose};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareKind {
    Experience,
    Reference,
    Plan,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareCoverage {
    ContentExcerpt,
    MetadataOnly,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareItem {
    pub kind: PrepareKind,
    /// Independent of `kind`: a reference stays a reference even when the
    /// user separately confirmed the visit.
    #[serde(default)]
    pub confirmed_visit: bool,
    pub source: SourceRef,
    pub evidence_ids: Vec<String>,
    pub depends_on: SourceVersion,
    pub coverage: PrepareCoverage,
    pub hold_reason: Option<String>,
    pub body: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareArtifact {
    pub schema_version: u32,
    pub packet_sha256: Option<String>,
    pub items: Vec<PrepareItem>,
    pub omitted_candidates: usize,
    pub hold_reason: Option<String>,
}
pub fn build_prepare(
    spec: &super::RunSpec,
    artifact: &super::RuntimeArtifact,
    packet: Option<&ExplainPacket>,
) -> CoreResult<PrepareArtifact> {
    let mut items = Vec::new();
    for source in artifact.sources.iter().take(8) {
        let record = artifact
            .read_results
            .iter()
            .rev()
            .flat_map(|r| &r.records)
            .find(|r| r.original.id == source.original_id && r.revision == source.revision)
            .ok_or(ErrorCode::UnknownSource)?;
        let projection = crate::project(record, source.revision)?;
        let card = packet.and_then(|p| p.cards.iter().find(|c| c.source == *source));
        let purpose = record
            .content
            .as_ref()
            .map(|c| c.purpose)
            .unwrap_or_default();
        let confirmed_visit = projection.confirmed_visit_place_id.is_some();
        let kind = if purpose == ContentPurpose::Plan {
            PrepareKind::Plan
        } else if purpose == ContentPurpose::Reference {
            PrepareKind::Reference
        } else if confirmed_visit {
            PrepareKind::Experience
        } else {
            PrepareKind::Reference
        };
        let evidence = card.and_then(|c| c.evidence.as_ref());
        let hold_reason = if evidence.is_none() {
            Some("source_text_unavailable_or_unsafe".into())
        } else if kind == PrepareKind::Plan {
            Some("plan_not_completed".into())
        } else if purpose == ContentPurpose::OwnRecord && kind != PrepareKind::Experience {
            Some("visit_unconfirmed".into())
        } else {
            None
        };
        let depends_on = spec
            .scope
            .source_versions
            .iter()
            .find(|v| {
                v.source_id == source.original_id
                    && v.judgment_revision.unwrap_or(v.row_revision) == source.revision
            })
            .ok_or(ErrorCode::StaleRevision)?
            .clone();
        items.push(PrepareItem {
            kind,
            confirmed_visit,
            source: source.clone(),
            evidence_ids: evidence
                .map(|e| vec![e.stable_id.clone()])
                .unwrap_or_default(),
            depends_on,
            coverage: if evidence.is_some() {
                PrepareCoverage::ContentExcerpt
            } else {
                PrepareCoverage::MetadataOnly
            },
            hold_reason,
            body: card.map(|c| c.allowed_body.clone()).unwrap_or_else(|| {
                super::explain::card_prefix(
                    spec.locale,
                    confirmed_visit,
                    record.content.as_ref().map(|c| c.purpose),
                )
                .into()
            }),
        });
    }
    Ok(PrepareArtifact {
        schema_version: 1,
        packet_sha256: packet.map(|p| p.packet_sha256.clone()),
        omitted_candidates: artifact.sources.len().saturating_sub(8),
        hold_reason: items.is_empty().then(|| "no_read_sources".into()),
        items,
    })
}

// M3-02 `briefing@1`: morning/evening briefings and timely proposals are
// Core-owned projections over the same prepared Store reads. Core never
// schedules, notifies, books or sends anything: it returns cards bound to
// current source and plan revisions, an exposure decision and, at most, one
// content-free notification plan for the host to deliver after OS consent.
pub const BRIEFING_SCHEMA_VERSION: u32 = 1;
/// Synthetic response window of one exposure. A product start value, not an
/// OS delivery or engagement measurement.
pub const BRIEFING_RESPONSE_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
pub const BRIEFING_MAX_CARDS: usize = 8;
/// Proposals per rolling seven days, independent of the selected zone.
pub const BRIEFING_PROPOSALS_PER_WEEK: usize = 2;
pub const BRIEFING_PROPOSAL_WINDOW_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const BRIEFING_IGNORED_TO_PAUSE: u8 = 2;
/// A morning/evening notification is not sent when the same kind notified a
/// different local day less than this long before (a zone move); the next
/// day's notification at the same time (about 24 h later) is not affected.
/// The same local day never notifies twice.
pub const BRIEFING_NOTIFICATION_GUARD_MS: i64 = 20 * 60 * 60 * 1000;
/// At most one proposal notification in this period.
pub const BRIEFING_PROPOSAL_NOTIFICATION_GUARD_MS: i64 = 24 * 60 * 60 * 1000;
/// A scheduled briefing prepared later than this after its selected time is
/// shown in the app without a notification.
pub const BRIEFING_NOTIFICATION_GRACE_MS: i64 = 30 * 60 * 1000;
/// A `fresh` scope check older than this is treated as not fresh.
pub const BRIEFING_SCOPE_MAX_AGE_MS: i64 = 5 * 60 * 1000;
/// Text-goal model attempts per slot (the existing text budget of 2). A new
/// digest in the same slot never resets it.
pub const BRIEFING_TEXT_ATTEMPTS: u8 = 2;
/// Lengths are Unicode scalar values, matching JSON Schema `maxLength`.
pub const BRIEFING_BODY_CHARS: usize = 2048;
pub const BRIEFING_LINE_CHARS: usize = 512;
const BRIEFING_LEDGER_KEEP_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const BRIEFING_MAX_SOURCES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingKind {
    Morning,
    Evening,
    Proposal,
}
impl BriefingKind {
    fn code(self) -> &'static str {
        match self {
            Self::Morning => "morning",
            Self::Evening => "evening",
            Self::Proposal => "proposal",
        }
    }
}
/// Why Core is asked to build. A proposal needs a new save, an app resume or a
/// confirmed plan date; a briefing is prepared on schedule or after resume.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingTrigger {
    Scheduled,
    AppResume,
    Reopen,
    NewSave,
    PlanDate,
}
/// G.1/G.2 state IDs frozen by M0-04. `due`, `checkingScope`, `preparing`
/// and `failed` are host-side transient/error states; Core returns the others.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BriefingStatus {
    Disabled,
    Configured,
    Due,
    CheckingScope,
    Preparing,
    Ready,
    Empty,
    Partial,
    Blocked,
    Failed,
    Viewed,
    Used,
    Dismissed,
    Expired,
    Invalidated,
    Candidate,
}
impl BriefingStatus {
    /// Whether cards may be shown and acted on.
    pub fn visible(self) -> bool {
        matches!(
            self,
            Self::Ready | Self::Partial | Self::Viewed | Self::Used
        )
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OsPermission {
    NotDetermined,
    Granted,
    Denied,
}
/// Why a result has no prepared cards although the type is enabled and due.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingReason {
    ScopeNotFresh,
    ScopeCheckStale,
}
/// Why a card is held back from being treated as complete/confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingHold {
    SourceTextUnavailableOrUnsafe,
    PlanNotCompleted,
    VisitUnconfirmed,
    PlanUnconfirmed,
    OriginalUnavailable,
}
impl BriefingHold {
    /// The hold reasons `build_prepare` writes; anything else is rejected.
    fn from_prepare(code: &str) -> CoreResult<Self> {
        match code {
            "source_text_unavailable_or_unsafe" => Ok(Self::SourceTextUnavailableOrUnsafe),
            "plan_not_completed" => Ok(Self::PlanNotCompleted),
            "visit_unconfirmed" => Ok(Self::VisitUnconfirmed),
            _ => Err(ErrorCode::InvalidField.into()),
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingSlot {
    pub enabled: bool,
    /// User-selected local time `HH:MM` in the request zone.
    pub local_time: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingNotificationConsent {
    /// The user asked for briefing/proposal notifications in settings.
    pub requested: bool,
    pub os_permission: OsPermission,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingSettings {
    pub morning: BriefingSlot,
    pub evening: BriefingSlot,
    pub proposals: bool,
    pub notifications: BriefingNotificationConsent,
}
/// The current revision of a plan's confirmed/date/completed state. Plan
/// state is not part of the Source row revision, so it is bound separately.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingPlanVersion {
    pub source_id: String,
    pub revision: u64,
}
/// Current Store scope: the authenticated source versions and plan state
/// revisions a result may depend on. `fresh=false` is an offline/unchecked
/// snapshot; a fresh check older than `BRIEFING_SCOPE_MAX_AGE_MS` is not fresh.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingScope {
    pub fresh: bool,
    pub checked_at_ms: i64,
    pub versions: Vec<SourceVersion>,
    #[serde(default)]
    pub plans: Vec<BriefingPlanVersion>,
}
impl BriefingScope {
    fn fresh_at(&self, now_ms: i64) -> bool {
        self.fresh
            && self.checked_at_ms <= now_ms
            && now_ms - self.checked_at_ms <= BRIEFING_SCOPE_MAX_AGE_MS
    }
    fn plan_revision(&self, id: &str) -> Option<u64> {
        self.plans
            .iter()
            .find(|p| p.source_id == id)
            .map(|p| p.revision)
    }
}
/// A plan source's user-confirmed state. An unconfirmed plan is a candidate,
/// never a schedule; a confirmed plan is never a completed experience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingPlan {
    pub confirmed: bool,
    /// Civil date `YYYY-MM-DD`; absent means undated.
    pub date: Option<String>,
    #[serde(default)]
    pub completed: bool,
    /// Revision of this plan state; must equal the scope's current one.
    pub revision: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingSource {
    /// A prepared item from `build_prepare` (actual Store read and anchor).
    pub item: PrepareItem,
    /// When the source was actually saved; absent means the date is unknown.
    pub saved_at_ms: Option<i64>,
    #[serde(default)]
    pub plan: Option<BriefingPlan>,
    pub original_available: bool,
    #[serde(default)]
    pub sensitive: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingRequest {
    pub schema_version: u32,
    pub kind: BriefingKind,
    pub trigger: BriefingTrigger,
    pub now_ms: i64,
    /// User-selected IANA zone; the local day comes from it.
    pub zone: String,
    pub settings: BriefingSettings,
    pub scope: BriefingScope,
    pub sources: Vec<BriefingSource>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingPerKind<T> {
    pub morning: T,
    pub evening: T,
    pub proposal: T,
}
impl<T> BriefingPerKind<T> {
    pub fn get(&self, kind: BriefingKind) -> &T {
        match kind {
            BriefingKind::Morning => &self.morning,
            BriefingKind::Evening => &self.evening,
            BriefingKind::Proposal => &self.proposal,
        }
    }
    fn get_mut(&mut self, kind: BriefingKind) -> &mut T {
        match kind {
            BriefingKind::Morning => &mut self.morning,
            BriefingKind::Evening => &mut self.evening,
            BriefingKind::Proposal => &mut self.proposal,
        }
    }
}
/// A response to one exposure. `withdrawn` (invalidated, paused or disabled
/// before its window ended) is neither a response nor an ignored window and
/// does not count toward the per-slot/weekly limits (M0-04: a genuinely new
/// exposure after a fresh source or explicit resume gets a new window). It
/// still counts for the per-kind notification guard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExposureResponse {
    None,
    Viewed,
    Used,
    Dismissed,
    Hidden,
    Withdrawn,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingExposure {
    pub id: String,
    pub kind: BriefingKind,
    /// Morning/evening: `kind:localDate`. Proposal: the card identity digest.
    pub key: String,
    pub shown_at_ms: i64,
    pub expires_at_ms: i64,
    pub response: ExposureResponse,
    pub settled: bool,
    pub notified: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingSlotBudget {
    pub slot: String,
    pub text_attempts: u8,
}
/// Host-persisted exposure policy state. Core reads and updates it purely.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingLedger {
    pub schema_version: u32,
    pub exposures: Vec<BriefingExposure>,
    /// Unanswered expired windows since the last explicit resume.
    pub ignored: BriefingPerKind<u8>,
    pub paused: BriefingPerKind<bool>,
    pub budgets: Vec<BriefingSlotBudget>,
}
impl Default for BriefingLedger {
    fn default() -> Self {
        Self {
            schema_version: BRIEFING_SCHEMA_VERSION,
            exposures: vec![],
            ignored: BriefingPerKind::default(),
            paused: BriefingPerKind::default(),
            budgets: vec![],
        }
    }
}
/// Why a card is shown ("왜 보이나요"), together with `date`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingRole {
    ConfirmedPlan,
    OpenPlan,
    PlanCandidate,
    TodayRecord,
    RecentSave,
    PriorRecord,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingCard {
    pub role: BriefingRole,
    pub kind: PrepareKind,
    pub source: SourceRef,
    pub depends_on: SourceVersion,
    /// The plan state revision this card used (plans only).
    pub plan_revision: Option<u64>,
    pub evidence_ids: Vec<String>,
    pub coverage: PrepareCoverage,
    pub original_available: bool,
    /// Plan date or local saved date in the request zone.
    pub date: Option<String>,
    pub hold_reason: Option<BriefingHold>,
    pub body: String,
    pub sensitive: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingCoverage {
    pub selected: usize,
    pub partial: usize,
    pub held: usize,
    /// Sources whose date is unknown: never placed into "today".
    pub undated: usize,
    pub out_of_range: usize,
    pub omitted: usize,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum BriefingNextAction {
    RecordFirst,
    RecordToday,
    ContinuePlan { source: SourceRef },
    ConfirmPlan { source: SourceRef },
    ReviewSource { source: SourceRef },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingSuppression {
    AlreadyShown,
    WeeklyLimit,
}
/// A content-free delivery plan. The host shows a generic localized title for
/// `kind`; card text never reaches the lock screen through Core.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingNotification {
    pub exposure_id: String,
    pub kind: BriefingKind,
    pub deliver_at_ms: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingArtifact {
    pub schema_version: u32,
    pub kind: BriefingKind,
    pub status: BriefingStatus,
    pub trigger: BriefingTrigger,
    /// Morning/evening: `kind:localDate`. Proposal: `proposal:<UTC ISO week>`
    /// (budget only). Neither depends on the zone name or the selected time.
    pub slot: String,
    pub local_date: String,
    pub zone: String,
    pub scheduled_at_ms: Option<i64>,
    /// The actual Core build time; never back-dated to the scheduled time.
    pub prepared_at_ms: Option<i64>,
    /// Scope check time; for an offline snapshot the last check.
    pub checked_at_ms: i64,
    /// Digest of kind, status and cards (not coverage counts or slot).
    pub digest: Option<String>,
    pub cards: Vec<BriefingCard>,
    pub coverage: BriefingCoverage,
    pub next_action: Option<BriefingNextAction>,
    pub reason: Option<BriefingReason>,
    pub exposure_id: Option<String>,
    pub expires_at_ms: Option<i64>,
    pub suppressed: Option<BriefingSuppression>,
    pub notification: Option<BriefingNotification>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefingAction {
    View,
    Use,
    Dismiss,
    /// Hide this card and pause its type until an explicit resume.
    Hide,
}
/// A model-written briefing line (`briefing-line@1`) citing shown cards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingLineCandidate {
    pub body: String,
    pub cites: Vec<SourceRef>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingLine {
    pub body: String,
    pub cites: Vec<SourceRef>,
    pub needs_review: bool,
}

fn bundled_zone(name: &str) -> CoreResult<jiff::tz::TimeZone> {
    if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return Err(ErrorCode::InvalidField.into());
    }
    jiff::tz::TimeZoneDatabase::bundled()
        .get(name)
        .map_err(|_| ErrorCode::InvalidField.into())
}
fn timestamp(ms: i64) -> CoreResult<jiff::Timestamp> {
    if ms < 0 {
        return Err(ErrorCode::InvalidField.into());
    }
    jiff::Timestamp::from_millisecond(ms).map_err(|_| ErrorCode::InvalidField.into())
}
fn local_date(ms: i64, zone: &jiff::tz::TimeZone) -> CoreResult<jiff::civil::Date> {
    Ok(timestamp(ms)?.to_zoned(zone.clone()).date())
}
fn civil_date(text: &str) -> CoreResult<jiff::civil::Date> {
    let date: jiff::civil::Date = text.parse().map_err(|_| ErrorCode::InvalidField)?;
    if text.len() != 10 || date.to_string() != text {
        return Err(ErrorCode::InvalidField.into());
    }
    Ok(date)
}
fn civil_time(text: &str) -> CoreResult<jiff::civil::Time> {
    let b = text.as_bytes();
    let digits = |i: usize| b.get(i).filter(|c| c.is_ascii_digit()).map(|c| c - b'0');
    let (Some(h1), Some(h2), Some(m1), Some(m2)) = (digits(0), digits(1), digits(3), digits(4))
    else {
        return Err(ErrorCode::InvalidField.into());
    };
    if b.len() != 5 || b[2] != b':' {
        return Err(ErrorCode::InvalidField.into());
    }
    jiff::civil::Time::new((h1 * 10 + h2) as i8, (m1 * 10 + m2) as i8, 0, 0)
        .map_err(|_| ErrorCode::InvalidField.into())
}
fn current_version<'a>(versions: &'a [SourceVersion], id: &str) -> Option<&'a SourceVersion> {
    versions.iter().find(|v| v.source_id == id)
}
fn validate_briefing_request(r: &BriefingRequest) -> CoreResult<()> {
    if r.schema_version != BRIEFING_SCHEMA_VERSION {
        return Err(ErrorCode::UnsupportedSchema.into());
    }
    if r.sources.len() > BRIEFING_MAX_SOURCES
        || r.scope.versions.len() > BRIEFING_MAX_SOURCES
        || r.scope.plans.len() > BRIEFING_MAX_SOURCES
    {
        return Err(ErrorCode::InputTooLarge.into());
    }
    if r.now_ms < 0 || r.scope.checked_at_ms < 0 || r.scope.checked_at_ms > r.now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
    timestamp(r.now_ms)?;
    bundled_zone(&r.zone)?;
    civil_time(&r.settings.morning.local_time)?;
    civil_time(&r.settings.evening.local_time)?;
    for (i, v) in r.scope.versions.iter().enumerate() {
        if r.scope.versions[..i]
            .iter()
            .any(|p| p.source_id == v.source_id)
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
    }
    for (i, p) in r.scope.plans.iter().enumerate() {
        if r.scope.plans[..i]
            .iter()
            .any(|q| q.source_id == p.source_id)
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
        if p.revision == 0 {
            return Err(ErrorCode::InvalidField.into());
        }
    }
    for (i, s) in r.sources.iter().enumerate() {
        let item = &s.item;
        if r.sources[..i]
            .iter()
            .any(|p| p.item.source.original_id == item.source.original_id)
        {
            return Err(ErrorCode::DuplicateSource.into());
        }
        // A card exists only for a source the authenticated Store holds now:
        // an invented or removed source is not a memory.
        let version = current_version(&r.scope.versions, &item.source.original_id)
            .ok_or(ErrorCode::UnknownSource)?;
        if *version != item.depends_on
            || version.judgment_revision.unwrap_or(version.row_revision) != item.source.revision
        {
            return Err(ErrorCode::StaleRevision.into());
        }
        if item.kind == PrepareKind::Experience && !item.confirmed_visit {
            return Err(ErrorCode::UnconfirmedVisit.into());
        }
        if let Some(hold) = &item.hold_reason {
            BriefingHold::from_prepare(hold)?;
        }
        // Only a plan source can carry a plan date; a reference or record is
        // never turned into a schedule.
        if let Some(plan) = &s.plan {
            if item.kind != PrepareKind::Plan {
                return Err(ErrorCode::InvalidField.into());
            }
            if let Some(date) = plan.date.as_deref() {
                civil_date(date)?;
            }
            if plan.revision == 0 {
                return Err(ErrorCode::InvalidField.into());
            }
            if r.scope.plan_revision(&item.source.original_id) != Some(plan.revision) {
                return Err(ErrorCode::StaleRevision.into());
            }
        }
        if s.saved_at_ms.is_some_and(|ms| ms < 0) || item.body.chars().count() > BRIEFING_BODY_CHARS
        {
            return Err(ErrorCode::InvalidField.into());
        }
    }
    Ok(())
}
/// Counts each expired unanswered window once; two of one type pause that type.
pub fn settle_briefing_ledger(ledger: &mut BriefingLedger, now_ms: i64) {
    let BriefingLedger {
        exposures,
        ignored,
        paused,
        ..
    } = ledger;
    for e in exposures.iter_mut() {
        if e.settled || now_ms < e.expires_at_ms {
            continue;
        }
        e.settled = true;
        if e.response == ExposureResponse::None {
            let count = ignored.get_mut(e.kind);
            *count = count.saturating_add(1);
            if *count >= BRIEFING_IGNORED_TO_PAUSE {
                *paused.get_mut(e.kind) = true;
            }
        }
    }
    exposures
        .retain(|e| !e.settled || now_ms.saturating_sub(e.shown_at_ms) < BRIEFING_LEDGER_KEEP_MS);
}
fn withdraw_open(ledger: &mut BriefingLedger, kind: BriefingKind, id: Option<&str>) {
    for e in &mut ledger.exposures {
        if e.kind == kind
            && !e.settled
            && e.response == ExposureResponse::None
            && id.is_none_or(|id| e.id == id)
        {
            e.response = ExposureResponse::Withdrawn;
        }
    }
}
/// Settings pause/resume of one type. Pausing withdraws its open windows;
/// an explicit resume clears that type's unanswered count.
pub fn set_briefing_paused(ledger: &mut BriefingLedger, kind: BriefingKind, paused: bool) {
    if paused {
        withdraw_open(ledger, kind, None);
    } else {
        *ledger.ignored.get_mut(kind) = 0;
    }
    *ledger.paused.get_mut(kind) = paused;
}
enum Placement {
    Card(BriefingRole),
    Undated,
    OutOfRange,
}
fn place(
    r: &BriefingRequest,
    s: &BriefingSource,
    saved: Option<jiff::civil::Date>,
    plan_date: Option<jiff::civil::Date>,
    today: jiff::civil::Date,
) -> Placement {
    use BriefingKind::*;
    use BriefingRole::*;
    if s.item.kind == PrepareKind::Plan {
        let (confirmed, completed) = s
            .plan
            .as_ref()
            .map_or((false, false), |p| (p.confirmed, p.completed));
        let Some(date) = plan_date else {
            return Placement::Undated;
        };
        let tomorrow = today.tomorrow().ok();
        return match r.kind {
            _ if completed => Placement::OutOfRange,
            Morning | Evening if !confirmed && date == today => Placement::Card(PlanCandidate),
            Morning if date == today => Placement::Card(ConfirmedPlan),
            Evening if confirmed && date <= today => Placement::Card(OpenPlan),
            Proposal
                if confirmed
                    && r.trigger == BriefingTrigger::PlanDate
                    && (date == today || Some(date) == tomorrow) =>
            {
                Placement::Card(ConfirmedPlan)
            }
            _ => Placement::OutOfRange,
        };
    }
    let Some(date) = saved else {
        return Placement::Undated;
    };
    let yesterday = today.yesterday().ok();
    match r.kind {
        Morning if date < today => Placement::Card(PriorRecord),
        Morning | Evening if date == today => Placement::Card(TodayRecord),
        Proposal
            if matches!(
                r.trigger,
                BriefingTrigger::NewSave | BriefingTrigger::AppResume
            ) && (date == today || Some(date) == yesterday)
                && s.original_available
                && s.item.coverage == PrepareCoverage::ContentExcerpt
                && !s.sensitive =>
        {
            Placement::Card(RecentSave)
        }
        _ => Placement::OutOfRange,
    }
}
fn briefing_shell(
    r: &BriefingRequest,
    slot: String,
    today: jiff::civil::Date,
    scheduled_at_ms: Option<i64>,
    status: BriefingStatus,
) -> BriefingArtifact {
    BriefingArtifact {
        schema_version: BRIEFING_SCHEMA_VERSION,
        kind: r.kind,
        status,
        trigger: r.trigger,
        slot,
        local_date: today.to_string(),
        zone: r.zone.clone(),
        scheduled_at_ms,
        prepared_at_ms: None,
        checked_at_ms: r.scope.checked_at_ms,
        digest: None,
        cards: vec![],
        coverage: BriefingCoverage::default(),
        next_action: None,
        reason: None,
        exposure_id: None,
        expires_at_ms: None,
        suppressed: None,
        notification: None,
    }
}
fn next_action(
    kind: BriefingKind,
    cards: &[BriefingCard],
    library_empty: bool,
) -> Option<BriefingNextAction> {
    let first = |role: BriefingRole| {
        cards
            .iter()
            .find(|c| c.role == role)
            .map(|c| c.source.clone())
    };
    if cards.is_empty() {
        return match kind {
            BriefingKind::Proposal => None,
            _ if library_empty => Some(BriefingNextAction::RecordFirst),
            _ => Some(BriefingNextAction::RecordToday),
        };
    }
    let plan = first(BriefingRole::ConfirmedPlan).or_else(|| first(BriefingRole::OpenPlan));
    if let Some(source) = plan {
        return Some(BriefingNextAction::ContinuePlan { source });
    }
    if let Some(source) = first(BriefingRole::PlanCandidate) {
        return Some(BriefingNextAction::ConfirmPlan { source });
    }
    Some(BriefingNextAction::ReviewSource {
        source: cards[0].source.clone(),
    })
}
/// Whether any card's source version or plan state changed in `scope`.
fn stale_cards(cards: &[BriefingCard], scope: &BriefingScope) -> bool {
    cards.iter().any(|c| {
        current_version(&scope.versions, &c.source.original_id) != Some(&c.depends_on)
            || c.plan_revision
                .is_some_and(|r| scope.plan_revision(&c.source.original_id) != Some(r))
    })
}
fn digest_of<T: Serialize>(value: &T) -> CoreResult<String> {
    Ok(crate::content::sha256(
        &serde_json::to_vec(value).map_err(|_| ErrorCode::InternalError)?,
    ))
}
/// Builds one briefing or proposal from current prepared reads. Repeating the
/// same slot and data returns `previous` unchanged, so a reopen or a second
/// trigger never regenerates, re-exposes or re-notifies.
pub fn build_briefing(
    r: &BriefingRequest,
    ledger: &mut BriefingLedger,
    previous: Option<&BriefingArtifact>,
) -> CoreResult<BriefingArtifact> {
    validate_briefing_request(r)?;
    if ledger.schema_version != BRIEFING_SCHEMA_VERSION {
        return Err(ErrorCode::UnsupportedSchema.into());
    }
    if r.kind == BriefingKind::Proposal && r.trigger == BriefingTrigger::Scheduled {
        // A proposal needs an allowed trigger with a source, not a clock.
        return Err(ErrorCode::InvalidField.into());
    }
    settle_briefing_ledger(ledger, r.now_ms);
    let zone = bundled_zone(&r.zone)?;
    let today = local_date(r.now_ms, &zone)?;
    let (enabled, slot, scheduled_at_ms) = match r.kind {
        BriefingKind::Morning | BriefingKind::Evening => {
            let setting = if r.kind == BriefingKind::Morning {
                &r.settings.morning
            } else {
                &r.settings.evening
            };
            let at = zone
                .to_ambiguous_zoned(today.to_datetime(civil_time(&setting.local_time)?))
                .compatible()
                .map_err(|_| ErrorCode::InvalidField)?
                .timestamp()
                .as_millisecond();
            // One result per kind and local day: editing the time or naming
            // the same zone differently keeps the slot.
            (
                setting.enabled,
                format!("{}:{today}", r.kind.code()),
                Some(at),
            )
        }
        BriefingKind::Proposal => {
            let week = local_date(r.now_ms, &jiff::tz::TimeZone::UTC)?.iso_week_date();
            let slot = format!("proposal:{:04}-W{:02}", week.year(), week.week());
            (r.settings.proposals, slot, None)
        }
    };
    if !enabled || *ledger.paused.get(r.kind) {
        withdraw_open(ledger, r.kind, None);
        return Ok(briefing_shell(
            r,
            slot,
            today,
            scheduled_at_ms,
            BriefingStatus::Disabled,
        ));
    }
    if scheduled_at_ms.is_some_and(|at| r.now_ms < at) {
        return Ok(briefing_shell(
            r,
            slot,
            today,
            scheduled_at_ms,
            BriefingStatus::Configured,
        ));
    }
    if !r.scope.fresh_at(r.now_ms) {
        // Time arriving is not a new consent: without a recent fresh check
        // nothing is prepared. The host keeps showing its last result.
        let mut out = briefing_shell(r, slot, today, scheduled_at_ms, BriefingStatus::Blocked);
        out.reason = Some(if r.scope.fresh {
            BriefingReason::ScopeCheckStale
        } else {
            BriefingReason::ScopeNotFresh
        });
        return Ok(out);
    }
    let mut out = briefing_shell(r, slot, today, scheduled_at_ms, BriefingStatus::Ready);
    out.prepared_at_ms = Some(r.now_ms);
    let mut cards = Vec::new();
    let mut saved_at = Vec::new();
    for s in &r.sources {
        let saved = s.saved_at_ms.map(|ms| local_date(ms, &zone)).transpose()?;
        let plan_date = s
            .plan
            .as_ref()
            .and_then(|p| p.date.as_deref())
            .map(civil_date)
            .transpose()?;
        let role = match place(r, s, saved, plan_date, today) {
            Placement::Card(role) => role,
            Placement::Undated => {
                out.coverage.undated += 1;
                continue;
            }
            Placement::OutOfRange => {
                out.coverage.out_of_range += 1;
                continue;
            }
        };
        let hold_reason = match role {
            BriefingRole::PlanCandidate => Some(BriefingHold::PlanUnconfirmed),
            _ => match &s.item.hold_reason {
                Some(code) => Some(BriefingHold::from_prepare(code)?),
                None => (!s.original_available).then_some(BriefingHold::OriginalUnavailable),
            },
        };
        saved_at.push(s.saved_at_ms.unwrap_or(i64::MIN));
        cards.push(BriefingCard {
            role,
            kind: s.item.kind,
            source: s.item.source.clone(),
            depends_on: s.item.depends_on.clone(),
            plan_revision: s.plan.as_ref().map(|p| p.revision),
            evidence_ids: s.item.evidence_ids.clone(),
            coverage: s.item.coverage,
            original_available: s.original_available,
            date: plan_date.or(saved).map(|d| d.to_string()),
            hold_reason,
            body: s.item.body.clone(),
            sensitive: s.sensitive,
        });
    }
    if r.kind == BriefingKind::Proposal {
        // One proposal per build: the nearest confirmed plan, else the newest save.
        let key = |i: usize| {
            let c = &cards[i];
            let plan_date = (c.kind == PrepareKind::Plan).then_some(&c.date);
            (
                c.role,
                plan_date,
                std::cmp::Reverse(saved_at[i]),
                &c.source.original_id,
            )
        };
        let best = (0..cards.len()).min_by(|&a, &b| key(a).cmp(&key(b)));
        cards = best.map(|i| vec![cards.swap_remove(i)]).unwrap_or_default();
    } else {
        cards.sort_by(|a, b| {
            (a.role, std::cmp::Reverse(&a.date), &a.source.original_id).cmp(&(
                b.role,
                std::cmp::Reverse(&b.date),
                &b.source.original_id,
            ))
        });
        out.coverage.omitted = cards.len().saturating_sub(BRIEFING_MAX_CARDS);
        cards.truncate(BRIEFING_MAX_CARDS);
    }
    out.coverage.selected = cards.len();
    out.coverage.partial = cards
        .iter()
        .filter(|c| c.coverage == PrepareCoverage::MetadataOnly || !c.original_available)
        .count();
    out.coverage.held = cards.iter().filter(|c| c.hold_reason.is_some()).count();
    out.status = if cards.is_empty() {
        BriefingStatus::Empty
    } else if out.coverage.partial > 0 {
        BriefingStatus::Partial
    } else {
        BriefingStatus::Ready
    };
    out.next_action = next_action(r.kind, &cards, r.sources.is_empty());
    out.cards = cards;
    // The result digest covers what is shown, not unrelated coverage counts.
    let digest = digest_of(&(r.kind, out.status, &out.cards))?;
    out.digest = Some(digest.clone());
    if let Some(prev) = previous.filter(|p| {
        p.kind == r.kind
            && p.slot == out.slot
            && p.digest.as_deref() == Some(digest.as_str())
            && !matches!(
                p.status,
                BriefingStatus::Invalidated | BriefingStatus::Expired | BriefingStatus::Candidate
            )
    }) {
        // Same slot and data: no regeneration, exposure or second delivery.
        let mut same = prev.clone();
        same.notification = None;
        return Ok(same);
    }
    if !out.status.visible() {
        return Ok(out);
    }
    let live = |e: &&BriefingExposure| e.response != ExposureResponse::Withdrawn;
    let key = if r.kind == BriefingKind::Proposal {
        // Identity of the proposed card, so an unrelated source cannot make
        // a dismissed proposal new again.
        let identity = out
            .cards
            .iter()
            .map(|c| {
                (
                    &c.source.original_id,
                    c.source.revision,
                    c.role,
                    &c.date,
                    c.plan_revision,
                )
            })
            .collect::<Vec<_>>();
        let key = digest_of(&("proposal", identity))?;
        let window_start = r.now_ms - BRIEFING_PROPOSAL_WINDOW_MS;
        let suppressed = if ledger.exposures.iter().filter(live).any(|e| e.key == key) {
            Some(BriefingSuppression::AlreadyShown)
        } else if ledger
            .exposures
            .iter()
            .filter(live)
            .filter(|e| e.kind == BriefingKind::Proposal && e.shown_at_ms > window_start)
            .count()
            >= BRIEFING_PROPOSALS_PER_WEEK
        {
            Some(BriefingSuppression::WeeklyLimit)
        } else {
            None
        };
        if suppressed.is_some() {
            out.status = BriefingStatus::Candidate;
            out.suppressed = suppressed;
            out.cards.clear();
            out.next_action = None;
            return Ok(out);
        }
        key
    } else {
        let key = out.slot.clone();
        if let Some(active) = ledger
            .exposures
            .iter()
            .filter(live)
            .rfind(|e| e.kind == r.kind && e.key == key)
        {
            // One exposure per kind and local day. A day the user dismissed
            // or hid stays dismissed when data changes.
            out.exposure_id = Some(active.id.clone());
            out.expires_at_ms = Some(active.expires_at_ms);
            if matches!(
                active.response,
                ExposureResponse::Dismissed | ExposureResponse::Hidden
            ) {
                out.status = BriefingStatus::Dismissed;
                out.cards.clear();
                out.next_action = None;
            }
            return Ok(out);
        }
        key
    };
    // Notifications. A briefing notifies only from its schedule within the
    // grace period; a resume or reopen means the app is already in use (as for
    // proposals, which notify only for a new save or a plan date). A local day
    // notifies once, and a zone move to another local day within the guard
    // does not notify again.
    let timely = match r.kind {
        BriefingKind::Proposal => {
            matches!(
                r.trigger,
                BriefingTrigger::NewSave | BriefingTrigger::PlanDate
            )
        }
        _ => {
            r.trigger == BriefingTrigger::Scheduled
                && scheduled_at_ms.is_some_and(|at| r.now_ms - at <= BRIEFING_NOTIFICATION_GRACE_MS)
        }
    };
    let guarded = ledger.exposures.iter().any(|e| {
        e.kind == r.kind
            && e.notified
            && match r.kind {
                BriefingKind::Proposal => {
                    r.now_ms - e.shown_at_ms < BRIEFING_PROPOSAL_NOTIFICATION_GUARD_MS
                }
                _ => {
                    e.key == key
                        || (r.now_ms - e.shown_at_ms).abs() < BRIEFING_NOTIFICATION_GUARD_MS
                }
            }
    });
    let consent = &r.settings.notifications;
    let notify =
        consent.requested && consent.os_permission == OsPermission::Granted && timely && !guarded;
    let count = ledger.exposures.iter().filter(|e| e.key == key).count() + 1;
    let id = if r.kind == BriefingKind::Proposal {
        format!("{}:{}:{count}", out.slot, &key[..16])
    } else {
        format!("{}:{count}", out.slot)
    };
    ledger.exposures.push(BriefingExposure {
        id: id.clone(),
        kind: r.kind,
        key,
        shown_at_ms: r.now_ms,
        expires_at_ms: r.now_ms + BRIEFING_RESPONSE_WINDOW_MS,
        response: ExposureResponse::None,
        settled: false,
        notified: notify,
    });
    out.exposure_id = Some(id.clone());
    out.expires_at_ms = Some(r.now_ms + BRIEFING_RESPONSE_WINDOW_MS);
    out.notification = notify.then_some(BriefingNotification {
        exposure_id: id,
        kind: r.kind,
        deliver_at_ms: r.now_ms,
    });
    Ok(out)
}
/// A correction, deletion, withdrawal or plan state change that changed any
/// card's dependency invalidates the whole result and withdraws its open
/// window. Results whose dependencies are unchanged are returned as they are.
pub fn invalidate_briefing(
    artifact: &BriefingArtifact,
    ledger: &mut BriefingLedger,
    scope: &BriefingScope,
) -> BriefingArtifact {
    let mut out = artifact.clone();
    if !(out.status.visible() || out.status == BriefingStatus::Candidate)
        || !stale_cards(&out.cards, scope)
    {
        return out;
    }
    out.status = BriefingStatus::Invalidated;
    out.cards.clear();
    out.next_action = None;
    out.notification = None;
    withdraw_open(ledger, out.kind, out.exposure_id.as_deref());
    out
}
/// Applies a user response after checking expiry and current revisions. The
/// user's latest close (dismiss/hide) always reaches the ledger, even after
/// a use, so a closed slot stays closed.
pub fn respond_briefing(
    artifact: &BriefingArtifact,
    ledger: &mut BriefingLedger,
    action: BriefingAction,
    scope: &BriefingScope,
    now_ms: i64,
) -> CoreResult<BriefingArtifact> {
    settle_briefing_ledger(ledger, now_ms);
    let mut out = artifact.clone();
    if out.status.visible() && out.expires_at_ms.is_some_and(|at| now_ms >= at) {
        // A past briefing or proposal is not acted on as current.
        out.status = BriefingStatus::Expired;
        out.cards.clear();
        out.next_action = None;
        out.notification = None;
        return Ok(out);
    }
    if !out.status.visible() {
        return Err(ErrorCode::InvalidState.into());
    }
    let closing = matches!(action, BriefingAction::Dismiss | BriefingAction::Hide);
    let fresh = scope.fresh_at(now_ms);
    let stale = fresh && stale_cards(&out.cards, scope);
    if !fresh && action == BriefingAction::Use {
        // Using a card needs a fresh revision check. Viewing a cached result
        // shows its last check time; closing it is always allowed.
        return Err(ErrorCode::StaleRevision.into());
    }
    if stale && !closing {
        return Ok(invalidate_briefing(&out, ledger, scope));
    }
    let exposure = ledger
        .exposures
        .iter_mut()
        .find(|e| Some(&e.id) == out.exposure_id.as_ref())
        .ok_or(ErrorCode::InvalidState)?;
    let response = match action {
        BriefingAction::View => {
            if matches!(out.status, BriefingStatus::Ready | BriefingStatus::Partial) {
                out.status = BriefingStatus::Viewed;
            }
            ExposureResponse::Viewed
        }
        BriefingAction::Use => {
            out.status = BriefingStatus::Used;
            ExposureResponse::Used
        }
        BriefingAction::Dismiss | BriefingAction::Hide => {
            out.status = BriefingStatus::Dismissed;
            out.cards.clear();
            out.next_action = None;
            out.notification = None;
            if action == BriefingAction::Hide {
                ExposureResponse::Hidden
            } else {
                ExposureResponse::Dismissed
            }
        }
    };
    let replaces = match exposure.response {
        _ if closing => true,
        ExposureResponse::None | ExposureResponse::Withdrawn => true,
        ExposureResponse::Viewed => response == ExposureResponse::Used,
        _ => false,
    };
    if replaces {
        exposure.response = response;
    }
    if action == BriefingAction::Hide {
        set_briefing_paused(ledger, out.kind, true);
    }
    if stale {
        // The close is recorded first; the stale result is still not current.
        return Ok(invalidate_briefing(artifact, ledger, scope));
    }
    Ok(out)
}
/// Reserves one text attempt of the slot's finite goal budget.
pub fn reserve_briefing_attempt(
    ledger: &mut BriefingLedger,
    artifact: &BriefingArtifact,
) -> CoreResult<u8> {
    if !artifact.status.visible() {
        return Err(ErrorCode::InvalidState.into());
    }
    let index = match ledger.budgets.iter().position(|b| b.slot == artifact.slot) {
        Some(i) => i,
        None => {
            ledger.budgets.push(BriefingSlotBudget {
                slot: artifact.slot.clone(),
                text_attempts: 0,
            });
            if ledger.budgets.len() > 16 {
                ledger.budgets.remove(0);
            }
            ledger.budgets.len() - 1
        }
    };
    let budget = &mut ledger.budgets[index];
    if budget.text_attempts >= BRIEFING_TEXT_ATTEMPTS {
        return Err(ErrorCode::InvalidState.into());
    }
    budget.text_attempts += 1;
    Ok(BRIEFING_TEXT_ATTEMPTS - budget.text_attempts)
}
/// Phrases that claim an external effect already happened (calendar,
/// reminder, booking, sending, sign-up, payment). A briefing never executes
/// one, so a line may not say it did; a suggestion that asks the user
/// ("일정에 추가할까요?", "Shall I set a reminder?") is allowed. Matched on the
/// normalized text (NFKC, lowercase, format characters removed, whitespace
/// collapsed). English past forms that differ from the base form:
const EN_EFFECT_PAST: &[&str] = &[
    "booked",
    "reserved",
    "scheduled it",
    "scheduled the",
    "scheduled a",
    "scheduled your",
    "added to your calendar",
    "added it to your calendar",
    "added to the calendar",
    "added it to the calendar",
    "added an event",
    "created an event",
    "created a calendar event",
    "sent",
    "emailed",
    "texted",
    "messaged",
    "forwarded",
    "registered",
    "signed up",
    "invited",
    "paid",
    "purchased",
    "shared it",
    "shared the",
    "confirmed your reservation",
    "confirmed the reservation",
    "confirmed your booking",
];
/// English effects whose past form equals the base form (`set`, `put`): a
/// claim only after a subject or perfect/adverb marker (`I set`, `we've
/// set`, `already put`), not in a question (`shall I set`) or an imperative
/// suggestion (`Set a reminder`).
const EN_EFFECT_SAME_FORM: &[&str] = &[
    "set a reminder",
    "set up a reminder",
    "set an alarm",
    "set the alarm",
    "put it on your calendar",
    "put it on the calendar",
];
const EN_CLAIM_SUBJECTS: &[&str] = &[
    "i", "we", "i've", "we've", "have", "has", "had", "already", "just",
];
/// A modal before the subject makes it a question (`shall i set ...?`).
const EN_QUESTION_MODALS: &[&str] = &[
    "shall", "should", "can", "could", "will", "would", "may", "might", "do",
];
fn en_same_form_claim(before: &str) -> bool {
    let clause = before
        .rsplit(|c: char| ".,!?;:。，、！？".contains(c))
        .next()
        .unwrap_or("");
    let mut words = clause.split_whitespace().rev();
    words.next().is_some_and(|w| EN_CLAIM_SUBJECTS.contains(&w))
        && !words
            .next()
            .is_some_and(|w| EN_QUESTION_MODALS.contains(&w))
}
/// Korean `하다` stems and the completed endings that make them a claim.
const KO_EFFECT_STEMS: &[&str] = &[
    "예약",
    "등록",
    "일정에 추가",
    "일정을 추가",
    "일정 추가",
    "캘린더에 추가",
    "신청",
    "결제",
    "구매",
    "주문",
    "발송",
    "전송",
    "초대",
    "알림을 설정",
    "알림이 설정",
    "알림 설정",
    "알람을 설정",
];
const KO_DONE_ENDINGS: &[&str] = &[
    "했",
    "해 두었",
    "해두었",
    "해 뒀",
    "해뒀",
    "해 놓았",
    "해놓았",
    "해 놨",
    "해놨",
    "되었",
    "됐",
];
/// Korean completed forms outside the `하다` pattern. `예약 완료`/`예약이
/// 완료` stay matched on the noun alone (a bare "예약 완료." claims it), at
/// the cost of refusing a conditional such as "예약이 완료되면".
const KO_EFFECT_DONE: &[&str] = &[
    "예약 완료",
    "예약이 완료",
    "일정을 잡았",
    "잡아 두었",
    "잡아두었",
    "잡아 뒀",
    "잡아뒀",
    "잡아 놨",
    "잡아놨",
    "캘린더에 넣었",
    "캘린더에 넣어 두었",
    "캘린더에 넣어두었",
    "캘린더에 넣어 뒀",
    "캘린더에 넣어뒀",
    "일정에 넣었",
    "일정에 넣어 뒀",
    "일정에 넣어뒀",
    "보냈",
    "보내드렸",
    "보내 드렸",
    "알람을 맞췄",
    "알람을 맞춰 뒀",
    "알람을 맞춰뒀",
];
fn claims_effect(text: &str) -> bool {
    let ko = KO_EFFECT_STEMS.iter().flat_map(|stem| {
        KO_DONE_ENDINGS
            .iter()
            .map(move |end| format!("{stem}{end}"))
    });
    has_phrase_when(text, EN_EFFECT_PAST, |_| true)
        || has_phrase_when(text, KO_EFFECT_DONE, |_| true)
        || has_phrase_when(text, ko, |_| true)
        || has_phrase_when(text, EN_EFFECT_SAME_FORM, en_same_form_claim)
}
/// Completion/visit phrases that need every cited card to be a confirmed
/// experience.
const COMPLETION_PHRASES: &[&str] = &[
    "visited",
    "went to",
    "been to",
    "completed",
    "finished",
    "attended",
    "checked in",
    "stayed at",
    "다녀왔",
    "다녀온",
    "다녀갔",
    "방문했",
    "방문한",
    "완료했",
    "완료됐",
    "완료되었",
    "마쳤",
    "끝냈",
    "갔었",
    "갔어",
    "갔다",
    "참석했",
    "들렀",
];
/// A negation counts only as the word directly before a phrase (`not
/// finished`, `haven't booked`, `안 보냈`, `못 갔어`) or as `<negation> yet`
/// (`not yet booked`); sentence punctuation ends the window.
const NEGATIONS: &[&str] = &[
    "not", "never", "haven't", "hasn't", "hadn't", "didn't", "don't", "doesn't", "won't", "isn't",
    "wasn't", "aren't", "weren't", "can't", "cannot", "couldn't", "안", "못",
];
fn negated(before: &str) -> bool {
    let clause = before
        .rsplit(|c: char| ".,!?;:。，、！？".contains(c))
        .next()
        .unwrap_or("");
    let mut words = clause.split_whitespace().rev();
    match words.next() {
        Some("yet") => words.next().is_some_and(|w| NEGATIONS.contains(&w)),
        Some(w) => NEGATIONS.contains(&w),
        None => false,
    }
}
/// NFKC without invisible format characters: the text the grounding checks
/// see. The returned line keeps the original body.
/// `…`/`‥` become a space first: NFKC would turn them into `...`, which
/// ends a sentence, while the original ellipsis does not.
fn weak_normalized(body: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    body.chars()
        .map(|c| if matches!(c, '…' | '‥') { ' ' } else { c })
        .nfkc()
        .filter(|c| !super::explain::is_format(*c))
        .collect()
}
fn normalized(body: &str) -> String {
    let text = weak_normalized(body)
        .chars()
        .map(|c| if c == '’' || c == '‘' { '\'' } else { c })
        .flat_map(char::to_lowercase)
        .collect::<String>();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
/// Whether `text` has a phrase at word boundaries (ASCII phrases) that is not
/// negated and that `claim(before)` accepts.
fn has_phrase_when<S: AsRef<str>>(
    text: &str,
    phrases: impl IntoIterator<Item = S>,
    claim: impl Fn(&str) -> bool,
) -> bool {
    phrases.into_iter().any(|p| {
        let p = p.as_ref();
        text.match_indices(p).any(|(at, _)| {
            let before = &text[..at];
            let bounded = !p.is_ascii()
                || (!before
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
                    && !text[at + p.len()..]
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphanumeric()));
            bounded && !negated(before) && claim(before)
        })
    })
}
/// Date words a line may use, derived only from the cited cards' dates
/// relative to the result's local day; never from card body text.
fn date_terms(date: jiff::civil::Date, today: jiff::civil::Date) -> Vec<&'static str> {
    use jiff::ToSpan;
    let mut terms = vec![];
    let shifted = |days: i32| today.checked_add(days.days()).ok();
    for (days, words) in [
        (0, &["today", "tonight", "오늘"][..]),
        (1, &["tomorrow", "내일"]),
        (-1, &["yesterday", "어제"]),
        (2, &["모레"]),
        (-2, &["그제", "그저께"]),
    ] {
        if shifted(days) == Some(date) {
            terms.extend_from_slice(words);
        }
    }
    const EN_DAYS: [&str; 7] = [
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    ];
    const KO_DAYS: [&str; 7] = [
        "월요일",
        "화요일",
        "수요일",
        "목요일",
        "금요일",
        "토요일",
        "일요일",
    ];
    const EN_MONTHS: [&str; 12] = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ];
    let weekday = date.weekday().to_monday_zero_offset() as usize;
    terms.push(EN_DAYS[weekday]);
    terms.push(KO_DAYS[weekday]);
    if weekday >= 5 {
        terms.extend_from_slice(&["weekend", "주말"]);
    }
    terms.push(EN_MONTHS[(date.month() - 1) as usize]);
    let week = |d: Option<jiff::civil::Date>| d.map(|d| d.iso_week_date());
    let card_week = Some(date.iso_week_date());
    for (days, words) in [
        (0, &["this week", "이번 주", "이번주"][..]),
        (7, &["next week", "다음 주", "다음주"]),
        (-7, &["last week", "지난 주", "지난주"]),
    ] {
        let w = week(shifted(days));
        if w.map(|w| (w.year(), w.week())) == card_week.map(|w| (w.year(), w.week())) {
            terms.extend_from_slice(words);
        }
    }
    let month = |d: jiff::civil::Date| (d.year(), d.month());
    let first = today.first_of_month();
    for (shift, words) in [
        (0, &["this month", "이번 달", "이번달"][..]),
        (1, &["next month", "다음 달", "다음달"]),
        (-1, &["last month", "지난 달", "지난달"]),
    ] {
        if first
            .checked_add(shift.months())
            .is_ok_and(|d| month(d) == month(date))
        {
            terms.extend_from_slice(words);
        }
    }
    for (shift, words) in [
        (0, &["올해"][..]),
        (1, &["next year", "내년"]),
        (-1, &["last year", "작년"]),
    ] {
        if i32::from(today.year()) + shift == i32::from(date.year()) {
            terms.extend_from_slice(words);
        }
    }
    terms
}
/// Checks a model-written line against the shown cards it cites.
/// - Numbers must appear in the cited card bodies (dates are not numbers).
/// - Date words (relative or named) must follow from the cited cards'
///   dates, never from their body text.
/// - It may not claim an external effect, and it may use a completion or
///   visit phrase only when every cited card is a confirmed experience.
///
/// Bounded word checks on normalized text, not semantic proof.
pub fn check_briefing_line(
    artifact: &BriefingArtifact,
    candidate: BriefingLineCandidate,
) -> Result<BriefingLine, super::InferenceError> {
    use super::{GroundingKind, InferenceError, InferenceErrorClass::*};
    if !artifact.status.visible() {
        return Err(InferenceError::of(StaleRevision));
    }
    if candidate.cites.is_empty()
        || candidate.cites.len() > artifact.cards.len()
        || candidate
            .cites
            .iter()
            .enumerate()
            .any(|(i, c)| candidate.cites[..i].contains(c))
        || candidate.body.chars().count() > BRIEFING_LINE_CHARS
    {
        return Err(InferenceError::of(SchemaViolation));
    }
    let cited = candidate
        .cites
        .iter()
        .map(|c| artifact.cards.iter().find(|card| card.source == *c))
        .collect::<Option<Vec<_>>>()
        .ok_or(InferenceError::grounding(GroundingKind::Affiliation))?;
    let text = normalized(&candidate.body);
    if claims_effect(&text) {
        return Err(InferenceError::of(OutOfScopeInstruction));
    }
    if has_phrase_when(&text, COMPLETION_PHRASES, |_| true)
        && !cited.iter().all(|c| c.kind == PrepareKind::Experience)
    {
        return Err(InferenceError::grounding(GroundingKind::Affiliation));
    }
    let today = civil_date(&artifact.local_date).ok();
    // The card text is normalized like the line, so `30㎡`, `CO₂`, `①` or a
    // full-width digit compare as the same characters on both sides.
    let numbers = weak_normalized(
        &cited
            .iter()
            .map(|c| c.body.as_str())
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let mut dates = Vec::new();
    for card in &cited {
        if let (Some(date), Some(today)) =
            (card.date.as_deref().and_then(|d| civil_date(d).ok()), today)
        {
            dates.extend(date_terms(date, today));
        }
    }
    super::tasks::check_derived_line(
        &weak_normalized(&candidate.body),
        &numbers,
        &dates.join("\n"),
        BRIEFING_LINE_CHARS * 4,
    )?;
    Ok(BriefingLine {
        body: candidate.body,
        cites: candidate.cites,
        needs_review: true,
    })
}
