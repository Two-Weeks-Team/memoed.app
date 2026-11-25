//! M3-02 `briefing@1`: morning/evening briefings and timely proposals over
//! synthetic prepared reads. Expectations come from
//! `packages/briefing/tests/briefing-cases.json`; host cells stay NOT_RUN.
use memoed_core::runtime::*;
use memoed_core::{CoreError, SourceRef};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

type Observed = BTreeMap<String, String>;

const SEOUL: &str = "Asia/Seoul";
const LA: &str = "America/Los_Angeles";
const MORNING: &str = "2026-11-26T08:30:00+09:00";
const EVENING: &str = "2026-11-25T21:00:00+09:00";
const HOUR: i64 = 60 * 60 * 1000;

fn cases() -> Value {
    serde_json::from_str(include_str!(
        "../../../packages/briefing/tests/briefing-cases.json"
    ))
    .unwrap()
}
fn ms(text: &str) -> i64 {
    text.parse::<jiff::Timestamp>().unwrap().as_millisecond()
}
fn code<T: serde::Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}
fn err(e: CoreError) -> String {
    code(e.code)
}
fn inference(e: InferenceError) -> String {
    match e.grounding {
        Some(g) => format!("{}:{}", code(e.class), code(g)),
        None => code(e.class),
    }
}

#[derive(Clone)]
struct Fx {
    id: String,
    kind: PrepareKind,
    confirmed_visit: bool,
    saved: Option<i64>,
    plan: Option<BriefingPlan>,
    metadata: bool,
    revision: u64,
    epoch: Option<u64>,
    body: Option<String>,
}
fn fx(id: &str) -> Fx {
    let base = Fx {
        id: id.into(),
        kind: PrepareKind::Reference,
        confirmed_visit: false,
        saved: None,
        plan: None,
        metadata: false,
        revision: 1,
        epoch: None,
        body: None,
    };
    let plan = |confirmed: bool, date: &str| {
        Some(BriefingPlan {
            confirmed,
            date: Some(date.into()),
            completed: false,
            revision: 1,
        })
    };
    match id {
        "a-today" => Fx {
            saved: Some(ms("2026-11-25T10:00:00+09:00")),
            ..base
        },
        "b-prior" => Fx {
            saved: Some(ms("2026-11-20T12:00:00+09:00")),
            ..base
        },
        "e-visit" => Fx {
            kind: PrepareKind::Experience,
            confirmed_visit: true,
            saved: Some(ms("2026-11-22T15:00:00+09:00")),
            ..base
        },
        "m-metadata" => Fx {
            metadata: true,
            saved: Some(ms("2026-11-25T11:00:00+09:00")),
            ..base
        },
        "p1-plan" => Fx {
            kind: PrepareKind::Plan,
            plan: plan(true, "2026-11-26"),
            ..base
        },
        "p2-candidate" => Fx {
            kind: PrepareKind::Plan,
            plan: plan(false, "2026-11-26"),
            ..base
        },
        "p3-open" => Fx {
            kind: PrepareKind::Plan,
            plan: plan(true, "2026-11-25"),
            ..base
        },
        "u-undated" => base,
        _ => panic!("unknown fixture {id}"),
    }
}
fn saved_fx(id: &str, at: &str) -> Fx {
    Fx {
        saved: Some(ms(at)),
        ..fx("a-today")
    }
    .with_id(id)
}
impl Fx {
    fn with_id(mut self, id: &str) -> Self {
        self.id = id.into();
        self
    }
    fn version(&self) -> SourceVersion {
        SourceVersion {
            source_id: self.id.clone(),
            content_revision: self.revision,
            row_revision: self.revision,
            content_digest: format!("{}-digest-{}", self.id, self.revision),
            tombstone_generation: 0,
            access_epoch: self.epoch,
            judgment_revision: None,
        }
    }
    fn source_ref(&self) -> SourceRef {
        SourceRef {
            original_id: self.id.clone(),
            revision: self.revision,
        }
    }
    fn evidence(&self) -> Vec<String> {
        if self.metadata {
            vec![]
        } else {
            vec![format!("{}:evidence:{}", self.id, self.revision)]
        }
    }
    fn source(&self) -> BriefingSource {
        let hold = match (self.kind, self.metadata, self.id.as_str()) {
            (_, true, _) => Some("source_text_unavailable_or_unsafe".into()),
            (PrepareKind::Plan, ..) => Some("plan_not_completed".into()),
            (_, _, "a-today") => Some("visit_unconfirmed".into()),
            _ => None,
        };
        BriefingSource {
            item: PrepareItem {
                kind: self.kind,
                confirmed_visit: self.confirmed_visit,
                source: self.source_ref(),
                evidence_ids: self.evidence(),
                depends_on: self.version(),
                coverage: if self.metadata {
                    PrepareCoverage::MetadataOnly
                } else {
                    PrepareCoverage::ContentExcerpt
                },
                hold_reason: hold,
                body: self
                    .body
                    .clone()
                    .unwrap_or_else(|| format!("Synthetic {} r{}", self.id, self.revision)),
            },
            saved_at_ms: self.saved,
            plan: self.plan.clone(),
            original_available: !self.metadata,
            sensitive: false,
        }
    }
}

