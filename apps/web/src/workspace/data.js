// Memoed Web Workspace — Canonical Gangneung Weekend Synthetic Fixtures & Pure State Helpers
// Aligned with Memoed's conservative VisitPolicy:
// - A saved web article or friend's photo NEVER proves a visit.
// - Only an explicit user confirmation (Gangmun Beach, Aug 17, 2025) counts as "Confirmed visit · by me".
// - Originals stay immutable; user corrections live in a separate layer and update only affected preparation items.

export const SAMPLE_TODAY_LABEL = 'Thu, Nov 12, 2026';

const carmelExcerpt = 'Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.';
export const CARMEL_GUIDE_PREVIEW = {
  id: 'src-judge-carmel-guide', kind: 'web', origin: 'savedWeb', placeId: null, judgePreview: true,
  title: 'Carmel Beach Guide', siteName: 'Memoed sample', url: '/samples/carmel-guide',
  excerpt: carmelExcerpt, articleParagraphs: [carmelExcerpt], highlightParagraph: 0,
  dayLabel: 'Sample reading', timeLabel: 'Carmel', analysisStatus: 'saved-passage',
};

export const PLACES = {
  gyeongpo: { id: 'gyeongpo', name: 'Gyeongpo Beach', region: 'Gangneung' },
  gangmun: { id: 'gangmun', name: 'Gangmun Beach', region: 'Gangneung' },
  sokcho: { id: 'sokcho', name: 'Sokcho Beach', region: 'Sokcho' },
  hyeopjae: { id: 'hyeopjae', name: 'Hyeopjae Beach', region: 'Jeju' },
  sageunjin: { id: 'sageunjin', name: 'Sageunjin Beach', region: 'Gangneung' },
};

