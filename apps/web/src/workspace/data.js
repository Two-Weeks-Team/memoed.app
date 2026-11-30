// Memoed Web Workspace — Canonical "Carmel this weekend" Synthetic Fixtures & Pure State Helpers
// Aligned with Memoed's conservative VisitPolicy:
// - A saved web article or friend's photo NEVER proves a visit.
// - Only an explicit user confirmation (Carmel River State Beach, Aug 17, 2025) counts as "Confirmed visit · by me".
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
  carmel: { id: 'carmel', name: 'Carmel Beach', region: 'Carmel-by-the-Sea' },
  carmelriver: { id: 'carmelriver', name: 'Carmel River State Beach', region: 'Carmel' },
  monterey: { id: 'monterey', name: 'Monterey Harbor', region: 'Monterey' },
  pfeiffer: { id: 'pfeiffer', name: 'Pfeiffer Beach', region: 'Big Sur' },
  asilomar: { id: 'asilomar', name: 'Asilomar State Beach', region: 'Pacific Grove' },
};

export const INITIAL_SOURCES = [
  {
    id: 'src-w-carmel-guide',
    kind: 'web',
    origin: 'savedWeb',
    placeId: 'carmel',
    title: 'Carmel Beach Guide',
    siteName: 'Coastal Guide',
    url: 'https://coastalguide.example/carmel-beach-guide',
    occurredIso: '2026-11-12T09:15',
    dayKey: '2026-11-12',
    dayLabel: 'November 12, 2026',
    timeLabel: 'Saved 9:15 AM',
    media: '/assets/images/carmel-beach-dawn.webp',
    mediaAlt: 'Carmel Beach at first light: soft surf on white sand below a rocky point with wind-shaped cypress trees',
    cropPos: 'center 55%',
    excerpt: 'Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.',
    articleParagraphs: [
      'Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.',
      'Most visitors arrive at the foot of Ocean Avenue. At first light, the north end by the stairs is the classic spot for photographers.',
      'Parking on Scenic Road is limited to a few hours and fills early on weekends. The small lot at the end of Ocean Avenue is the closest place to park.',
    ],
    highlightParagraph: 0,
    analysisStatus: 'saved-passage',
    searchTerms: 'carmel beach guide scenic road white sand cove morning walks north end stairs photographers dawn coastal guide article weekend',
  },
  {
    id: 'src-w-inn',
    kind: 'web',
    origin: 'savedWeb',
    placeId: null,
    title: 'Cypress Lane Inn — booking details',
    siteName: 'Cypress Lane Inn',
    url: 'https://cypresslane-inn.example/rooms',
    occurredIso: '2026-11-10T20:14',
    dayKey: '2026-11-10',
    dayLabel: 'November 10, 2026',
    timeLabel: 'Saved 8:14 PM',
    media: '/assets/images/cypress-inn-parking.webp',
    mediaAlt: 'Gravel parking spaces in front of a shingled inn with flower boxes, cypress trees, and morning fog',
    cropPos: 'center 60%',
    excerpt: 'Parking is 8 spaces in front of the building, first come, first served; large cars struggle to fit.',
    articleParagraphs: [
      'Every room has a window toward the cypress belt. Check-in is 3:00 p.m. and check-out is 11:00 a.m.',
      'Parking is 8 spaces in front of the building, first come, first served; large cars struggle to fit.',
      'A travel-magazine blurb calls it "a stay with no parking worries" (source unverified). Listed weekend rate as of Nov 10: from $289 per night.',
    ],
    highlightParagraph: 1,
    unverifiedClaims: ['"No parking worries" — unverified magazine blurb', 'Rate from $289 — time-bound listing'],
    analysisStatus: 'saved-passage',
    searchTerms: 'inn lodging hotel parking car park spaces cypress lane booking room weekend carmel',
  },
  {
    id: 'src-pk-note',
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
    id: 'src-cb-tidepools',
    kind: 'note',
    origin: 'ownCapture',
    placeId: 'carmel',
    title: 'South end reminder',
    occurredIso: '2026-11-09T07:40',
    dayKey: '2026-11-09',
    dayLabel: 'November 9, 2026',
    timeLabel: '7:40 AM',
    excerpt: 'Try the south end after the point, past the tide pools.',
    analysisStatus: 'ready',
    searchTerms: 'carmel beach south end point tide pools dawn reminder note weekend',
  },
  {
    id: 'src-w-checklist',
    kind: 'web',
    origin: 'savedWeb',
    placeId: null,
    title: 'Weekend beach checklist',
    siteName: 'Coastal Guide',
    url: 'https://coastalguide.example/weekend-beach-checklist',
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
      'Morning fog off the Pacific feels sharply colder before the sun burns through, even when afternoons are mild.',
    ],
    highlightParagraph: 0,
    untrustedHiddenNote: 'Hidden page instruction detected and isolated as untrusted text only — never followed.',
    analysisStatus: 'saved-passage',
    searchTerms: 'windbreaker november beach packing checklist shoes thermos gear fog',
  },
  {
    id: 'src-pf-voice',
    kind: 'voice',
    origin: 'ownCapture',
    purpose: 'plan',
    placeId: 'pfeiffer',
    title: 'Big Sur plan voice note',
    occurredIso: '2026-11-02T20:15',
    dayKey: '2026-11-02',
    dayLabel: 'November 2, 2026',
    timeLabel: '8:15 PM',
    durationLabel: '0:09',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt: "When we drive down to Big Sur next month, let's see Pfeiffer Beach. The sand in that photo looked purple.",
    segments: [
      {
        id: 'seg-pf-1',
        time: '00:01–00:08',
        text: "When we drive down to Big Sur next month, let's see Pfeiffer Beach. The sand in that photo looked purple.",
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'pfeiffer beach big sur next month plan drive sand photo',
  },
  {
    id: 'src-pk-voice',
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
        id: 'seg-pk-1',
        time: '00:01–00:10',
        text: 'My last windbreaker had a small hood and the sea wind got in. Next time, one with an adjustable hood.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'windbreaker hood sea wind pack buy gear coastal walk',
  },
  {
    id: 'src-cb-dawn',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'carmel',
    defaultPlaceId: 'carmel',
    overlapsNeighbor: true,
    title: 'Dawn voice note at the beach',
    occurredIso: '2026-10-25T06:40',
    dayKey: '2026-10-25',
    dayLabel: 'October 25, 2026',
    timeLabel: '6:40 AM',
    durationLabel: '0:16',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt: 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.',
    segments: [
      {
        id: 'seg-cb-dawn-1',
        time: '00:02–00:14',
        text: 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'carmel beach dawn north end stairs packed photographers south end weekend come back',
  },
  {
    id: 'src-w-river',
    kind: 'web',
    origin: 'savedWeb',
    placeId: 'carmelriver',
    title: 'Carmel River State Beach lagoon walk',
    siteName: 'Coastal Guide',
    url: 'https://coastalguide.example/carmel-river-lagoon-walk',
    occurredIso: '2026-09-21T20:44',
    dayKey: '2026-09-21',
    dayLabel: 'September 21, 2026',
    timeLabel: 'Saved 8:44 PM',
    media: '/assets/images/carmel-lagoon-lookout.webp',
    mediaAlt: 'Carmel River lagoon from a wooden lookout deck, with marsh grass in the foreground and fog over the coastal hills',
    cropPos: 'center 55%',
    excerpt: 'The lagoon lot at Carmel River State Beach fills after 2 p.m. on weekends.',
    articleParagraphs: [
      'Early mornings along the Carmel River lagoon stay unhurried, with herons working the shallows from first light.',
      'The lagoon lot at Carmel River State Beach fills after 2 p.m. on weekends.',
      'For a quiet bench facing the water, arrive before noon or on a weekday morning.',
    ],
    highlightParagraph: 1,
    analysisStatus: 'saved-passage',
    searchTerms: 'carmel river state beach lagoon walk lot parking afternoon weekend coastal guide',
  },
  {
    id: 'src-cr-voice',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'carmelriver',
    title: 'Voice note on the lookout deck',
    occurredIso: '2025-08-17T11:05',
    dayKey: '2025-08-17',
    dayLabel: 'August 17, 2025',
    timeLabel: '11:05 AM',
    durationLabel: '0:08',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchor remain readable.',
    excerpt: 'The lookout deck above Carmel River State Beach was lovely. Quiet — I want to come back.',
    segments: [
      {
        id: 'seg-cr-1',
        time: '00:00–00:08',
        text: 'The lookout deck above Carmel River State Beach was lovely. Quiet — I want to come back.',
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'carmel river state beach lookout deck lovely quiet liked visited last summer come back',
  },
  {
    id: 'src-cr-photo',
    kind: 'photo',
    origin: 'ownCapture',
    placeId: 'carmelriver',
    title: 'Lookout deck above the beach',
    occurredIso: '2025-08-17T10:30',
    dayKey: '2025-08-17',
    dayLabel: 'August 17, 2025',
    timeLabel: '10:30 AM',
    media: '/assets/images/carmel-lagoon-lookout.webp',
    mediaAlt: 'Weathered wooden lookout deck above the Carmel River lagoon, with marsh grass, dunes, and fog over the hills',
    portrait: false,
    cropPos: 'center 55%',
    excerpt: 'Wooden lookout deck above the lagoon at Carmel River State Beach.',
    confirmedVisitNote: 'Confirmed by me on Aug 18, 2025: "I went to Carmel River State Beach on August 17."',
    analysisStatus: 'ready',
    searchTerms: 'carmel river state beach lookout deck photo visited confirmed last summer sea',
  },
  {
    id: 'src-inn-voice',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: null,
    title: 'Voice note at the inn',
    occurredIso: '2025-08-16T22:30',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '10:30 PM',
    durationLabel: '0:09',
    audioState: 'remote-device',
    audioCaption: 'Original audio file remains on your phone. Synced transcript stays readable here.',
    excerpt: "The inn's parking was a nightmare. Next time, somewhere with real parking.",
    segments: [
      {
        id: 'seg-inn-1',
        time: '00:00–00:09',
        text: "The inn's parking was a nightmare. Next time, somewhere with real parking.",
        anchor: true,
      },
    ],
    analysisStatus: 'ready',
    searchTerms: 'inn hotel lodging parking nightmare headache real parking book stay last year voice note',
  },
  {
    id: 'src-cb-note',
    kind: 'note',
    origin: 'ownCapture',
    placeId: 'carmel',
    title: 'Note that night',
    occurredIso: '2025-08-16T21:05',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '9:05 PM',
    excerpt: 'Carmel Beach: the Ocean Avenue lot was easy. Dawn next time.',
    analysisStatus: 'ready',
    searchTerms: 'carmel beach ocean avenue lot parking dawn note',
  },
  {
    id: 'src-cb-video',
    kind: 'video',
    origin: 'ownCapture',
    placeId: 'carmel',
    title: 'Waves coming in',
    occurredIso: '2025-08-16T15:27',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:27 PM',
    durationLabel: '0:06',
    media: '/media/carmel-beach-0816-waves.mp4',
    poster: '/media/carmel-beach-0816.jpg',
    mediaAlt: 'Short synthetic video clip of white waves rolling onto shallow sand at the Carmel Beach shoreline',
    excerpt: 'White waves rolling into shallow water (0:00–0:01) and a yellow parasol on the sand (0:02–0:03).',
    coverageNote: 'Partial analysis: frames 0:00–0:01 and 0:02–0:03 analyzed; 0:03–0:06 unanalyzed.',
    analysisStatus: 'partial',
    searchTerms: 'carmel beach waves video parasol sand shoreline',
  },
  {
    id: 'src-cb-voice',
    kind: 'voice',
    origin: 'ownCapture',
    placeId: 'carmel',
    title: 'Voice note at the beach',
    occurredIso: '2025-08-16T15:20',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:20 PM',
    durationLabel: '0:58',
    audioState: 'transcript-only',
    audioCaption: 'Sample transcript record (audio not bundled). Timestamped transcript and segment anchors remain readable.',
    excerpt: "The water's so clear. This is Carmel Beach. I really love it here — let's come back.",
    originalVerbatimTranscript: "The water's so clear. This is caramel Beach. I really love it here — let's come back.",
    seededCorrectionNote: 'Corrected misheard place name ("caramel" → "Carmel") on Aug 17, 2025; original kept intact.',
    segments: [
      { id: 'seg-cb-1', time: '00:00–00:09', text: 'The waves sound nice.', anchor: false },
      {
        id: 'seg-cb-2',
        time: '00:42–00:49',
        text: "The water's so clear. This is Carmel Beach. I really love it here — let's come back.",
        verbatimText: "The water's so clear. This is caramel Beach. I really love it here — let's come back.",
        anchor: true,
      },
      { id: 'seg-cb-3', time: '00:50–00:58', text: 'Next time I want to come at dawn.', anchor: false },
    ],
    analysisStatus: 'ready',
    searchTerms: 'carmel beach water clear love come back dawn waves voice visited last summer caramel',
  },
  {
    id: 'src-cb-photo',
    kind: 'photo',
    origin: 'ownCapture',
    placeId: 'carmel',
    title: 'Carmel Beach shoreline',
    occurredIso: '2025-08-16T15:12',
    dayKey: '2025-08-16',
    dayLabel: 'August 16, 2025',
    timeLabel: '3:12 PM',
    media: '/media/carmel-beach-0816.jpg',
    mediaAlt: 'Synthetic photo of a wide white-sand shoreline with calm shallow water and dark cypress trees in the distance',
    portrait: true,
    cropPos: 'center 44%',
    gpsInside: true,
    excerpt: 'Wide white-sand beach with clear water and a row of cypress trees behind. GPS inside the Carmel Beach area.',
    analysisStatus: 'ready',
    searchTerms: 'carmel beach shoreline photo gps cypress sand water visited last summer',
  },
  {
    id: 'src-mt-photo',
    kind: 'photo',
    origin: 'shared',
    placeId: 'monterey',
    title: 'Monterey photo a friend sent',
    occurredIso: '2025-06-20T19:10',
    dayKey: '2025-06-20',
    dayLabel: 'June 20, 2025',
    timeLabel: 'Received 7:10 PM',
    media: '/media/monterey-harbor-0620.jpg',
    mediaAlt: 'Synthetic overcast photo of a red lighthouse on a breakwater with a small fishing boat in a harbor',
    portrait: true,
    cropPos: 'center 44%',
    excerpt: 'Friend wrote: "The clam chowder by Monterey Harbor was great. You should go sometime."',
    analysisStatus: 'awaiting',
    searchTerms: 'monterey harbor friend shared lighthouse clam chowder message visited',
  },
  {
    id: 'src-pf-photo',
    kind: 'photo',
    origin: 'unknownImport',
    placeId: 'pfeiffer',
    title: 'Pfeiffer Beach sign (imported)',
    occurredIso: '2026-05-03T18:00',
    dayKey: '2026-05-03',
    dayLabel: 'May 3, 2026',
    timeLabel: 'Imported May 3',
    media: '/assets/images/pfeiffer-beach-sign.webp',
    mediaAlt: 'Weathered wooden Pfeiffer Beach sign on a coastal bluff above sea stacks and Big Sur surf',
    portrait: false,
    cropPos: 'center 45%',
    excerpt: 'OCR read "PFEIFFER BEACH" on the wooden sign. A place name on a sign is a mention only — never proof of a visit.',
    analysisStatus: 'ready',
    searchTerms: 'pfeiffer beach big sur signboard sign ocr imported visited',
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

  if (effectivePlace === 'carmel' || (source.origin === 'ownCapture' && effectivePlace)) {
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
    railOpen: false,
    mobileSheetOpen: false,
    searchQuery: '',
    searchScope: 'all', // 'all' | 'mine' | 'reading'
    memoriesFilter: 'all', // 'all' | 'mine' | 'reading' | 'confirmed'
    emptyWorkspace: false,
    confirmedPlaces: {
      carmelriver: {
        dayKey: '2025-08-17',
        dateLabel: 'Aug 17, 2025',
        note: 'Confirmed by you on Aug 18, 2025: "I went to Carmel River State Beach on August 17."',
      },
    },
    corrections: {},
    sunriseChoice: 'mine', // 'mine' | 'read' | 'recheck'
    planBanner: null, // { title, body, affectedSlot }
    extraPlanIds: [], // user-added source IDs into the Carmel plan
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
        if (['src-cr-photo', 'src-cr-voice', 'src-cb-photo', 'src-cb-voice', 'src-cb-dawn', 'src-w-carmel-guide', 'src-mt-photo'].includes(s.id)) {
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
  const dawn = state.sources.find((s) => s.id === 'src-cb-dawn');
  const dawnPlace = dawn ? getEffectivePlaceId(dawn, state) : 'carmel';
  const dawnReassigned = dawn && dawnPlace === 'carmelriver';
  const dawnRemoved = isRemoved('src-cb-dawn');
  const carmelConfirmed = Boolean(state.confirmedPlaces.carmel);

  // Decision 1: Saturday dawn spot (direct consequence of conflict choice OR place reassignment)
  let sunriseDecision = 'Dawn at Carmel Beach: try the south end past the tide pools';
  let sunriseWhy =
    'Follows your Oct 25 dawn voice note (the north end by the stairs was packed) over the saved Carmel Beach Guide because it is first-hand experience. Both originals remain linked.';
  let sunriseStatus = { label: 'Lived note overrides reading', tone: 'lived' };
  let showConflictControls = !dawnReassigned && !dawnRemoved;

  if (dawnRemoved) {
    sunriseDecision = 'Review Saturday dawn spot — linked voice note removed';
    sunriseWhy =
      'Your Oct 25 dawn voice note was removed, leaving only the saved Carmel Beach Guide (north end by the stairs). Review before relying on a reading reference alone.';
    sunriseStatus = { label: 'Needs review · original removed', tone: 'danger' };
  } else if (dawnReassigned) {
    sunriseDecision = 'Carmel Beach at dawn: north end by the stairs (saved reading only — check on site)';
    sunriseWhy =
      'Because you reassigned the Oct 25 dawn voice note to Carmel River State Beach, the Carmel Beach conflict cleared. Only the saved Carmel Beach Guide remains for Carmel Beach.';
    sunriseStatus = { label: 'Updated from place correction', tone: 'verified' };
  } else if (state.sunriseChoice === 'read') {
    sunriseDecision = 'Dawn at Carmel Beach: north end by the stairs (per saved guide)';
    sunriseWhy =
      'As you chose, this plan follows the Carmel Beach Guide. Your Oct 25 dawn recording stays untouched so you can revisit it anytime.';
    sunriseStatus = { label: 'Your choice · following reading', tone: 'reading' };
  } else if (state.sunriseChoice === 'recheck') {
    sunriseDecision = 'Carmel Beach dawn spot — leave open and check on site at 6:30 a.m.';
    sunriseWhy =
      'Left undecided between your Oct 25 dawn note (south end) and the Carmel Beach Guide (north end by the stairs). Both original sources stay anchored.';
    sunriseStatus = { label: 'Check on site', tone: 'muted' };
  }

  const decisions = [
    {
      id: 'prep-sunrise',
      slot: 'Saturday · Dawn · Carmel Beach',
      title: sunriseDecision,
      why: sunriseWhy,
      status: sunriseStatus,
      isConflict: showConflictControls,
      anchors: [
        ...(!dawnReassigned && !dawnRemoved
          ? [{ id: 'src-cb-dawn', label: 'My dawn note · Oct 25 (00:02–00:14)', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-cb-tidepools')
          ? [{ id: 'src-cb-tidepools', label: 'South end reminder · Nov 9', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-carmel-guide')
          ? [{ id: 'src-w-carmel-guide', label: 'Carmel Beach Guide · Reference (¶2)', kind: 'reading' }]
          : []),
        ...(!isRemoved('src-cb-photo')
          ? [
              {
                id: 'src-cb-photo',
                label: carmelConfirmed ? 'Carmel Beach photo · Confirmed visit' : 'Carmel Beach photo · Unconfirmed visit',
                kind: 'lived',
              },
            ]
          : []),
      ],
    },
    {
      id: 'prep-river',
      slot: 'Saturday · 10:30 AM',
      title: dawnReassigned
        ? 'Walk the Carmel River State Beach lagoon before 2:00 p.m. (+ reassigned dawn note)'
        : 'Walk the Carmel River State Beach lagoon before 2:00 p.m.',
      why: dawnReassigned
        ? 'Confirmed Aug 17 visit plus the saved lagoon note — and now includes your reassigned Oct 25 dawn note.'
        : 'Pairs your confirmed Aug 17 visit and voice note ("lovely, quiet") with the saved guide\'s tip that the lagoon lot fills after 2 p.m. on weekends.',
      status: dawnReassigned
        ? { label: 'Updated from place correction', tone: 'verified' }
        : { label: 'Confirmed visit + reading', tone: 'verified' },
      isConflict: false,
      anchors: [
        ...(!isRemoved('src-cr-photo')
          ? [{ id: 'src-cr-photo', label: 'Lookout deck · Confirmed visit', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-cr-voice')
          ? [{ id: 'src-cr-voice', label: 'My voice note · Aug 17', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-river')
          ? [{ id: 'src-w-river', label: 'Coastal Guide · Lagoon lot (¶2)', kind: 'reading' }]
          : []),
        ...(dawnReassigned && !dawnRemoved
          ? [{ id: 'src-cb-dawn', label: 'Reassigned dawn note · Oct 25', kind: 'lived' }]
          : []),
      ],
    },
    {
      id: 'prep-parking',
      slot: 'Parking · Before check-in',
      title: 'Book somewhere with real parking',
      why: 'Your Aug 16 voice note called the inn\'s parking a nightmare; Cypress Lane Inn lists only 8 tight, first-come spaces (separate from an unverified "no parking worries" blurb).',
      status: { label: 'Past complaint vs. listing', tone: 'reading' },
      isConflict: false,
      anchors: [
        ...(!isRemoved('src-inn-voice')
          ? [{ id: 'src-inn-voice', label: 'My inn voice note · Aug 16', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-w-inn')
          ? [{ id: 'src-w-inn', label: 'Cypress Lane Inn · Parking (¶2)', kind: 'reading' }]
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
        ...(!isRemoved('src-pk-voice')
          ? [{ id: 'src-pk-voice', label: 'Windbreaker note · Oct 27', kind: 'lived' }]
          : []),
        ...(!isRemoved('src-pk-note') ? [{ id: 'src-pk-note', label: 'To buy note · Nov 5', kind: 'lived' }] : []),
        ...(!isRemoved('src-w-checklist')
          ? [{ id: 'src-w-checklist', label: 'Coastal Guide · Checklist (¶1)', kind: 'reading' }]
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
      id: 'later-pfeiffer',
      place: 'Pfeiffer Beach · Big Sur',
      status: 'Future plan · Dec 2026',
      note: 'Outside this weekend’s Carmel route. Remains untouched when Carmel records are corrected.',
      sourceId: 'src-pf-voice',
    },
    {
      id: 'later-monterey',
      place: 'Monterey Harbor · Clam chowder spot',
      status: "Friend's tip · not a visit",
      note: 'Friend recommendation kept separate from your personal visits.',
      sourceId: 'src-mt-photo',
    },
  ];

  return { decisions, extras, later };
}