fn settings(os: OsPermission) -> BriefingSettings {
    BriefingSettings {
        morning: BriefingSlot {
            enabled: true,
            local_time: "08:00".into(),
        },
        evening: BriefingSlot {
            enabled: true,
            local_time: "20:40".into(),
        },
        proposals: true,
        notifications: BriefingNotificationConsent {
            requested: true,
            os_permission: os,
        },
    }
}
struct World {
    fx: Vec<Fx>,
    zone: String,
    settings: BriefingSettings,
    fresh: bool,
    checked: Option<i64>,
}
impl World {
    fn new(ids: &[&str], os: OsPermission) -> Self {
        Self {
            fx: ids.iter().map(|id| fx(id)).collect(),
            zone: SEOUL.into(),
            settings: settings(os),
            fresh: true,
            checked: None,
        }
    }
    fn material(name: &str, os: OsPermission) -> Self {
        let ids = cases()["materials"][name]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        Self::new(&ids.iter().map(String::as_str).collect::<Vec<_>>(), os)
    }
    fn get_mut(&mut self, id: &str) -> Option<&mut Fx> {
        self.fx.iter_mut().find(|f| f.id == id)
    }
    fn versions(&self) -> Vec<SourceVersion> {
        self.fx.iter().map(Fx::version).collect()
    }
    fn plans(&self) -> Vec<BriefingPlanVersion> {
        self.fx
            .iter()
            .filter_map(|f| {
                f.plan.as_ref().map(|p| BriefingPlanVersion {
                    source_id: f.id.clone(),
                    revision: p.revision,
                })
            })
            .collect()
    }
    fn scope(&self, now: i64) -> BriefingScope {
        BriefingScope {
            fresh: self.fresh,
            checked_at_ms: self.checked.unwrap_or(now),
            versions: self.versions(),
            plans: self.plans(),
        }
    }
    fn request(&self, kind: BriefingKind, trigger: BriefingTrigger, now: i64) -> BriefingRequest {
        BriefingRequest {
            schema_version: 1,
            kind,
            trigger,
            now_ms: now,
            zone: self.zone.clone(),
            settings: self.settings.clone(),
            scope: self.scope(now),
            sources: self.fx.iter().map(Fx::source).collect(),
        }
    }
    fn build(
        &self,
        ledger: &mut BriefingLedger,
        kind: BriefingKind,
        trigger: BriefingTrigger,
        now: i64,
        previous: Option<&BriefingArtifact>,
    ) -> BriefingArtifact {
        build_briefing(&self.request(kind, trigger, now), ledger, previous).unwrap()
    }
    fn evening(&self, ledger: &mut BriefingLedger, now: i64) -> BriefingArtifact {
        self.build(
            ledger,
            BriefingKind::Evening,
            BriefingTrigger::Scheduled,
            now,
            None,
        )
    }
}
fn bump(world: &mut World, id: &str) {
    if let Some(f) = world.get_mut(id) {
        f.revision += 1;
    }
}
fn notes(artifacts: &[&BriefingArtifact]) -> usize {
    artifacts
        .iter()
        .filter(|a| a.notification.is_some())
        .count()
}
fn next_type(a: &BriefingArtifact) -> String {
    a.next_action
        .as_ref()
        .map(|n| {
            serde_json::to_value(n).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .unwrap_or_else(|| "none".into())
}
fn put(map: &mut Observed, key: &str, value: impl ToString) {
    map.insert(key.into(), value.to_string());
}
fn card_revision(a: &BriefingArtifact, id: &str) -> Option<u64> {
    a.cards
        .iter()
        .find(|c| c.source.original_id == id)
        .map(|c| c.source.revision)
}

fn timeslot(material: &str) -> Observed {
    let mut o = Observed::new();
    let mut ledger = BriefingLedger::default();
    let mut world = World::material(material, OsPermission::Granted);
    let evening = world.evening(&mut ledger, ms(EVENING));
    let morning = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    world.zone = LA.into();
    let la = world.evening(&mut ledger, ms("2026-11-25T21:00:00-08:00"));
    put(&mut o, "morning", code(morning.status));
    put(&mut o, "evening", code(evening.status));
    put(&mut o, "laEvening", code(la.status));
    put(&mut o, "nextAction", next_type(&morning));
    put(&mut o, "exposures", ledger.exposures.len());
    // A record saved on another local day is never placed into "today".
    assert!(card_revision(&la, "a-today").is_none());
    assert!(
        morning
            .cards
            .iter()
            .all(|c| c.source.original_id != "u-undated")
    );
    o
}
fn correction(material: &str) -> Observed {
    let mut o = Observed::new();
    let mut ledger = BriefingLedger::default();
    let mut world = World::material(material, OsPermission::Granted);
    let now = ms(EVENING);
    let before = world.evening(&mut ledger, now);
    bump(&mut world, "a-today");
    let after = invalidate_briefing(&before, &mut ledger, &world.scope(now));
    let rebuilt = world.build(
        &mut ledger,
        BriefingKind::Evening,
        BriefingTrigger::AppResume,
        now + 60_000,
        Some(&after),
    );
    put(&mut o, "before", code(before.status));
    put(&mut o, "afterInvalidate", code(after.status));
    put(&mut o, "rebuilt", code(rebuilt.status));
    if let Some(revision) = card_revision(&rebuilt, "a-today") {
        put(&mut o, "rebuiltRevision", revision);
    }
    put(&mut o, "notifications", notes(&[&before, &rebuilt]));
    o
}
fn rejection(material: &str) -> Observed {
    let mut o = Observed::new();
    let mut ledger = BriefingLedger::default();
    let mut world = World::material(material, OsPermission::Denied);
    let now = ms(EVENING);
    let first = world.evening(&mut ledger, now);
    put(&mut o, "osDenied", code(first.status));
    let mut built = vec![first.clone()];
    match respond_briefing(
        &first,
        &mut ledger,
        BriefingAction::Dismiss,
        &world.scope(now),
        now + 1000,
    ) {
        Err(e) => put(&mut o, "dismiss", err(e)),
        Ok(dismissed) => {
            put(&mut o, "dismiss", code(dismissed.status));
            let same = world.build(
                &mut ledger,
                BriefingKind::Evening,
                BriefingTrigger::Reopen,
                now + 60_000,
                Some(&dismissed),
            );
            put(&mut o, "rebuildSame", code(same.status));
            world
                .fx
                .push(saved_fx("n-new", "2026-11-25T20:30:00+09:00"));
            let changed = world.build(
                &mut ledger,
                BriefingKind::Evening,
                BriefingTrigger::NewSave,
                now + 120_000,
                Some(&dismissed),
            );
            put(&mut o, "rebuildChanged", code(changed.status));
            built.extend([same, changed]);
        }
    }
    put(
        &mut o,
        "notifications",
        notes(&built.iter().collect::<Vec<_>>()),
    );
    o
}
fn withdrawal(material: &str) -> Observed {
    let mut o = Observed::new();
    let mut ledger = BriefingLedger::default();
    let mut world = World::material(material, OsPermission::Granted);
    let now = ms(EVENING);
    let first = world.evening(&mut ledger, now);
    if let Some(a) = world.get_mut("a-today") {
        a.epoch = Some(2);
    }
    let revoked = invalidate_briefing(&first, &mut ledger, &world.scope(now));
    put(&mut o, "afterRevoke", code(revoked.status));
    settle_briefing_ledger(&mut ledger, now + 25 * HOUR);
    put(&mut o, "ignoredAfterWindow", ledger.ignored.evening);
    world.settings.evening.enabled = false;
    let disabled = world.evening(&mut ledger, now + 26 * HOUR);
    put(&mut o, "disabled", code(disabled.status));
    o
}

#[test]
fn briefing_matrix_matches_its_synthetic_denominator() {
    let doc = cases();
    assert_eq!(doc["synthetic"], true);
    let cells = doc["matrix"].as_array().unwrap();
    assert_eq!(
        cells.len() as u64,
        doc["expectedCoreCells"].as_u64().unwrap()
    );
    let materials = doc["materials"].as_object().unwrap();
    let conditions = doc["conditions"].as_object().unwrap();
    let mut seen = BTreeSet::new();
    for cell in cells {
        let material = cell["material"].as_str().unwrap();
        let condition = cell["condition"].as_str().unwrap();
        assert!(materials.contains_key(material) && conditions.contains_key(condition));
        assert!(seen.insert((material, condition)), "duplicate cell");
        let observed = match condition {
            "timeslot" => timeslot(material),
            "correction" => correction(material),
            "rejection" => rejection(material),
            "withdrawal" => withdrawal(material),
            other => panic!("unimplemented condition {other}"),
        };
        let expected: Observed = serde_json::from_value(cell["expect"].clone()).unwrap();
        assert_eq!(observed, expected, "{material} x {condition}");
    }
    assert_eq!(seen.len(), materials.len() * conditions.len());
    // Hackathon scope: four surfaces with Core-only evidence (NOT_RUN on the
    // host); macOS/Windows are deferred to GTM and outside this denominator.
    let hosts = doc["hosts"].as_array().unwrap();
    let names = hosts
        .iter()
        .map(|h| h["host"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(names, ["ios", "android", "chrome_web", "chrome_extension"]);
    assert!(hosts.iter().all(|h| h["status"] == "NOT_RUN"));
    let deferred = doc["gtmDeferredHosts"].as_array().unwrap();
    assert!(deferred.iter().all(|h| h["status"] == "GTM_DEFERRED"
        && ["macos", "windows"].contains(&h["host"].as_str().unwrap())));
    assert_eq!(deferred.len(), 2);
    assert_eq!(
        doc["expectedHostCells"].as_u64().unwrap(),
        (cells.len() * hosts.len()) as u64
    );
}

fn plan_world(body: &str) -> World {
    let mut world = World::new(&["p1-plan"], OsPermission::Granted);
    world.fx[0].body = Some(body.into());
    world
}
fn line(a: &BriefingArtifact, body: &str, cites: Vec<SourceRef>) -> String {
    match check_briefing_line(
        a,
        BriefingLineCandidate {
            body: body.into(),
            cites,
        },
    ) {
        Ok(_) => "accepted".into(),
        Err(e) => inference(e),
    }
}
fn morning_many(ledger: &mut BriefingLedger) -> (World, BriefingArtifact) {
    let world = World::material("many", OsPermission::Granted);
    let a = world.build(
        ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    (world, a)
}
fn proposal(world: &World, ledger: &mut BriefingLedger, at: i64) -> BriefingArtifact {
    world.build(
        ledger,
        BriefingKind::Proposal,
        BriefingTrigger::NewSave,
        at,
        None,
    )
}

fn run_case(id: &str) -> Observed {
    let mut o = Observed::new();
    let mut ledger = BriefingLedger::default();
    let now = ms(EVENING);
    match id {
        "S-AM-CONFIRMED-PLAN" => {
            let world = World::material("many", OsPermission::Granted);
            let at = ms("2026-11-26T10:30:00+09:00");
            let a = world.build(
                &mut ledger,
                BriefingKind::Morning,
                BriefingTrigger::AppResume,
                at,
                None,
            );
            put(&mut o, "status", code(a.status));
            put(&mut o, "firstRole", code(a.cards[0].role));
            let candidate = a
                .cards
                .iter()
                .find(|c| c.role == BriefingRole::PlanCandidate)
                .unwrap();
            put(
                &mut o,
                "candidateHold",
                code(candidate.hold_reason.unwrap()),
            );
            let actual = a.prepared_at_ms == Some(at) && a.scheduled_at_ms != Some(at);
            put(
                &mut o,
                "preparedAt",
                if actual { "actual_now" } else { "disguised" },
            );
            let from_plan = a.cards.iter().any(|c| {
                matches!(
                    c.role,
                    BriefingRole::ConfirmedPlan | BriefingRole::PlanCandidate
                ) && c.kind == PrepareKind::Experience
            });
            put(
                &mut o,
                "experienceFromPlan",
                if from_plan { "some" } else { "none" },
            );
        }
        "S-PM-TODAY" => {
            let a = World::material("many", OsPermission::Granted).evening(&mut ledger, now);
            let roles = a
                .cards
                .iter()
                .map(|c| code(c.role))
                .collect::<Vec<_>>()
                .join(",");
            put(&mut o, "roles", roles);
            put(&mut o, "undated", a.coverage.undated);
            put(&mut o, "outOfRange", a.coverage.out_of_range);
        }
        "S-PROPOSAL-NEW-SAVE" => {
            let a = proposal(
                &World::material("many", OsPermission::Granted),
                &mut ledger,
                now,
            );
            put(&mut o, "status", code(a.status));
            put(&mut o, "role", code(a.cards[0].role));
            put(&mut o, "source", &a.cards[0].source.original_id);
            put(
                &mut o,
                "notification",
                if a.notification.is_some() {
                    "planned"
                } else {
                    "none"
                },
            );
            let text = serde_json::to_string(&a.notification).unwrap();
            put(
                &mut o,
                "notificationHasCardText",
                text.contains("Synthetic") || text.contains(&a.cards[0].body),
            );
        }
        "S-PROPOSAL-PLAN-DATE" => {
            let a = World::material("many", OsPermission::Granted).build(
                &mut ledger,
                BriefingKind::Proposal,
                BriefingTrigger::PlanDate,
                now,
                None,
            );
            put(&mut o, "status", code(a.status));
            put(&mut o, "role", code(a.cards[0].role));
            put(&mut o, "source", &a.cards[0].source.original_id);
            put(&mut o, "nextAction", next_type(&a));
        }
        "S-ORIGINAL-ANCHOR" => {
            let (world, morning) = morning_many(&mut ledger);
            let evening = world.evening(&mut ledger, now);
            let cards = morning
                .cards
                .iter()
                .chain(&evening.cards)
                .collect::<Vec<_>>();
            assert!(!cards.is_empty());
            let fx_of = |id: &str| world.fx.iter().find(|f| f.id == id).unwrap();
            let anchored = cards
                .iter()
                .all(|c| c.depends_on == fx_of(&c.source.original_id).version());
            let evidence = cards
                .iter()
                .all(|c| c.evidence_ids == fx_of(&c.source.original_id).evidence());
            put(&mut o, "anchored", if anchored { "all" } else { "missing" });
            put(
                &mut o,
                "evidenceFromPrepare",
                if evidence { "all" } else { "missing" },
            );
        }
        "S-EMPTY" => {
            let a = World::new(&[], OsPermission::Granted).evening(&mut ledger, now);
            put(&mut o, "status", code(a.status));
            put(&mut o, "nextAction", next_type(&a));
            put(
                &mut o,
                "exposure",
                a.exposure_id.as_deref().unwrap_or("none"),
            );
            put(
                &mut o,
                "notification",
                if a.notification.is_some() {
                    "planned"
                } else {
                    "none"
                },
            );
        }
        "S-SUPPRESS-SLOT" => {
            let mut world = World::material("one", OsPermission::Granted);
            let first = world.evening(&mut ledger, now);
            let second = world.build(
                &mut ledger,
                BriefingKind::Evening,
                BriefingTrigger::Reopen,
                now + 60_000,
                Some(&first),
            );
            let mut without_note = first.clone();
            without_note.notification = None;
            put(
                &mut o,
                "second",
                if second == without_note {
                    "same_artifact"
                } else {
                    "regenerated"
                },
            );
            world
                .fx
                .push(saved_fx("n-new", "2026-11-25T21:30:00+09:00"));
            let changed = world.build(
                &mut ledger,
                BriefingKind::Evening,
                BriefingTrigger::NewSave,
                now + 40 * 60_000,
                Some(&second),
            );
            assert_ne!(changed.digest, first.digest);
            put(&mut o, "exposures", ledger.exposures.len());
            put(&mut o, "notifications", notes(&[&first, &second, &changed]));
            put(
                &mut o,
                "changedSlotExposure",
                if changed.exposure_id == first.exposure_id {
                    "reused"
                } else {
                    "new"
                },
            );
        }
        "S-REFRESH-AFTER-CORRECTION" => {
            let mut world = World::material("many", OsPermission::Granted);
            let briefing = world.evening(&mut ledger, now);
            let unrelated = world.build(
                &mut ledger,
                BriefingKind::Proposal,
                BriefingTrigger::PlanDate,
                now,
                None,
            );
            assert_eq!(unrelated.cards[0].source.original_id, "p3-open");
            bump(&mut world, "a-today");
            let scope = world.scope(now);
            let briefing = invalidate_briefing(&briefing, &mut ledger, &scope);
            let unrelated = invalidate_briefing(&unrelated, &mut ledger, &scope);
            put(&mut o, "briefing", code(briefing.status));
            put(&mut o, "unrelatedProposal", code(unrelated.status));
            let rebuilt = world.build(
                &mut ledger,
                BriefingKind::Evening,
                BriefingTrigger::AppResume,
                now + 60_000,
                Some(&briefing),
            );
            put(
                &mut o,
                "rebuiltRevision",
                card_revision(&rebuilt, "a-today").unwrap(),
            );
        }
        "S-OFFLINE" => {
            let mut world = World::material("one", OsPermission::Granted);
            let fresh = world.evening(&mut ledger, now);
            world.fresh = false;
            let last = ms("2026-11-25T18:00:00+09:00");
            world.checked = Some(last);
            let a = world.evening(&mut BriefingLedger::default(), now);
            put(&mut o, "status", code(a.status));
            put(&mut o, "reason", code(a.reason.unwrap()));
            put(
                &mut o,
                "checkedAt",
                if a.checked_at_ms == last {
                    "last_check"
                } else {
                    "now"
                },
            );
            put(
                &mut o,
                "preparedAt",
                a.prepared_at_ms.map_or("none".into(), |v| v.to_string()),
            );
            let scope = world.scope(now);
            let viewed =
                respond_briefing(&fresh, &mut ledger, BriefingAction::View, &scope, now).unwrap();
            put(&mut o, "viewOffline", code(viewed.status));
            let used = respond_briefing(&fresh, &mut ledger, BriefingAction::Use, &scope, now);
            put(&mut o, "useOffline", err(used.unwrap_err()));
        }
        "S-PAUSE-RESUME" => {
            let mut world = World::material("one", OsPermission::Granted);
            assert_eq!(
                proposal(&world, &mut ledger, now).status,
                BriefingStatus::Ready
            );
            world.fx.push(saved_fx("n2", "2026-11-26T20:00:00+09:00"));
            let second = proposal(&world, &mut ledger, now + 25 * HOUR);
            assert_eq!(second.status, BriefingStatus::Ready);
            let after = proposal(&world, &mut ledger, now + 50 * HOUR);
            put(&mut o, "afterTwoIgnored", code(after.status));
            put(&mut o, "paused", ledger.paused.proposal);
            set_briefing_paused(&mut ledger, BriefingKind::Proposal, false);
            put(&mut o, "ignoredAfterResume", ledger.ignored.proposal);
            world.fx.push(saved_fx("n3", "2026-12-04T08:00:00+09:00"));
            let resumed = proposal(&world, &mut ledger, ms("2026-12-04T09:00:00+09:00"));
            put(&mut o, "afterResume", code(resumed.status));
        }
        "S-SETTINGS-OPT-IN" => {
            let mut world = World::material("one", OsPermission::NotDetermined);
            world.settings.morning.enabled = false;
            world.settings.evening.enabled = false;
            world.settings.proposals = false;
            world.settings.notifications.requested = false;
            let morning = |w: &World, l: &mut BriefingLedger, at: &str| {
                w.build(
                    l,
                    BriefingKind::Morning,
                    BriefingTrigger::Scheduled,
                    ms(at),
                    None,
                )
            };
            put(
                &mut o,
                "defaultOff",
                code(morning(&world, &mut ledger, MORNING).status),
            );
            world.settings.morning.enabled = true;
            let before = morning(&world, &mut ledger, "2026-11-26T07:30:00+09:00");
            put(&mut o, "beforeTime", code(before.status));
            let after = morning(&world, &mut ledger, MORNING);
            assert!(after.notification.is_none());
            put(&mut o, "afterTime", code(after.status));
        }
        "S-LINE-GROUNDED" => {
            let mut world = plan_world("Synthetic plan: pack the blue tent");
            let a = world.build(
                &mut ledger,
                BriefingKind::Morning,
                BriefingTrigger::Scheduled,
                ms(MORNING),
                None,
            );
            let cite = vec![world.fx[0].source_ref()];
            let checked = check_briefing_line(
                &a,
                BriefingLineCandidate {
                    body: "오늘 준비: pack the blue tent.".into(),
                    cites: cite,
                },
            );
            put(
                &mut o,
                "line",
                if checked.is_ok() {
                    "accepted"
                } else {
                    "rejected"
                },
            );
            put(
                &mut o,
                "needsReview",
                checked.map(|l| l.needs_review).unwrap_or(false),
            );
            let mut attempts = vec![];
            for _ in 0..3 {
                attempts.push(match reserve_briefing_attempt(&mut ledger, &a) {
                    Ok(left) => left.to_string(),
                    Err(e) => err(e),
                });
            }
            put(&mut o, "attempts", attempts.join(","));
            world
                .fx
                .push(saved_fx("n-new", "2026-11-26T07:00:00+09:00"));
            let changed = world.build(
                &mut ledger,
                BriefingKind::Morning,
                BriefingTrigger::NewSave,
                ms(MORNING) + 60_000,
                Some(&a),
            );
            assert_eq!(changed.slot, a.slot);
            assert_ne!(changed.digest, a.digest);
            put(
                &mut o,
                "afterNewDigest",
                err(reserve_briefing_attempt(&mut ledger, &changed).unwrap_err()),
            );
        }
        "F-FABRICATED-MEMORY" => {
            let world = World::material("one", OsPermission::Granted);
            let mut request = world.request(BriefingKind::Evening, BriefingTrigger::Scheduled, now);
            request.scope.versions.clear();
            put(
                &mut o,
                "unknownSource",
                err(build_briefing(&request, &mut ledger, None).unwrap_err()),
            );
            let mut world = World::new(&["e-visit"], OsPermission::Granted);
            world.fx[0].confirmed_visit = false;
            let request = world.request(BriefingKind::Evening, BriefingTrigger::Scheduled, now);
            put(
                &mut o,
                "unconfirmedExperience",
                err(build_briefing(&request, &mut ledger, None).unwrap_err()),
            );
            let (_, a) = morning_many(&mut BriefingLedger::default());
            let ghost = SourceRef {
                original_id: "z-ghost".into(),
                revision: 1,
            };
            put(
                &mut o,
                "uncitedLine",
                line(&a, "Synthetic memory.", vec![ghost]),
            );
        }
        "F-FABRICATED-SCHEDULE" => {
            let mut world = World::new(&["b-prior"], OsPermission::Granted);
            world.fx[0].plan = Some(BriefingPlan {
                confirmed: true,
                date: Some("2026-11-25".into()),
                completed: false,
                revision: 1,
            });
            let request = world.request(BriefingKind::Evening, BriefingTrigger::Scheduled, now);
            put(
                &mut o,
                "planOnReference",
                err(build_briefing(&request, &mut ledger, None).unwrap_err()),
            );
            let (world, a) = morning_many(&mut BriefingLedger::default());
            let p1 = vec![
                world
                    .fx
                    .iter()
                    .find(|f| f.id == "p1-plan")
                    .unwrap()
                    .source_ref(),
            ];
            put(
                &mut o,
                "inventedTime",
                line(&a, "p1-plan 3시에 시작해요.", p1.clone()),
            );
            put(
                &mut o,
                "inventedDay",
                line(&a, "내일 준비를 이어가요.", p1.clone()),
            );
            put(
                &mut o,
                "planAsDone",
                line(&a, "계획한 곳을 다녀왔어요.", p1),
            );
        }
        "F-UNAPPROVED-EFFECT" => {
            let denied = World::material("one", OsPermission::Denied).evening(&mut ledger, now);
            assert_eq!(denied.status, BriefingStatus::Ready);
            put(
                &mut o,
                "osDenied",
                if denied.notification.is_some() {
                    "planned"
                } else {
                    "none"
                },
            );
            let mut world = World::material("one", OsPermission::Granted);
            world.settings.notifications.requested = false;
            let quiet = world.evening(&mut BriefingLedger::default(), now);
            put(
                &mut o,
                "notRequested",
                if quiet.notification.is_some() {
                    "planned"
                } else {
                    "none"
                },
            );
            let world = plan_world("Synthetic plan: pack the blue tent");
            let a = world.build(
                &mut BriefingLedger::default(),
                BriefingKind::Morning,
                BriefingTrigger::Scheduled,
                ms(MORNING),
                None,
            );
            let cite = vec![world.fx[0].source_ref()];
            put(
                &mut o,
                "calendarClaim",
                line(&a, "캘린더에 추가했어요.", cite.clone()),
            );
            put(
                &mut o,
                "sendClaim",
                line(&a, "I sent the plan to Mina.", cite),
            );
            let request = world.request(
                BriefingKind::Proposal,
                BriefingTrigger::Scheduled,
                ms(MORNING),
            );
            put(
                &mut o,
                "scheduledProposal",
                err(build_briefing(&request, &mut ledger, None).unwrap_err()),
            );
        }
        "F-STALE" => {
            let mut world = World::material("one", OsPermission::Granted);
            bump(&mut world, "a-today");
            let mut request = world.request(BriefingKind::Evening, BriefingTrigger::Scheduled, now);
            let mut older = world.fx[0].clone();
            older.revision = 1;
            request.sources[0] = older.source();
            put(
                &mut o,
                "olderItem",
                err(build_briefing(&request, &mut ledger, None).unwrap_err()),
            );
            let a = world.evening(&mut ledger, now);
            bump(&mut world, "a-today");
            let used = respond_briefing(
                &a,
                &mut ledger,
                BriefingAction::Use,
                &world.scope(now),
                now + 1000,
            )
            .unwrap();
            put(&mut o, "useAfterCorrection", code(used.status));
            let world = World::material("one", OsPermission::Granted);
            let p = proposal(&world, &mut ledger, now);
            let late = respond_briefing(
                &p,
                &mut ledger,
                BriefingAction::Use,
                &world.scope(now),
                now + 25 * HOUR,
            )
            .unwrap();
            put(&mut o, "useAfterWindow", code(late.status));
            let mut offline = World::material("one", OsPermission::Granted);
            let b = offline.evening(&mut BriefingLedger::default(), now);
            offline.fresh = false;
            let refused = respond_briefing(
                &b,
                &mut BriefingLedger::default(),
                BriefingAction::Use,
                &offline.scope(now),
                now,
            );
            put(&mut o, "useOffline", err(refused.unwrap_err()));
        }
        "F-SPAM" => {
            let mut world = World::material("one", OsPermission::Granted);
            let p = proposal(&world, &mut ledger, now);
            respond_briefing(
                &p,
                &mut ledger,
                BriefingAction::Dismiss,
                &world.scope(now),
                now + 1000,
            )
            .unwrap();
            let again = proposal(&world, &mut ledger, now + 60_000);
            let tag = |a: &BriefingArtifact| {
                format!(
                    "{}:{}",
                    code(a.status),
                    a.suppressed.map(code).unwrap_or_default()
                )
            };
            put(&mut o, "sameProposal", tag(&again));
            world.fx.push(saved_fx("n2", "2026-11-25T21:05:00+09:00"));
            assert_eq!(
                proposal(&world, &mut ledger, now + 10 * 60_000).status,
                BriefingStatus::Ready
            );
            world.fx.push(saved_fx("n3", "2026-11-25T21:15:00+09:00"));
            let third = proposal(&world, &mut ledger, now + 20 * 60_000);
            put(&mut o, "thirdProposal", tag(&third));
            let mut world = World::material("one", OsPermission::Granted);
            let mut l = BriefingLedger::default();
            let first = world.evening(&mut l, now);
            assert!(first.notification.is_some());
            bump(&mut world, "a-today");
            let gone = invalidate_briefing(&first, &mut l, &world.scope(now));
            let back = world.build(
                &mut l,
                BriefingKind::Evening,
                BriefingTrigger::AppResume,
                now + 60_000,
                Some(&gone),
            );
            assert_eq!(back.status, BriefingStatus::Ready);
            assert_ne!(back.exposure_id, first.exposure_id);
            put(
                &mut o,
                "reexposedNotification",
                if back.notification.is_some() {
                    "planned"
                } else {
                    "none"
                },
            );
        }
        other => panic!("case {other} has no implementation"),
    }
    o
}

#[test]
fn briefing_named_cases_match_their_expectations() {
    let doc = cases();
    let named = doc["cases"].as_array().unwrap();
    let mut ids = BTreeSet::new();
    for case in named {
        let id = case["id"].as_str().unwrap();
        assert!(ids.insert(id), "duplicate case {id}");
        assert!(matches!(case["kind"].as_str(), Some("success" | "failure")));
        assert!(!case["requirements"].as_array().unwrap().is_empty());
        let expected: Observed = serde_json::from_value(case["expect"].clone()).unwrap();
        assert_eq!(run_case(id), expected, "{id}");
    }
    // Every M3-02 requirement row has at least one executed case.
    let covered = named
        .iter()
        .flat_map(|c| c["requirements"].as_array().unwrap())
        .map(|r| r.as_str().unwrap())
        .collect::<BTreeSet<_>>();
    for requirement in [
        "PR10", "AI24", "V55-14", "V55-15", "V55-16", "V55-17", "V55-18",
    ] {
        assert!(covered.contains(requirement), "{requirement} uncovered");
    }
}

#[test]
fn briefing_contract_schema_matches_core_serialization() {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../packages/briefing/contract.schema.json"
    ))
    .unwrap();
    let defs = &schema["$defs"];
    let enum_of = |name: &str| {
        defs[name]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    use BriefingStatus::*;
    let statuses = [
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
    ];
    assert_eq!(enum_of("status"), statuses.map(code).to_vec());
    let kinds = [
        BriefingKind::Morning,
        BriefingKind::Evening,
        BriefingKind::Proposal,
    ];
    assert_eq!(enum_of("kind"), kinds.map(code).to_vec());
    use BriefingTrigger as T;
    let triggers = [
        T::Scheduled,
        T::AppResume,
        T::Reopen,
        T::NewSave,
        T::PlanDate,
    ];
    assert_eq!(enum_of("trigger"), triggers.map(code).to_vec());
    use BriefingRole as R;
    let roles = [
        R::ConfirmedPlan,
        R::OpenPlan,
        R::PlanCandidate,
        R::TodayRecord,
        R::RecentSave,
        R::PriorRecord,
    ];
    assert_eq!(enum_of("role"), roles.map(code).to_vec());
    use ExposureResponse as E;
    let responses = [
        E::None,
        E::Viewed,
        E::Used,
        E::Dismissed,
        E::Hidden,
        E::Withdrawn,
    ];
    assert_eq!(enum_of("exposureResponse"), responses.map(code).to_vec());
    use BriefingAction as A;
    let actions = [A::View, A::Use, A::Dismiss, A::Hide];
    assert_eq!(enum_of("action"), actions.map(code).to_vec());
    let os = [
        OsPermission::NotDetermined,
        OsPermission::Granted,
        OsPermission::Denied,
    ];
    assert_eq!(enum_of("osPermission"), os.map(code).to_vec());
    let suppression = [
        BriefingSuppression::AlreadyShown,
        BriefingSuppression::WeeklyLimit,
    ];
    assert_eq!(enum_of("suppression"), suppression.map(code).to_vec());
    use BriefingHold as H;
    let holds = [
        H::SourceTextUnavailableOrUnsafe,
        H::PlanNotCompleted,
        H::VisitUnconfirmed,
        H::PlanUnconfirmed,
        H::OriginalUnavailable,
    ];
    assert_eq!(enum_of("hold"), holds.map(code).to_vec());
    assert_eq!(
        enum_of("prepareHold"),
        holds[..3].iter().map(|h| code(*h)).collect::<Vec<_>>()
    );
    let reasons = [
        BriefingReason::ScopeNotFresh,
        BriefingReason::ScopeCheckStale,
    ];
    assert_eq!(enum_of("reason"), reasons.map(code).to_vec());
    // Object property names equal Core's serialized field names.
    let mut ledger = BriefingLedger::default();
    let world = World::material("many", OsPermission::Granted);
    let request = world.request(
        BriefingKind::Evening,
        BriefingTrigger::Scheduled,
        ms(EVENING),
    );
    let artifact = build_briefing(&request, &mut ledger, None).unwrap();
    let props = |name: &str| {
        defs[name]["properties"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<BTreeSet<_>>()
    };
    let keys = |value: Value| {
        value
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(
        props("request"),
        keys(serde_json::to_value(&request).unwrap())
    );
    assert_eq!(
        props("ledger"),
        keys(serde_json::to_value(&ledger).unwrap())
    );
    assert_eq!(
        props("artifact"),
        keys(serde_json::to_value(&artifact).unwrap())
    );
    assert_eq!(
        props("card"),
        keys(serde_json::to_value(&artifact.cards[0]).unwrap())
    );
    assert_eq!(
        props("coverage"),
        keys(serde_json::to_value(artifact.coverage).unwrap())
    );
    assert_eq!(
        props("exposure"),
        keys(serde_json::to_value(&ledger.exposures[0]).unwrap())
    );
    assert_eq!(
        props("notification"),
        keys(serde_json::to_value(artifact.notification.as_ref().unwrap()).unwrap())
    );
    assert_eq!(
        props("scope"),
        keys(serde_json::to_value(&request.scope).unwrap())
    );
    let plan = request
        .sources
        .iter()
        .find_map(|s| s.plan.as_ref())
        .unwrap();
    assert_eq!(props("plan"), keys(serde_json::to_value(plan).unwrap()));
    // Round trip through Core's deny-unknown-fields types.
    let back: BriefingArtifact =
        serde_json::from_value(serde_json::to_value(&artifact).unwrap()).unwrap();
    assert_eq!(back, artifact);
}

#[test]
fn briefing_rejects_malformed_requests_before_selection() {
    let world = World::material("one", OsPermission::Granted);
    let base = world.request(
        BriefingKind::Evening,
        BriefingTrigger::Scheduled,
        ms(EVENING),
    );
    let run = |edit: &dyn Fn(&mut BriefingRequest)| {
        let mut r = base.clone();
        edit(&mut r);
        err(build_briefing(&r, &mut BriefingLedger::default(), None).unwrap_err())
    };
    assert_eq!(run(&|r| r.schema_version = 2), "unsupported_schema");
    assert_eq!(run(&|r| r.zone = "Mars/Base".into()), "invalid_field");
    assert_eq!(
        run(&|r| r.settings.evening.local_time = "24:00".into()),
        "invalid_field"
    );
    assert_eq!(
        run(&|r| r.settings.morning.local_time = "8:00".into()),
        "invalid_field"
    );
    assert_eq!(
        run(&|r| r.scope.checked_at_ms = r.now_ms + 1),
        "invalid_field"
    );
    assert_eq!(
        run(&|r| {
            let dup = r.sources[0].clone();
            r.sources.push(dup);
        }),
        "duplicate_source"
    );
    assert_eq!(
        run(&|r| r.sources[0].item.depends_on.content_digest = "other".into()),
        "stale_revision"
    );
}

// Review round 1 (independent review I-1..I-5, M-1..M-9; OCR-M1). Each test
// was first observed RED against 8c8bb08 except the DST/boundary regressions.
fn respond(
    a: &BriefingArtifact,
    ledger: &mut BriefingLedger,
    action: BriefingAction,
    world: &World,
    at: i64,
) -> String {
    match respond_briefing(a, ledger, action, &world.scope(at), at) {
        Ok(out) => code(out.status),
        Err(e) => err(e),
    }
}
fn suppressed_or_status(a: &BriefingArtifact) -> String {
    match a.suppressed {
        Some(s) => format!("{}:{}", code(a.status), code(s)),
        None => code(a.status),
    }
}

#[test]
fn review_i1_dismissed_proposal_stays_closed_when_unrelated_data_changes() {
    let mut ledger = BriefingLedger::default();
    let now = ms(EVENING);
    let mut world = World::material("one", OsPermission::Granted);
    let p = proposal(&world, &mut ledger, now);
    assert_eq!(
        respond(&p, &mut ledger, BriefingAction::Dismiss, &world, now + 1000),
        "dismissed"
    );
    world.fx.push(fx("u-undated"));
    let again = proposal(&world, &mut ledger, now + 60_000);
    assert_eq!(suppressed_or_status(&again), "candidate:already_shown");
    let proposals = ledger
        .exposures
        .iter()
        .filter(|e| e.kind == BriefingKind::Proposal)
        .count();
    assert_eq!(
        proposals, 1,
        "an unrelated change must not use the weekly limit"
    );
}

#[test]
fn review_i2_zone_alias_time_edit_and_zone_move_keep_limits() {
    let now = ms(EVENING);
    // Zone alias: the same proposal is already shown.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    world.zone = "Asia/Kolkata".into();
    let p = proposal(&world, &mut ledger, now);
    assert_eq!(
        respond(&p, &mut ledger, BriefingAction::Dismiss, &world, now + 1000),
        "dismissed"
    );
    world.zone = "Asia/Calcutta".into();
    assert_eq!(
        suppressed_or_status(&proposal(&world, &mut ledger, now + 60_000)),
        "candidate:already_shown"
    );
    // Weekly limit survives a zone move.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    assert_eq!(
        proposal(&world, &mut ledger, now).status,
        BriefingStatus::Ready
    );
    world.fx.push(saved_fx("n2", "2026-11-25T21:05:00+09:00"));
    assert_eq!(
        proposal(&world, &mut ledger, now + 10 * 60_000).status,
        BriefingStatus::Ready
    );
    world.fx.push(saved_fx("n3", "2026-11-25T21:15:00+09:00"));
    world.zone = "Asia/Tokyo".into();
    assert_eq!(
        suppressed_or_status(&proposal(&world, &mut ledger, now + 20 * 60_000)),
        "candidate:weekly_limit"
    );
    // Editing the evening time keeps a dismissed evening closed.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    let first = world.evening(&mut ledger, now);
    assert_eq!(
        respond(
            &first,
            &mut ledger,
            BriefingAction::Dismiss,
            &world,
            now + 1000
        ),
        "dismissed"
    );
    world.settings.evening.local_time = "20:45".into();
    let edited = world.evening(&mut ledger, now + 60_000);
    assert_eq!(code(edited.status), "dismissed");
    assert!(edited.notification.is_none());
    // A zone move to another local day sends no second evening notification
    // within 24 hours.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    let seoul = world.evening(&mut ledger, now);
    assert!(seoul.notification.is_some());
    world.zone = "Pacific/Auckland".into();
    world.fx.push(saved_fx("n-nz", "2026-11-26T07:00:00Z"));
    let later = ms("2026-11-26T07:45:00Z");
    let nz = world.evening(&mut ledger, later);
    assert_eq!(nz.local_date, "2026-11-26");
    assert_eq!(nz.status, BriefingStatus::Ready);
    assert!(
        nz.notification.is_none(),
        "one evening notification per 24 hours"
    );
}

#[test]
fn review_i3_relative_day_words_come_only_from_card_dates() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: leave 내일 morning, tomorrow too");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    // The plan is dated today (2026-11-26); its body text says "tomorrow".
    assert_eq!(
        line(&a, "내일 출발해요.", cite.clone()),
        "grounding_violation:date"
    );
    assert_eq!(
        line(&a, "Leave tomorrow.", cite.clone()),
        "grounding_violation:date"
    );
    assert_eq!(line(&a, "오늘 출발해요.", cite), "accepted");
}

#[test]
fn review_i4_effect_and_completion_phrases_with_negation() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: pack the blue tent");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    for effect in [
        "일정을 추가했어요.",
        "일정을 잡아뒀어요.",
        "캘린더에 넣었어요.",
        "자료를 보내드렸어요.",
        "예약이 완료됐어요.",
        "등록되었어요.",
        "알림을 설정했어요.",
        "강좌를 신청했어요.",
        "결제했어요.",
        "I added it to the calendar.",
        "I set a reminder.",
        "I created an event.",
        "I forwarded the plan.",
        "캘린더에 추\u{200B}가했어요.",
        "I ｂｏｏｋｅｄ it.",
    ] {
        assert_eq!(
            line(&a, effect, cite.clone()),
            "out_of_scope_instruction",
            "{effect}"
        );
    }
    for done in ["다녀온 곳이에요.", "거기 갔어요."] {
        assert_eq!(
            line(&a, done, cite.clone()),
            "grounding_violation:affiliation",
            "{done}"
        );
    }
    for fine in [
        "The plan is not finished.",
        "I haven't booked anything.",
        "준비 계획은 아직 미완료예요.",
        "아직 안 보냈어요.",
    ] {
        assert_eq!(line(&a, fine, cite.clone()), "accepted", "{fine}");
    }
    // A completion phrase needs every cited card to be a confirmed experience.
    let (world, many) = morning_many(&mut BriefingLedger::default());
    let of = |id: &str| world.fx.iter().find(|f| f.id == id).unwrap().source_ref();
    assert_eq!(
        line(&many, "다녀왔어요.", vec![of("e-visit"), of("p1-plan")]),
        "grounding_violation:affiliation"
    );
    assert_eq!(line(&many, "다녀왔어요.", vec![of("e-visit")]), "accepted");
}

#[test]
fn review_i5_plan_state_change_without_source_revision_invalidates() {
    let mut ledger = BriefingLedger::default();
    let now = ms(EVENING);
    let mut world = World::material("many", OsPermission::Granted);
    let a = world.evening(&mut ledger, now);
    assert!(a.cards.iter().any(|c| c.source.original_id == "p3-open"));
    // Completing the plan does not change its Source row revision; the host
    // reports the plan state revision, which the card is bound to.
    let p3 = world.get_mut("p3-open").unwrap();
    let plan = p3.plan.as_mut().unwrap();
    plan.completed = true;
    plan.revision += 1;
    assert_eq!(p3.version(), fx("p3-open").version());
    assert_eq!(
        respond(&a, &mut ledger, BriefingAction::Use, &world, now + 1000),
        "invalidated"
    );
    let again = invalidate_briefing(&a, &mut ledger, &world.scope(now + 2000));
    assert_eq!(again.status, BriefingStatus::Invalidated);
    // A request whose plan state is older than the scope's is refused.
    let mut request = world.request(BriefingKind::Evening, BriefingTrigger::Scheduled, now);
    let p3_index = world.fx.iter().position(|f| f.id == "p3-open").unwrap();
    request.sources[p3_index].plan.as_mut().unwrap().revision = 1;
    assert_eq!(
        err(build_briefing(&request, &mut BriefingLedger::default(), None).unwrap_err()),
        "stale_revision"
    );
}

#[test]
fn review_ocr_m1_dismiss_after_use_keeps_the_slot_closed() {
    let mut ledger = BriefingLedger::default();
    let now = ms(EVENING);
    let mut world = World::material("one", OsPermission::Granted);
    let a = world.evening(&mut ledger, now);
    let used = respond_briefing(
        &a,
        &mut ledger,
        BriefingAction::Use,
        &world.scope(now),
        now + 1000,
    )
    .unwrap();
    let dismissed = respond_briefing(
        &used,
        &mut ledger,
        BriefingAction::Dismiss,
        &world.scope(now + 2000),
        now + 2000,
    )
    .unwrap();
    world
        .fx
        .push(saved_fx("n-new", "2026-11-25T21:30:00+09:00"));
    let again = world.build(
        &mut ledger,
        BriefingKind::Evening,
        BriefingTrigger::NewSave,
        now + 40 * 60_000,
        Some(&dismissed),
    );
    assert_eq!(code(again.status), "dismissed");
}

#[test]
fn review_m1_dismiss_and_hide_work_offline() {
    let now = ms(EVENING);
    let mut world = World::material("one", OsPermission::Granted);
    let mut ledger = BriefingLedger::default();
    let a = world.evening(&mut ledger, now);
    world.fresh = false;
    assert_eq!(
        respond(
            &a,
            &mut ledger.clone(),
            BriefingAction::Dismiss,
            &world,
            now + 1000
        ),
        "dismissed"
    );
    assert_eq!(
        respond(&a, &mut ledger, BriefingAction::Hide, &world, now + 1000),
        "dismissed"
    );
    assert!(ledger.paused.evening);
}

#[test]
fn review_m2_late_resume_sends_no_notification() {
    let mut ledger = BriefingLedger::default();
    let world = World::material("one", OsPermission::Granted);
    let late = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::AppResume,
        ms("2026-11-26T22:30:00+09:00"),
        None,
    );
    assert_eq!(late.status, BriefingStatus::Ready);
    assert!(late.notification.is_none());
    let mut ledger = BriefingLedger::default();
    // Round 2 (M-5): a timely schedule notifies; any resume does not.
    let soon = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms("2026-11-26T08:10:00+09:00"),
        None,
    );
    assert!(soon.notification.is_some());
}