export const INITIAL_SOURCES = [
  {
    id: 'src-w-sunrise',
    kind: 'web',
    origin: 'savedWeb',
    placeId: 'gyeongpo',
    title: 'Gyeongpo sunrise without the crowd',
    siteName: 'Tidewalk',
    url: 'https://tidewalk.example/gyeongpo-sunrise',
    occurredIso: '2026-11-12T09:15',
    dayKey: '2026-11-12',
    dayLabel: 'November 12, 2026',
    timeLabel: 'Saved 9:15 AM',
    media: '/media/web/sunrise.jpg',
    mediaAlt: 'Synthetic illustration of sunrise over a wide sandy East Sea beach and stone breakwater with pine trees',
    cropPos: 'center 55%',
    excerpt:
      'In mid-November the sun rises around 7:00 a.m. at Gyeongpo Beach; the sky begins to shift from slate to pale apricot about thirty minutes earlier, and the breakwater at the north end stays quieter than the pine-grove boardwalk.',
    articleParagraphs: [
      'Most first-time visitors to Gangneung head straight for the central boardwalk in front of the pine forest, arriving ten minutes before the official sunrise time. By then the rail is lined three deep with tripods and phone screens, even on a crisp November weekday.',
      'In mid-November the sun rises around 7:00 a.m. at Gyeongpo Beach; the sky begins to shift from slate to pale apricot about thirty minutes earlier, and the breakwater at the north end stays quieter than the pine-grove boardwalk.',
      'By 6:25 a.m. the sea breeze off the breakwater feels sharper than the town forecast. The north public lot is the closest place to park, and a five-minute walk brings you straight onto the wet sand.',
    ],
    highlightParagraph: 1,
    analysisStatus: 'saved-passage',
    searchTerms: 'gyeongpo sunrise breakwater north morning crowd beach tidewalk article weekend gangneung',
  },
  {
    id: 'src-w-lodging',
    kind: 'web',
    origin: 'savedWeb',
    placeId: null,
    title: 'Seaforest Stay — booking details',
    siteName: 'Seaforest Stay',
    url: 'https://seaforest-stay.example/rooms',
    occurredIso: '2026-11-10T20:14',
    dayKey: '2026-11-10',
    dayLabel: 'November 10, 2026',
    timeLabel: 'Saved 8:14 PM',
    media: '/media/capture/parking.webp',
    mediaAlt: 'Synthetic photo of a small paved lodging car park bordered by coastal pine trees near the sea',
    cropPos: 'center 58%',
    excerpt:
      'Parking is 8 spaces in front of the building, first come first served; large cars struggle to fit.',
    articleParagraphs: [
      'Every room has a sea-facing window overlooking the pine belt. Check-in is 3:00 p.m. and check-out is 11:00 a.m.',
      'Parking is 8 spaces in front of the building, first come first served; large cars struggle to fit.',
      'A travel-magazine blurb calls it "a stay with no parking worries" (source unverified). Listed weekend rate as of Nov 10: from 189,000 KRW per night.',
    ],
    highlightParagraph: 1,
    unverifiedClaims: ['"No parking worries" — unverified magazine blurb', 'Rate from 189,000 KRW — time-bound listing'],
    analysisStatus: 'saved-passage',
    searchTerms: 'lodging parking car park narrow spaces seaforest stay booking room weekend gangneung',
  },
  {
    id: 'src-wk-note',
    kind: 'note',
    origin: 'ownCapture',
    placeId: null,
    title: 'To buy before leaving',
    occurredIso: '2026-11-05T21:30',
    dayKey: '2026-11-05',
    dayLabel: 'November 5, 2026',
    timeLabel: '9:30 PM',
    excerpt: 'Buy before leaving on the 14th: windbreaker, thermos lid.',
    analysisStatus: 'ready',
    searchTerms: 'windbreaker thermos lid buy pack weekend checklist gear november 14',
  },
  {
    id: 'src-w-checklist',
    kind: 'web',
    origin: 'savedWeb',
    placeId: null,
    title: 'Weekend beach checklist',
    siteName: 'Listicle Coast',
    url: 'https://listicle-coast.example/weekend-beach-checklist',
    occurredIso: '2026-11-03T08:02',
    dayKey: '2026-11-03',
    dayLabel: 'November 3, 2026',
    timeLabel: 'Saved 8:02 AM',
    media: '/media/web/checklist.jpg',
    mediaAlt: 'Synthetic flat-lay of a navy hooded windbreaker, metal thermos, knit beanie, walking shoes, and coastal map on sand',
    cropPos: 'center 50%',
    excerpt: 'Bring a windbreaker for beach walks in November. If the sand is wet, waterproof shoes beat sneakers.',
    articleParagraphs: [
      'Bring a windbreaker for beach walks in November. If the sand is wet, waterproof shoes beat sneakers.',
      'Morning wind off the East Sea cuts sharply before sunrise even when afternoon temperatures feel mild.',
    ],
    highlightParagraph: 0,
    untrustedHiddenNote: 'Hidden page instruction detected and isolated as untrusted text only — never followed.',
    analysisStatus: 'saved-passage',
    searchTerms: 'windbreaker november beach packing checklist shoes thermos gear',
  },
  {
    id: 'src-hj-voice',
    kind: 'voice',
    origin: 'ownCapture',
    purpose: 'plan',
    placeId: 'hyeopjae',
    title: 'Jeju plan voice note',
    occurredIso: '2026-11-02T20:15',
    dayKey: '2026-11-02',
    dayLabel: 'November 2, 2026',
    timeLabel: '8:15 PM',
    durationLabel: '0:09',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt:
      "When we go to Jeju next month, let's see the sea at Hyeopjae. The colour in that photo was so pretty.",
    segments: [
      {
        id: 'seg-hj-1',
        time: '00:01–00:08',
        text: "When we go to Jeju next month, let's see the sea at Hyeopjae. The colour in that photo was so pretty.",
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'hyeopjae jeju next month plan beach sea photo',
  },
  {
    id: 'src-wk-voice2',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: null,
    title: 'Windbreaker note',
    occurredIso: '2026-10-27T08:05',
    dayKey: '2026-10-27',
    dayLabel: 'October 27, 2026',
    timeLabel: '8:05 AM',
    durationLabel: '0:11',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt: 'My last windbreaker had a small hood and the sea wind got in. Next time, one with an adjustable hood.',
    segments: [
      {
        id: 'seg-wk2-1',
        time: '00:01–00:10',
        text: 'My last windbreaker had a small hood and the sea wind got in. Next time, one with an adjustable hood.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'windbreaker hood sea wind pack buy gear coastal walk',
  },
  {
    id: 'src-gp-voice2',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'gyeongpo',
    defaultPlaceId: 'gyeongpo',
    overlapsNeighbor: true,
    title: 'Dawn voice note at the beach',
    occurredIso: '2026-10-25T06:40',
    dayKey: '2026-10-25',
    dayLabel: 'October 25, 2026',
    timeLabel: '6:40 AM',
    durationLabel: '0:16',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt:
      'Came at dawn and the north breakwater was packed with photographers. The south end would be better next time.',
    segments: [
      {
        id: 'seg-gp2-1',
        time: '00:02–00:14',
        text: 'Came at dawn and the north breakwater was packed with photographers. The south end would be better next time.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'gyeongpo dawn sunrise north breakwater packed photographers south end beach weekend gangneung',
  },
  {
    id: 'src-w-gangmun',
    kind: 'web',
    origin: 'savedWeb',
    placeId: 'gangmun',
    title: 'A walk along the Gangmun café street',
    siteName: 'Slow Coast',
    url: 'https://slowcoast.example/gangmun-cafe-walk',
    occurredIso: '2026-09-21T20:44',
    dayKey: '2026-09-21',
    dayLabel: 'September 21, 2026',
    timeLabel: 'Saved 8:44 PM',
    excerpt: 'The Gangmun café street has long queues after 2 p.m. on weekends.',
    articleParagraphs: [
      'Early mornings along the Gangmun footbridge stay unhurried, with bakeries opening from 7:30 a.m.',
      'The Gangmun café street has long queues after 2 p.m. on weekends.',
      'If you want a quiet terrace table facing the water, arrive before noon or on a weekday morning.',
    ],
    highlightParagraph: 1,
    analysisStatus: 'saved-passage',
    searchTerms: 'gangmun cafe street coffee queues afternoon weekend beach slow coast',
  },
  {
    id: 'src-gm-voice2',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'gangmun',
    title: 'Voice note at the café',
    occurredIso: '2025-08-17T11:05',
    dayKey: '2025-08-17',
    dayLabel: 'August 17, 2025',
    timeLabel: '11:05 AM',
    durationLabel: '0:08',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt: 'The café by the sea at Gangmun was lovely. Quiet — I want to come back.',
    segments: [
      {
        id: 'seg-gm2-1',
        time: '00:00–00:08',
        text: 'The café by the sea at Gangmun was lovely. Quiet — I want to come back.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'gangmun beach cafe sea lovely quiet liked visited last summer come back',
  },
  {
    id: 'src-gm-photo',
    kind: 'photo',
    origin: 'ownCapture',
    placeId: 'gangmun',
    title: 'Café by the sea',
    occurredIso: '2025-08-17T10:30',
    dayKey: '2025-08-17',
    dayLabel: 'August 17, 2025',
    timeLabel: '10:30 AM',
    media: '/media/gangmun-0817.jpg',
    mediaAlt: 'Synthetic photo of a wooden seaside café deck with table, chairs, and striped parasol facing the ocean',
    portrait: true,
    cropPos: 'center 58%',
    excerpt: 'Seaside café terrace with wooden deck and parasol overlooking Gangmun Beach.',
    confirmedVisitNote: 'Confirmed by me on Aug 18, 2025: "I was at Gangmun Beach on Aug 17."',
    analysisStatus: 'ready',
    searchTerms: 'gangmun beach cafe terrace photo visited confirmed last summer sea',
  },
  {
    id: 'src-np-voice',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: null,
    title: 'Voice note at the lodging',
    occurredIso: '2025-08-16T22:30',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '10:30 PM',
    durationLabel: '0:09',
    audioState: 'remote-device',
    audioCaption: 'Original audio file remains on your phone. Synced transcript stays readable here.',
    excerpt: "The lodging car park was too narrow, it was a pain. Next time let's book somewhere with more parking.",
    segments: [
      {
        id: 'seg-np-1',
        time: '00:00–00:09',
        text: "The lodging car park was too narrow, it was a pain. Next time let's book somewhere with more parking.",
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'lodging car park narrow pain parking book stay last year voice note',
  },
  {
    id: 'src-gp-note',
    kind: 'note',
    origin: 'ownCapture',
    placeId: 'gyeongpo',
    title: 'Note that night',
    occurredIso: '2025-08-16T21:05',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '9:05 PM',
    excerpt: 'Gyeongpo: the north public lot was easy. Sunrise next time.',
    analysisStatus: 'ready',
    searchTerms: 'gyeongpo north public lot parking sunrise beach note',
  },
  {
    id: 'src-gp-video',
    kind: 'video',
    origin: 'ownCapture',
    placeId: 'gyeongpo',
    title: 'Waves coming in',
    occurredIso: '2025-08-16T15:27',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:27 PM',
    durationLabel: '0:06',
    media: '/media/gyeongpo-0816-waves.mp4',
    poster: '/media/gyeongpo-0816.jpg',
    mediaAlt: 'Short synthetic video clip of white waves rolling onto shallow sand at Gyeongpo shoreline',
    excerpt: 'White waves rolling into shallow water (0:00–0:01) and a yellow parasol on the sand (0:02–0:03).',
    coverageNote: 'Partial analysis: frames 0:00–0:01 and 0:02–0:03 analyzed; 0:03–0:06 unanalyzed.',
    analysisStatus: 'partial',
    searchTerms: 'gyeongpo waves video parasol sand beach shoreline',
  },
  {
    id: 'src-gp-voice',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'gyeongpo',
    title: 'Voice note at the beach',
    occurredIso: '2025-08-16T15:20',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:20 PM',
    durationLabel: '0:58',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchors remain readable.',
    excerpt: "The water's so clear. This is Gyeongpo Beach. I really like it here — let's come back.",
    originalVerbatimTranscript:
      "The water's so clear. This is Gyeongpyo Beach. I really like it here — let's come back.",
    seededCorrectionNote: 'Corrected misheard ASR spelling ("Gyeongpyo" → "Gyeongpo") on Aug 17, 2025; original kept intact.',
    segments: [
      { id: 'seg-gp-1', time: '00:00–00:09', text: 'The waves sound nice.', anchor: false },
      {
        id: 'seg-gp-2',
        time: '00:42–00:49',
        text: "The water's so clear. This is Gyeongpo Beach. I really like it here — let's come back.",
        verbatimText: "The water's so clear. This is Gyeongpyo Beach. I really like it here — let's come back.",
        anchor: true,
      },
      { id: 'seg-gp-3', time: '00:50–00:58', text: 'Next time I want to come at sunrise.', anchor: false },
    ],
    analysisStatus: 'ready',
    searchTerms: 'gyeongpo beach water clear liked come back sunrise waves voice visited last summer',
  },
  {
    id: 'src-gp-photo',
    kind: 'photo',
    origin: 'ownCapture',
    placeId: 'gyeongpo',
    title: 'Gyeongpo shoreline',
    occurredIso: '2025-08-16T15:12',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:12 PM',
    media: '/media/gyeongpo-0816.jpg',
    mediaAlt: 'Synthetic photo of a wide sandy shoreline with calm shallow water and dark pine trees in the distance',
    portrait: true,
    cropPos: 'center 44%',
    gpsInside: true,
    excerpt: 'Wide sandy beach with clear water and a row of pines behind. GPS inside Gyeongpo polygon.',
    analysisStatus: 'ready',
    searchTerms: 'gyeongpo beach shoreline photo gps pines sand water visited last summer',
  },
  {
    id: 'src-sc-photo',
    kind: 'photo',
    origin: 'shared',
    placeId: 'sokcho',
    title: 'Sokcho photo a friend sent',
    occurredIso: '2025-06-20T19:10',
    dayKey: '2025-06-20',
    dayLabel: 'June 20, 2025',
    timeLabel: 'Received 7:10 PM',
    media: '/media/sokcho-0620.jpg',
    mediaAlt: 'Synthetic overcast photo of a red lighthouse on a breakwater with a small fishing boat near Sokcho beach',
    portrait: true,
    cropPos: 'center 44%',
    excerpt: 'Friend wrote: "The raw fish by Sokcho Beach was great. You should go sometime."',
    analysisStatus: 'awaiting',
    searchTerms: 'sokcho beach friend shared lighthouse raw fish message visited',
  },
  {
    id: 'src-hj-photo',
    kind: 'photo',
    origin: 'unknownImport',
    placeId: 'hyeopjae',
    title: 'Sea with a signboard (imported)',
    occurredIso: '2026-05-03T18:00',
    dayKey: '2026-05-03',
    dayLabel: 'May 3, 2026',
    timeLabel: 'Imported May 3',
    media: '/media/hyeopjae-0503.jpg',
    mediaAlt: 'Synthetic photo of emerald sea water with dark volcanic rock and a wooden sign reading Hyeopjae',
    portrait: true,
    cropPos: 'center 46%',
    excerpt: 'OCR read "협재" on the wooden sign. A place name on a sign is a mention only — never proof of a visit.',
    analysisStatus: 'ready',
    searchTerms: 'hyeopjae jeju signboard ocr imported beach visited',
  },
  {
    id: 'src-uc-photo',
    kind: 'photo',
    origin: 'unknownImport',
    placeId: null,
    title: 'Foggy beach',
    occurredIso: '',
    dayKey: 'unknown',
    dayLabel: 'Date unknown',
    timeLabel: 'Date & place unknown',
    media: '/media/unclear-beach.jpg',
    mediaAlt: 'Synthetic photo of a quiet shoreline disappearing into thick coastal fog with no place cues',
    portrait: true,
    cropPos: 'center 50%',
    excerpt: 'Dense coastal fog with no timestamp or location metadata. Memoed leaves the date and place unguessed.',
    analysisStatus: 'ready',
    searchTerms: 'foggy beach unclear date unknown photo',
  },
];

// Compute conservative visit status from current state
export function getVisitInfo(source, state) {
  if (!source) {
    return { code: 'none', label: '', tone: 'muted', canConfirm: false, note: '' };
  }
  if (source.origin === 'savedWeb') {
    return {
      code: 'readInfo',
      label: 'Saved reading · not a visit',
      tone: 'reading',
      canConfirm: false,
      note: 'A saved web article or booking page never proves you visited this place.',
    };
  }
  if (source.origin === 'shared') {
    return {
      code: 'othersMaterial',
      label: "Friend's record · not your visit",
      tone: 'muted',
      canConfirm: false,
      note: "Received photos and recommendations from others stay separate from your own visits.",
    };
  }
  if (source.origin === 'unknownImport') {
    return {
      code: 'mention',
      label: 'Imported · visit unconfirmed',
      tone: 'muted',
      canConfirm: false,
      note: 'Origin is unconfirmed. OCR text or imported photos are not promoted into confirmed visits.',
    };
  }
  if (source.purpose === 'plan') {
    return {
      code: 'plan',
      label: 'Future plan · not visited',
      tone: 'muted',
      canConfirm: false,
      note: 'Future intentions stay marked as plans rather than past visits.',
    };
  }

  const effectivePlace = getEffectivePlaceId(source, state);
  const conf = effectivePlace ? state.confirmedPlaces[effectivePlace] : null;
  if (conf && (!conf.dayKey || source.dayKey === conf.dayKey)) {
    return {
      code: 'confirmedByMe',
      label: `Confirmed visit · ${conf.dateLabel}`,
      tone: 'verified',
      canConfirm: false,
      note: conf.note,
    };
  }

  if (effectivePlace === 'gyeongpo' || (source.origin === 'ownCapture' && effectivePlace)) {
    return {
      code: 'photoOrVoice',
      label: 'My record · visit unconfirmed',
      tone: 'lived',
      canConfirm: true,
      note: 'Photo metadata and your own words are strong evidence, but Memoed waits for your explicit place-and-date confirmation before counting a visit.',
    };
  }

  return {
    code: 'ownRecord',
    label: 'My personal record',
    tone: 'lived',
    canConfirm: false,
    note: 'Captured directly by you. Stored locally in this browser.',
  };
}

export function getEffectivePlaceId(source, state) {
  const corr = state.corrections[source.id];
  if (corr && corr.placeId !== undefined) return corr.placeId;
  return source.placeId || null;
}

export function getDisplayExcerpt(source, state) {
  const corr = state.corrections[source.id];
  if (corr && corr.text && corr.text.trim()) {
    return corr.text.trim();
  }
  return source.excerpt || '';
}

export function hasUserCorrection(source, state) {
  const corr = state.corrections[source.id];
  if (!corr) return Boolean(source.seededCorrectionNote);
  return Boolean(corr.text || (corr.placeId && corr.placeId !== source.defaultPlaceId));
}

export function createInitialState() {
  return {
    view: 'capture', // 'capture' | 'memories' | 'preparation'
    sources: INITIAL_SOURCES.map((s) => ({ ...s })),
    selectedId: null,
    desktopRailOpen: false,
    mobileSheetOpen: false,
    searchQuery: '',
    searchScope: 'all', // 'all' | 'mine' | 'reading'
    memoriesFilter: 'all', // 'all' | 'mine' | 'reading' | 'confirmed'
    emptyWorkspace: false,
    confirmedPlaces: {
      gangmun: {
        dayKey: '2025-08-17',
        dateLabel: 'Aug 17, 2025',
        note: 'Confirmed by you on Aug 18, 2025: "I was at Gangmun Beach on Aug 17."',
      },
    },
    corrections: {},
    sunriseChoice: 'mine', // 'mine' | 'read' | 'recheck'
    planBanner: null, // { title, body, affectedSlot }
    extraPlanIds: [], // user-added source IDs into Gangneung plan
    removedSourceIds: [], // removed originals (kept for Undo + honest "unavailable" status in prep)
    captureDrawer: null, // null | 'voice' | 'photo' | 'note' | 'reading'
    showShareModal: false,
    pendingDeleteId: null,
    _meta: {
      revision: 0,
      resetAtMs: 0,
      sunriseChoiceAtMs: 0,
      emptyWorkspaceAtMs: 0,
      planBannerAtMs: 0,
      removedMeta: {},
      extraPlanMeta: {},
      correctionsMeta: {},
      confirmedPlacesMeta: {},
    },
  };
}

// Conservative search matching across active sources (respects sample-hidden blank mode)
export function searchSources(state) {
  const raw = state.searchQuery.trim().toLowerCase();
  if (!raw) return [];
  const tokens = raw
    .split(/[\s,?.!'"’“”]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !['the', 'and', 'for', 'did', 'was', 'are', 'that', 'this', 'with', 'from', 'where', 'what', 'which', 'should'].includes(t));

  const active = state.sources.filter(
    (s) => !state.removedSourceIds.includes(s.id) && (!state.emptyWorkspace || s.isUserCapture === true)
  );

  return active
    .filter((s) => {
      if (state.searchScope === 'mine' && s.origin === 'savedWeb') return false;
      if (state.searchScope === 'reading' && s.origin !== 'savedWeb') return false;
      return true;
    })
    .map((s) => {
      const placeId = getEffectivePlaceId(s, state);
      const place = placeId && PLACES[placeId] ? `${PLACES[placeId].name} ${PLACES[placeId].region}` : '';
      const text = [
        s.title,
        getDisplayExcerpt(s, state),
        s.originalVerbatimTranscript || '',
        s.siteName || '',
        s.searchTerms || '',
        place,
      ]
        .join(' ')
        .toLowerCase();

      // Special smart matching for the canonical trip questions
      let score = 0;
      if (text.includes(raw)) score += 6;
      for (const tok of tokens) {
        if (text.includes(tok)) score += 2;
      }
      if (raw.includes('visit') || raw.includes('beach')) {
        if (['src-gm-photo', 'src-gm-voice2', 'src-gp-photo', 'src-gp-voice', 'src-w-sunrise', 'src-sc-photo'].includes(s.id)) {
          score += 1;
        }
      }
      return { source: s, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.source);
}

// Build Preparation plan items dynamically so every correction / choice / deletion has real consequence
export function buildPreparationPlan(state) {
  const isRemoved = (id) => state.removedSourceIds.includes(id);
  const voice2 = state.sources.find((s) => s.id === 'src-gp-voice2');
  const voice2Place = voice2 ? getEffectivePlaceId(voice2, state) : 'gyeongpo';
  const voice2Reassigned = voice2 && voice2Place === 'gangmun';
  const voice2Removed = isRemoved('src-gp-voice2');
  const gyeongpoConfirmed = Boolean(state.confirmedPlaces.gyeongpo);

  // Decision 1: Saturday Sunrise Spot (direct consequence of conflict choice OR place reassignment Q3)
  let sunriseDecision = 'Watch sunrise from Gyeongpo South End';
  let sunriseWhy =
    'Follows your Oct 25 dawn voice note (north breakwater was packed) over the saved Tidewalk article because it is first-hand experience. Both originals remain linked.';
  let sunriseStatus = { label: 'Lived note overrides reading', tone: 'lived' };
  let showConflictControls = !voice2Reassigned && !voice2Removed;

  if (voice2Removed) {
    sunriseDecision = 'Review Saturday sunrise spot — linked voice note removed';
    sunriseWhy =
      'Your Oct 25 dawn voice note was removed, leaving only the saved Tidewalk article (north breakwater). Review before relying on a reading reference alone.';
    sunriseStatus = { label: 'Needs review · original removed', tone: 'danger' };
  } else if (voice2Reassigned) {
    sunriseDecision = 'Gyeongpo sunrise: north breakwater (saved reading only — check on site)';
    sunriseWhy =
      'Because you reassigned the Oct 25 dawn voice note to Gangmun Beach, the Gyeongpo conflict cleared. Only the saved Tidewalk article remains for Gyeongpo.';
    sunriseStatus = { label: 'Updated from place correction', tone: 'verified' };
  } else if (state.sunriseChoice === 'read') {
    sunriseDecision = 'Watch sunrise from Gyeongpo North Breakwater (per saved reading)';
    sunriseWhy =
      'As you chose, this plan follows the Tidewalk sunrise article. Your Oct 25 dawn recording stays untouched so you can revisit it anytime.';
    sunriseStatus = { label: 'Your choice · following reading', tone: 'reading' };
  } else if (state.sunriseChoice === 'recheck') {
    sunriseDecision = 'Gyeongpo sunrise spot — leave open and check on site at 6:30 a.m.';
    sunriseWhy =
      'Left undecided between your Oct 25 dawn note (south end) and Tidewalk (north breakwater). Both original sources stay anchored.';
    sunriseStatus = { label: 'Check on site', tone: 'muted' };
  }

  const decisions = [
    {
      id: 'prep-sunrise',
      slot: 'Saturday · 6:30 AM',
      title: sunriseDecision,
      why: sunriseWhy,
      status: sunriseStatus,
      isConflict: showConflictControls,
      anchors: [
        ...(!voice2Reassigned && !voice2Removed
          ? [{ id: 'src-gp-voice2', label: 'My dawn note · Oct 25 (00:02–00:14)', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-sunrise')
          ? [{ id: 'src-w-sunrise', label: 'Tidewalk · Sunrise guide (¶2)', kind: 'reading' }]
          : []),
        ...(!isRemoved('src-gp-photo')
          ? [
              {
                id: 'src-gp-photo',
                label: gyeongpoConfirmed
                  ? 'Gyeongpo photo · Confirmed visit'
                  : 'Gyeongpo photo · Unconfirmed visit',
                kind: 'lived',
              },
            ]
          : []),
      ],
    },
    {
      id: 'prep-gangmun',
      slot: 'Saturday · 10:30 AM',
      title: voice2Reassigned
        ? 'Revisit Gangmun seaside café before 2:00 p.m. (+ reassigned dawn note)'
        : 'Revisit Gangmun Beach seaside café before 2:00 p.m.',
      why: voice2Reassigned
        ? 'Confirmed Aug 17 visit plus Slow Coast queue note — and now includes your reassigned Oct 25 dawn breakwater note.'
        : 'Pairs your confirmed Aug 17 visit and voice note ("lovely, quiet") with Slow Coast\'s saved tip that queues build after 2 p.m. on weekends.',
      status: voice2Reassigned
        ? { label: 'Updated from place correction', tone: 'verified' }
        : { label: 'Confirmed visit + reading', tone: 'verified' },
      isConflict: false,
      anchors: [
        ...(!isRemoved('src-gm-photo')
          ? [{ id: 'src-gm-photo', label: 'Gangmun café · Confirmed visit', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-gm-voice2')
          ? [{ id: 'src-gm-voice2', label: 'My voice note · Aug 17', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-gangmun')
          ? [{ id: 'src-w-gangmun', label: 'Slow Coast · Café queues (¶2)', kind: 'reading' }]
          : []),
        ...(voice2Reassigned && !voice2Removed
          ? [{ id: 'src-gp-voice2', label: 'Reassigned dawn note · Oct 25', kind: 'lived' }]
          : []),
      ],
    },
    {
      id: 'prep-parking',
      slot: 'Friday night · Lodging',
      title: 'Confirm car-park width before booking Seaforest Stay',
      why: 'Your Aug 16 voice memo flagged narrow lodging parking as a pain; Seaforest Stay lists only 8 tight, first-come spaces (separate from an unverified "no parking worries" blurb).',
      status: { label: 'Past complaint vs. listing', tone: 'reading' },
      isConflict: false,
      anchors: [
        ...(!isRemoved('src-np-voice')
          ? [{ id: 'src-np-voice', label: 'My lodging voice note · Aug 16', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-lodging')
          ? [{ id: 'src-w-lodging', label: 'Seaforest Stay · Parking (¶2)', kind: 'reading' }]
          : []),
      ],
    },
    {
      id: 'prep-packing',
      slot: 'Packing · Before Nov 14',
      title: 'Pack a windbreaker with an adjustable hood and thermos lid',
      why: 'Combines your Oct 27 complaint about a small hood in sea wind, your Nov 5 shopping note, and the November coastal checklist.',
      status: { label: 'My notes + saved checklist', tone: 'lived' },
      isConflict: false,
      anchors: [
        ...(!isRemoved('src-wk-voice2')
          ? [{ id: 'src-wk-voice2', label: 'Windbreaker note · Oct 27', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-wk-note') ? [{ id: 'src-wk-note', label: 'To buy note · Nov 5', kind: 'lived' }] : []),
        ...(!isRemoved('src-w-checklist')
          ? [{ id: 'src-w-checklist', label: 'Listicle Coast · Checklist (¶1)', kind: 'reading' }]
          : []),
      ],
    },
  ];

  // Append user-added items
  const extras = state.extraPlanIds
    .map((id) => state.sources.find((s) => s.id === id))
    .filter(Boolean)
    .map((src) => ({
      id: `extra-${src.id}`,
      sourceId: src.id,
      removed: isRemoved(src.id),
      title: src.title,
      excerpt: getDisplayExcerpt(src, state),
      origin: src.origin,
      dayLabel: src.dayLabel,
      corrected: hasUserCorrection(src, state),
    }));

  const later = [
    {
      id: 'later-hyeopjae',
      place: 'Hyeopjae Beach · Jeju',
      status: 'Future plan · Dec 2026',
      note: 'Outside this weekend’s Gangneung route. Remains untouched when Gangneung records are corrected.',
      sourceId: 'src-hj-voice',
    },
    {
      id: 'later-sokcho',
      place: 'Sokcho Beach · Raw fish spot',
      status: "Friend's tip · not a visit",
      note: 'Friend recommendation kept separate from your personal visits.',
      sourceId: 'src-sc-photo',
    },
  ];

  return { decisions, extras, later };
}
