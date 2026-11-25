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
// current source revisions, an exposure decision and, at most, one
// content-free notification plan for the host to deliver after OS consent.
pub const BRIEFING_SCHEMA_VERSION: u32 = 1;
/// Synthetic response window of one exposure. A product start value, not an
/// OS delivery or engagement measurement.
pub const BRIEFING_RESPONSE_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
pub const BRIEFING_MAX_CARDS: usize = 8;
pub const BRIEFING_PROPOSALS_PER_WEEK: usize = 2;
pub const BRIEFING_IGNORED_TO_PAUSE: u8 = 2;
/// Text-goal model attempts per slot (the existing text budget of 2). A new
/// digest in the same slot never resets it.
pub const BRIEFING_TEXT_ATTEMPTS: u8 = 2;
const BRIEFING_LEDGER_KEEP_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const BRIEFING_MAX_SOURCES: usize = 128;
const BRIEFING_LINE_CHARS: usize = 512;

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
/// Current Store scope: the authenticated source versions the briefing may
/// depend on. `fresh=false` is an offline/unchecked snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingScope {
    pub fresh: bool,
    pub checked_at_ms: i64,
    pub versions: Vec<SourceVersion>,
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
    /// User-selected IANA zone; the local day and slot come from it.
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
/// before its window ended) is neither a response nor an ignored window.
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
    pub slot: String,
    pub digest: String,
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
    pub evidence_ids: Vec<String>,
    pub coverage: PrepareCoverage,
    pub original_available: bool,
    /// Plan date or local saved date in the request zone.
    pub date: Option<String>,
    pub hold_reason: Option<String>,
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
    pub slot: String,
    pub local_date: String,
    pub zone: String,
    pub scheduled_at_ms: Option<i64>,
    /// The actual Core build time; never back-dated to the scheduled time.
    pub prepared_at_ms: Option<i64>,
    /// Scope check time; for an offline snapshot the last check.
    pub checked_at_ms: i64,
    pub digest: Option<String>,
    pub cards: Vec<BriefingCard>,
    pub coverage: BriefingCoverage,
    pub next_action: Option<BriefingNextAction>,
    pub reason: Option<String>,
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
fn local_date(ms: i64, zone: &jiff::tz::TimeZone) -> CoreResult<jiff::civil::Date> {
    if ms < 0 {
        return Err(ErrorCode::InvalidField.into());
    }
    let at = jiff::Timestamp::from_millisecond(ms).map_err(|_| ErrorCode::InvalidField)?;
    Ok(at.to_zoned(zone.clone()).date())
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
    if r.sources.len() > BRIEFING_MAX_SOURCES || r.scope.versions.len() > BRIEFING_MAX_SOURCES {
        return Err(ErrorCode::InputTooLarge.into());
    }
    if r.now_ms < 0 || r.scope.checked_at_ms < 0 || r.scope.checked_at_ms > r.now_ms {
        return Err(ErrorCode::InvalidField.into());
    }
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
        // Only a plan source can carry a plan date; a reference or record is
        // never turned into a schedule.
        if s.plan.is_some() && item.kind != PrepareKind::Plan {
            return Err(ErrorCode::InvalidField.into());
        }
        if let Some(date) = s.plan.as_ref().and_then(|p| p.date.as_deref()) {
            civil_date(date)?;
        }
        if s.saved_at_ms.is_some_and(|ms| ms < 0) || item.body.len() > 2048 {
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
fn stale_cards(cards: &[BriefingCard], versions: &[SourceVersion]) -> bool {
    cards
        .iter()
        .any(|c| current_version(versions, &c.source.original_id) != Some(&c.depends_on))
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
            let slot = format!(
                "{}:{today}@{}:{}",
                r.kind.code(),
                r.zone,
                setting.local_time
            );
            (setting.enabled, slot, Some(at))
        }
        BriefingKind::Proposal => {
            let week = today.iso_week_date();
            let slot = format!("proposal:{:04}-W{:02}@{}", week.year(), week.week(), r.zone);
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
    if !r.scope.fresh {
        // Time arriving is not a new consent: without a fresh check nothing is
        // prepared. The host keeps showing its last result with this check time.
        let mut out = briefing_shell(r, slot, today, scheduled_at_ms, BriefingStatus::Blocked);
        out.reason = Some("scope_not_fresh".into());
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
            BriefingRole::PlanCandidate => Some("plan_unconfirmed".into()),
            _ => s
                .item
                .hold_reason
                .clone()
                .or_else(|| (!s.original_available).then(|| "original_unavailable".into())),
        };
        saved_at.push(s.saved_at_ms.unwrap_or(i64::MIN));
        cards.push(BriefingCard {
            role,
            kind: s.item.kind,
            source: s.item.source.clone(),
            depends_on: s.item.depends_on.clone(),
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
            let plan_date = (cards[i].kind == PrepareKind::Plan).then(|| cards[i].date.clone());
            (
                cards[i].role,
                plan_date,
                std::cmp::Reverse(saved_at[i]),
                cards[i].source.original_id.clone(),
            )
        };
        let mut order = (0..cards.len()).collect::<Vec<_>>();
        order.sort_by_key(|&i| key(i));
        cards = order
            .into_iter()
            .take(1)
            .map(|i| cards[i].clone())
            .collect();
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
    let digest = crate::content::sha256(
        &serde_json::to_vec(&(r.kind, &out.slot, out.status, &out.cards, out.coverage))
            .map_err(|_| ErrorCode::InternalError)?,
    );
    out.digest = Some(digest.clone());
    if let Some(prev) = previous.filter(|p| {
        p.slot == out.slot
            && p.digest.as_deref() == Some(digest.as_str())
            && !matches!(
                p.status,
                BriefingStatus::Invalidated | BriefingStatus::Expired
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
    if r.kind == BriefingKind::Proposal {
        let suppressed = if ledger
            .exposures
            .iter()
            .filter(live)
            .any(|e| e.digest == digest)
        {
            Some(BriefingSuppression::AlreadyShown)
        } else if ledger
            .exposures
            .iter()
            .filter(live)
            .filter(|e| e.kind == BriefingKind::Proposal && e.slot == out.slot)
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
    } else if let Some(active) = ledger
        .exposures
        .iter()
        .filter(live)
        .rfind(|e| e.slot == out.slot)
    {
        // At most one exposure and one notification per selected time. A
        // slot the user dismissed or hid stays dismissed when data changes.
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
    let already_notified = ledger
        .exposures
        .iter()
        .any(|e| e.slot == out.slot && e.notified);
    let count = ledger
        .exposures
        .iter()
        .filter(|e| e.slot == out.slot)
        .count();
    let id = format!("{}:{}:{}", out.slot, &digest[..16], count + 1);
    let consent = &r.settings.notifications;
    let notify =
        consent.requested && consent.os_permission == OsPermission::Granted && !already_notified;
    ledger.exposures.push(BriefingExposure {
        id: id.clone(),
        kind: r.kind,
        slot: out.slot.clone(),
        digest,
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
/// A correction, deletion or withdrawal that changed any card's source
/// version invalidates the whole result and withdraws its open window.
/// Results whose sources are unchanged are returned as they are.
pub fn invalidate_briefing(
    artifact: &BriefingArtifact,
    ledger: &mut BriefingLedger,
    versions: &[SourceVersion],
) -> BriefingArtifact {
    let mut out = artifact.clone();
    if !(out.status.visible() || out.status == BriefingStatus::Candidate)
        || !stale_cards(&out.cards, versions)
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
/// Applies a user response after checking expiry and current revisions.
pub fn respond_briefing(
    artifact: &BriefingArtifact,
    ledger: &mut BriefingLedger,
    action: BriefingAction,
    scope: &BriefingScope,
    now_ms: i64,
) -> CoreResult<BriefingArtifact> {
    settle_briefing_ledger(ledger, now_ms);
    let mut out = artifact.clone();
    if out.kind == BriefingKind::Proposal
        && out.status.visible()
        && out.expires_at_ms.is_some_and(|at| now_ms >= at)
    {
        out.status = BriefingStatus::Expired;
        out.cards.clear();
        out.next_action = None;
        return Ok(out);
    }
    if !out.status.visible() {
        return Err(ErrorCode::InvalidState.into());
    }
    if scope.fresh {
        if stale_cards(&out.cards, &scope.versions) {
            return Ok(invalidate_briefing(&out, ledger, &scope.versions));
        }
    } else if action != BriefingAction::View {
        // Using or hiding a card needs a fresh revision check; viewing a
        // cached result shows its last check time instead.
        return Err(ErrorCode::StaleRevision.into());
    }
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
            if action == BriefingAction::Hide {
                ExposureResponse::Hidden
            } else {
                ExposureResponse::Dismissed
            }
        }
    };
    if let Some(e) = ledger
        .exposures
        .iter_mut()
        .find(|e| Some(&e.id) == out.exposure_id.as_ref())
        && (matches!(
            e.response,
            ExposureResponse::None | ExposureResponse::Viewed
        ))
    {
        e.response = response;
    }
    if action == BriefingAction::Hide {
        set_briefing_paused(ledger, out.kind, true);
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
/// Phrases that claim an external effect (calendar, booking, sending). A
/// briefing never executes one, so a line may not say it happened.
const EXTERNAL_EFFECT_PHRASES: &[&str] = &[
    "booked",
    "reserved",
    "scheduled it",
    "added to your calendar",
    "added it to your calendar",
    "sent",
    "emailed",
    "texted",
    "registered",
    "invited",
    "예약했",
    "예약해 두",
    "예약해뒀",
    "등록했",
    "등록해 두",
    "등록해뒀",
    "일정에 추가",
    "캘린더에 추가",
    "보냈",
    "발송했",
    "전송했",
    "초대했",
];
/// Completion/visit phrases that need a cited user-confirmed experience.
const COMPLETION_PHRASES: &[&str] = &[
    "visited",
    "went to",
    "completed",
    "finished",
    "attended",
    "다녀왔",
    "방문했",
    "완료했",
    "마쳤",
    "끝냈",
    "갔었",
];
fn has_phrase(body: &str, phrases: &[&str]) -> bool {
    let lower = body.to_lowercase();
    phrases.iter().any(|p| {
        lower.match_indices(p).any(|(at, _)| {
            !p.is_ascii()
                || (!lower[..at]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
                    && !lower[at + p.len()..]
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphanumeric()))
        })
    })
}
/// Checks a model-written line against the shown cards it cites. Numbers and
/// date words must come from those cards (relative words only from their
/// actual dates); it may not claim an external effect or turn a plan into a
/// completed experience. Bounded word checks, not semantic proof.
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
    {
        return Err(InferenceError::of(SchemaViolation));
    }
    let cited = candidate
        .cites
        .iter()
        .map(|c| artifact.cards.iter().find(|card| card.source == *c))
        .collect::<Option<Vec<_>>>()
        .ok_or(InferenceError::grounding(GroundingKind::Affiliation))?;
    if has_phrase(&candidate.body, EXTERNAL_EFFECT_PHRASES) {
        return Err(InferenceError::of(OutOfScopeInstruction));
    }
    if has_phrase(&candidate.body, COMPLETION_PHRASES)
        && !cited.iter().any(|c| c.kind == PrepareKind::Experience)
    {
        return Err(InferenceError::grounding(GroundingKind::Affiliation));
    }
    let today = civil_date(&artifact.local_date).ok();
    let mut corpus = Vec::new();
    for card in &cited {
        corpus.push(card.body.clone());
        if let Some(date) = &card.date {
            corpus.push(date.clone());
            let date = civil_date(date).ok();
            let relative = match today {
                Some(t) if date == Some(t) => "today 오늘",
                Some(t) if date == t.tomorrow().ok() => "tomorrow 내일",
                Some(t) if date == t.yesterday().ok() => "yesterday 어제",
                _ => "",
            };
            corpus.push(relative.into());
        }
    }
    super::tasks::check_derived_line(&candidate.body, &corpus.join("\n"), BRIEFING_LINE_CHARS)?;
    Ok(BriefingLine {
        body: candidate.body,
        cites: candidate.cites,
        needs_review: true,
    })
}