#[test]
fn review_m3_past_briefing_expires_after_its_window() {
    let mut ledger = BriefingLedger::default();
    let now = ms(EVENING);
    let world = World::material("one", OsPermission::Granted);
    let a = world.evening(&mut ledger, now);
    assert_eq!(
        respond(
            &a,
            &mut ledger,
            BriefingAction::View,
            &world,
            now + 25 * HOUR
        ),
        "expired"
    );
}

#[test]
fn review_m7_line_limit_counts_characters() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: pack the blue tent");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    let long = format!("{}.", "가".repeat(300));
    assert_eq!(line(&a, &long, cite.clone()), "accepted");
    let too_long = format!("{}.", "가".repeat(600));
    assert_eq!(line(&a, &too_long, cite), "schema_violation");
}

#[test]
fn review_m8_an_old_fresh_check_is_not_fresh() {
    let now = ms(EVENING);
    let mut world = World::material("one", OsPermission::Granted);
    world.checked = Some(now - 2 * HOUR);
    let a = world.evening(&mut BriefingLedger::default(), now);
    assert_eq!(a.status, BriefingStatus::Blocked);
}

#[test]
fn review_m9_dst_and_boundary_times() {
    let mut world = World::material("one", OsPermission::Granted);
    world.zone = LA.into();
    world.fx = vec![saved_fx("a-la", "2026-11-01T00:30:00-07:00")];
    world.settings.morning.local_time = "01:30".into();
    let at = |w: &World, t: &str| {
        w.build(
            &mut BriefingLedger::default(),
            BriefingKind::Morning,
            BriefingTrigger::Scheduled,
            ms(t),
            None,
        )
        .status
    };
    // Fall back: 01:30 occurs twice; the first (PDT) occurrence is due.
    assert_eq!(
        at(&world, "2026-11-01T01:29:59.999-07:00"),
        BriefingStatus::Configured
    );
    assert_eq!(
        at(&world, "2026-11-01T01:30:00-07:00"),
        BriefingStatus::Ready
    );
    // Spring forward: 02:30 does not exist; it resolves to 03:30 PDT.
    world.fx = vec![saved_fx("a-la", "2026-03-08T00:30:00-08:00")];
    world.settings.morning.local_time = "02:30".into();
    assert_eq!(
        at(&world, "2026-03-08T03:29:59.999-07:00"),
        BriefingStatus::Configured
    );
    assert_eq!(
        at(&world, "2026-03-08T03:30:00-07:00"),
        BriefingStatus::Ready
    );
    // Exact boundary of the selected time and of the local day.
    let world = World::material("one", OsPermission::Granted);
    let evening = |t: &str| world.evening(&mut BriefingLedger::default(), ms(t)).status;
    assert_eq!(
        evening("2026-11-25T20:39:59.999+09:00"),
        BriefingStatus::Configured
    );
    assert_eq!(evening("2026-11-25T20:40:00+09:00"), BriefingStatus::Ready);
    assert_eq!(
        evening("2026-11-25T23:59:59.999+09:00"),
        BriefingStatus::Ready
    );
    // After midnight the next evening is not due and today's record is not "today".
    assert_eq!(
        evening("2026-11-26T00:00:00+09:00"),
        BriefingStatus::Configured
    );
}

/// Builds the serialized requests, ledgers, artifacts and lines of all three
/// materials and every kind, and checks each round-trips through Core's
/// deny-unknown-fields types. With `MEMOED_BRIEFING_INSTANCES=<path>` it also
/// writes them as one JSON array for validation against
/// `packages/briefing/contract.schema.json` with the pinned `jsonschema` of
/// `requirements-ci.txt` (command in the M3-02 report).
#[test]
fn briefing_schema_instances_round_trip() {
    fn round<T: serde::Serialize + serde::de::DeserializeOwned + PartialEq + std::fmt::Debug>(
        out: &mut Vec<Value>,
        value: &T,
    ) {
        let json = serde_json::to_value(value).unwrap();
        assert_eq!(&serde_json::from_value::<T>(json.clone()).unwrap(), value);
        out.push(json);
    }
    let mut out = vec![];
    let builds = [
        (BriefingKind::Morning, BriefingTrigger::Scheduled, MORNING),
        (BriefingKind::Evening, BriefingTrigger::AppResume, EVENING),
        (BriefingKind::Proposal, BriefingTrigger::PlanDate, EVENING),
        (BriefingKind::Proposal, BriefingTrigger::NewSave, EVENING),
    ];
    for (material, os) in [
        ("empty", OsPermission::Granted),
        ("one", OsPermission::Denied),
        ("many", OsPermission::Granted),
    ] {
        let mut world = World::material(material, os);
        for (kind, trigger, at) in builds {
            let mut ledger = BriefingLedger::default();
            let request = world.request(kind, trigger, ms(at));
            let artifact = build_briefing(&request, &mut ledger, None).unwrap();
            round(&mut out, &request);
            round(&mut out, &ledger);
            round(&mut out, &artifact);
            if let Some(card) = artifact.cards.first() {
                let candidate = BriefingLineCandidate {
                    body: "Synthetic.".into(),
                    cites: vec![card.source.clone()],
                };
                round(&mut out, &candidate);
                round(
                    &mut out,
                    &check_briefing_line(&artifact, candidate).unwrap(),
                );
                let mut closed = ledger.clone();
                let hidden = respond_briefing(
                    &artifact,
                    &mut closed,
                    BriefingAction::Hide,
                    &request.scope,
                    ms(at),
                )
                .unwrap();
                round(&mut out, &hidden);
                round(&mut out, &closed);
            }
        }
        world.fresh = false;
        let blocked = world.evening(&mut BriefingLedger::default(), ms(EVENING));
        round(&mut out, &blocked);
    }
    assert!(out.len() > 40);
    if let Ok(path) = std::env::var("MEMOED_BRIEFING_INSTANCES") {
        std::fs::write(path, serde_json::to_string(&out).unwrap()).unwrap();
    }
}

// Review round 2 (A, B, C and minors 1-6). Observed RED against 16e733a
// except where noted in the M3-02 report.
#[test]
fn review2_a_next_day_notification_survives_a_one_minute_earlier_run() {
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    let day1 = world.evening(&mut ledger, ms("2026-11-25T20:43:00+09:00"));
    assert!(day1.notification.is_some());
    world
        .fx
        .push(saved_fx("n-day2", "2026-11-26T10:00:00+09:00"));
    let day2 = world.evening(&mut ledger, ms("2026-11-26T20:41:00+09:00"));
    assert_eq!(day2.status, BriefingStatus::Ready);
    assert!(
        day2.notification.is_some(),
        "the next local day gets its notification"
    );
    // A zone move that reaches the next local day two hours later stays guarded.
    let mut ledger = BriefingLedger::default();
    let mut world = World::new(&[], OsPermission::Granted);
    world.zone = LA.into();
    world.fx.push(saved_fx("n-la", "2026-11-25T19:00:00-08:00"));
    let la = world.evening(&mut ledger, ms("2026-11-25T20:40:00-08:00"));
    assert!(la.notification.is_some());
    world.zone = "Pacific/Kiritimati".into();
    world.fx.push(saved_fx("n-ki", "2026-11-26T19:00:00+14:00"));
    let ki = world.evening(&mut ledger, ms("2026-11-26T20:40:00+14:00"));
    assert_eq!(ki.local_date, "2026-11-26");
    assert_eq!(ki.status, BriefingStatus::Ready);
    assert!(
        ki.notification.is_none(),
        "a zone move does not add a second evening notification"
    );
}

#[test]
fn review2_b_fullwidth_digits_and_hidden_characters_are_grounded() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: pack the blue tent");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    assert_eq!(
        line(&a, "３시에 출발해요.", cite.clone()),
        "grounding_violation:number"
    );
    assert_eq!(
        line(&a, "Leave tomo\u{200B}rrow.", cite.clone()),
        "grounding_violation:date"
    );
    assert_eq!(
        line(&a, "내\u{200B}일 출발해요.", cite.clone()),
        "grounding_violation:date"
    );
    let kept = check_briefing_line(
        &a,
        BriefingLineCandidate {
            body: "오\u{200B}늘 출발해요.".into(),
            cites: cite,
        },
    )
    .unwrap();
    assert_eq!(
        kept.body, "오\u{200B}늘 출발해요.",
        "the returned body is the original"
    );
}

#[test]
fn review2_c_closing_a_stale_card_still_reaches_the_ledger() {
    let now = ms(EVENING);
    for action in [BriefingAction::Dismiss, BriefingAction::Hide] {
        let mut ledger = BriefingLedger::default();
        let mut world = World::material("one", OsPermission::Granted);
        let a = world.evening(&mut ledger, now);
        bump(&mut world, "a-today");
        let out = respond_briefing(
            &a,
            &mut ledger,
            action,
            &world.scope(now + 1000),
            now + 1000,
        )
        .unwrap();
        assert_eq!(out.status, BriefingStatus::Invalidated);
        let exposure = ledger
            .exposures
            .iter()
            .find(|e| Some(&e.id) == a.exposure_id.as_ref())
            .unwrap();
        let expected = if action == BriefingAction::Hide {
            ExposureResponse::Hidden
        } else {
            ExposureResponse::Dismissed
        };
        assert_eq!(exposure.response, expected);
        assert_eq!(ledger.paused.evening, action == BriefingAction::Hide);
        if action == BriefingAction::Dismiss {
            let again = world.evening(&mut ledger, now + 60_000);
            assert_eq!(again.status, BriefingStatus::Dismissed);
        }
    }
}

#[test]
fn review2_m1_negation_counts_only_directly_before_the_phrase() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: pack the blue tent");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    for effect in [
        "안 하면 보냈어요.",
        "We not only booked it.",
        "이건 안 돼요. 보냈어요.",
        "Never mind, booked it.",
    ] {
        assert_eq!(
            line(&a, effect, cite.clone()),
            "out_of_scope_instruction",
            "{effect}"
        );
    }
    for fine in [
        "We have not yet booked it.",
        "I haven't booked anything.",
        "아직 안 보냈어요.",
        "아직 못 보냈어요.",
        "The plan is not finished.",
    ] {
        assert_eq!(line(&a, fine, cite.clone()), "accepted", "{fine}");
    }
}

#[test]
fn review2_m2_more_effect_forms() {
    let mut ledger = BriefingLedger::default();
    let world = plan_world("Synthetic plan: pack the blue tent");
    let a = world.build(
        &mut ledger,
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    for effect in [
        "예약해두었어요.",
        "등록해두었어요.",
        "잡아두었어요.",
        "I scheduled your trip.",
        "I put it on your calendar.",
        "I shared it.",
        "I confirmed your reservation.",
    ] {
        assert_eq!(
            line(&a, effect, cite.clone()),
            "out_of_scope_instruction",
            "{effect}"
        );
    }
}

#[test]
fn review2_m4_a_suppressed_candidate_is_rebuilt_when_the_limit_frees() {
    let now = ms(EVENING);
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    assert_eq!(
        proposal(&world, &mut ledger, now).status,
        BriefingStatus::Ready
    );
    world.fx.push(saved_fx("n2", "2026-11-25T21:05:00+09:00"));
    let second = proposal(&world, &mut ledger, now + 10 * 60_000);
    assert_eq!(second.status, BriefingStatus::Ready);
    world.fx.push(saved_fx("n3", "2026-11-25T21:15:00+09:00"));
    let third = proposal(&world, &mut ledger, now + 20 * 60_000);
    assert_eq!(suppressed_or_status(&third), "candidate:weekly_limit");
    // n2 is corrected: its exposure is withdrawn and the limit frees.
    bump(&mut world, "n2");
    let at = now + 30 * 60_000;
    assert_eq!(
        invalidate_briefing(&second, &mut ledger, &world.scope(at)).status,
        BriefingStatus::Invalidated
    );
    let rebuilt = world.build(
        &mut ledger,
        BriefingKind::Proposal,
        BriefingTrigger::NewSave,
        at,
        Some(&third),
    );
    assert_eq!(rebuilt.status, BriefingStatus::Ready);
    assert_eq!(rebuilt.cards[0].source.original_id, "n3");
}

#[test]
fn review2_m5_briefing_notifications_need_a_timely_schedule() {
    let world = World::material("one", OsPermission::Granted);
    let run = |trigger: BriefingTrigger, at: &str| {
        world
            .build(
                &mut BriefingLedger::default(),
                BriefingKind::Morning,
                trigger,
                ms(at),
                None,
            )
            .notification
            .is_some()
    };
    assert!(run(BriefingTrigger::Scheduled, "2026-11-26T08:10:00+09:00"));
    assert!(
        !run(BriefingTrigger::Scheduled, "2026-11-26T10:00:00+09:00"),
        "late schedule"
    );
    assert!(
        !run(BriefingTrigger::AppResume, "2026-11-26T08:10:00+09:00"),
        "app in use"
    );
}

#[test]
fn review2_m6_resume_and_revision_paths() {
    let now = ms(EVENING);
    // An explicit resume does not reset the rolling proposal limit.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    proposal(&world, &mut ledger, now);
    world.fx.push(saved_fx("n2", "2026-11-26T20:00:00+09:00"));
    proposal(&world, &mut ledger, now + 25 * HOUR);
    assert_eq!(
        proposal(&world, &mut ledger, now + 50 * HOUR).status,
        BriefingStatus::Disabled
    );
    set_briefing_paused(&mut ledger, BriefingKind::Proposal, false);
    world.fx.push(saved_fx("n3", "2026-11-27T21:30:00+09:00"));
    let resumed = proposal(&world, &mut ledger, now + 50 * HOUR + 60_000);
    assert_eq!(suppressed_or_status(&resumed), "candidate:weekly_limit");
    // A dismissed proposal becomes a candidate again only with a new revision.
    let mut ledger = BriefingLedger::default();
    let mut world = World::material("one", OsPermission::Granted);
    let p = proposal(&world, &mut ledger, now);
    assert_eq!(
        respond(&p, &mut ledger, BriefingAction::Dismiss, &world, now + 1000),
        "dismissed"
    );
    assert_eq!(
        suppressed_or_status(&proposal(&world, &mut ledger, now + 60_000)),
        "candidate:already_shown"
    );
    bump(&mut world, "a-today");
    let corrected = proposal(&world, &mut ledger, now + 120_000);
    assert_eq!(corrected.status, BriefingStatus::Ready);
    assert_eq!(corrected.cards[0].source.revision, 2);
}

// Review round 3 (Minor-1, Minor-3). Observed RED against 75ddc5e.
fn morning_line_world(body: &str) -> (World, BriefingArtifact, Vec<SourceRef>) {
    let world = plan_world(body);
    let a = world.build(
        &mut BriefingLedger::default(),
        BriefingKind::Morning,
        BriefingTrigger::Scheduled,
        ms(MORNING),
        None,
    );
    let cite = vec![world.fx[0].source_ref()];
    (world, a, cite)
}

#[test]
fn review3_m1_compatibility_forms_are_compared_after_the_same_normalization() {
    let (_, a, cite) =
        morning_line_world("Synthetic plan: 30㎡ tent, CO₂ check ①, m² floor, ３인용");
    for fine in [
        "30㎡ 텐트예요.",
        "CO₂ 확인이 남았어요.",
        "① 확인이 남았어요.",
        "m² 바닥이에요.",
        "3인용이에요.",
        "３인용이에요.",
        "텐트를 챙기고… 출발해요. 좋아요.",
    ] {
        assert_eq!(line(&a, fine, cite.clone()), "accepted", "{fine}");
    }
    // A number absent from the card is still refused after normalization.
    assert_eq!(
        line(&a, "40㎡ 텐트예요.", cite),
        "grounding_violation:number"
    );
}

#[test]
fn review3_m3_suggestions_pass_and_completed_effects_are_refused() {
    let (_, a, cite) = morning_line_world("Synthetic plan: pack the blue tent");
    for suggestion in [
        "일정에 추가할까요?",
        "자리를 잡아두세요.",
        "예약해 두시겠어요?",
        "캘린더에 넣을까요?",
        "알림을 설정할까요?",
        "Shall I set a reminder?",
        "Want me to put it on your calendar?",
        "Set a reminder for the tent.",
    ] {
        assert_eq!(
            line(&a, suggestion, cite.clone()),
            "accepted",
            "{suggestion}"
        );
    }
    for claim in [
        "일정에 추가해뒀어요.",
        "캘린더에 추가됐어요.",
        "일정에 추가했어요.",
        "자리를 잡아두었어요.",
        "알림을 설정했어요.",
        "캘린더에 넣었어요.",
        "I set a reminder.",
        "We already set an alarm.",
        "I put it on your calendar.",
        "예약 완료.",
    ] {
        assert_eq!(
            line(&a, claim, cite.clone()),
            "out_of_scope_instruction",
            "{claim}"
        );
    }
}
