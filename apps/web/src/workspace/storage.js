// Browser-local persistence for Memoed Web Workspace.
// Cross-renderer / multi-tab saves are strictly serialized using native Web Locks
// (navigator.locks) AND a single IndexedDB readwrite transaction on the 'state' store,
// mirrored to localStorage for instant synchronous initial paint. Binary originals
// (recorded voice audio blobs and uploaded photos) are stored durably in IndexedDB 'blobs'.

export const STORAGE_KEY = 'memoed.web.workspace.v1';
export const LOCK_NAME = 'memoed.web.workspace.v1:write';
export const DB_NAME = 'memoed-web-workspace-v1';
export const DB_VERSION = 2;
export const BLOB_STORE = 'blobs';
export const STATE_STORE = 'state';
export const STATE_RECORD_ID = 'workspace';
export const SCHEMA_VERSION = 2;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteMs(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function createUniqueId(prefix = 'src-user') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(12);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${Date.now()}-${hex}`;
}

export function createInitialSyncMeta() {
  return {
    revision: 0,
    resetAtMs: 0,
    sunriseChoiceAtMs: 0,
    emptyWorkspaceAtMs: 0,
    planBannerAtMs: 0,
    removedMeta: {},
    extraPlanMeta: {},
    correctionsMeta: {},
    confirmedPlacesMeta: {},
  };
}

function cloneSourceForStorage(src) {
  const copy = { ...src };
  if (Array.isArray(src.segments)) {
    copy.segments = src.segments.map((seg) => ({ ...seg }));
  }
  if (Array.isArray(src.articleParagraphs)) {
    copy.articleParagraphs = [...src.articleParagraphs];
  }
  // Never persist ephemeral blob: object URLs; reload rehydrates from IndexedDB via blobId.
  if (copy.blobId) {
    if (copy.kind === 'voice' && typeof copy.audioSrc === 'string' && copy.audioSrc.startsWith('blob:')) {
      copy.audioSrc = null;
    }
    if (copy.kind === 'photo' && typeof copy.media === 'string' && copy.media.startsWith('blob:')) {
      copy.media = null;
    }
  }
  return copy;
}

function normalizeSnapshot(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== 1 && raw.version !== SCHEMA_VERSION) return null;

  const savedMs = raw.savedAt ? Date.parse(raw.savedAt) || 0 : 0;
  const isV1 = raw.version === 1;
  const resetAtMs = toFiniteMs(raw.resetAtMs, 0);
  const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 1;

  const userSources = [];
  if (Array.isArray(raw.userSources)) {
    for (const s of raw.userSources) {
      if (!isPlainObject(s) || typeof s.id !== 'string' || !s.id) continue;
      const createdAtMs = toFiniteMs(s.createdAtMs, savedMs || 1);
      const updatedAtMs = toFiniteMs(s.updatedAtMs, createdAtMs);
      userSources.push({
        ...cloneSourceForStorage(s),
        isUserCapture: true,
        createdAtMs,
        updatedAtMs,
      });
    }
  }

  const removedMeta = {};
  if (isPlainObject(raw.removedMeta)) {
    for (const [id, entry] of Object.entries(raw.removedMeta)) {
      if (isPlainObject(entry) && typeof entry.removed === 'boolean') {
        removedMeta[id] = { removed: entry.removed, updatedAtMs: toFiniteMs(entry.updatedAtMs, savedMs) };
      }
    }
  } else if (Array.isArray(raw.removedSourceIds)) {
    for (const id of raw.removedSourceIds) {
      if (typeof id === 'string' && id) {
        removedMeta[id] = { removed: true, updatedAtMs: savedMs || 1 };
      }
    }
  }

  const extraPlanMeta = {};
  if (isPlainObject(raw.extraPlanMeta)) {
    for (const [id, entry] of Object.entries(raw.extraPlanMeta)) {
      if (isPlainObject(entry) && typeof entry.included === 'boolean') {
        extraPlanMeta[id] = { included: entry.included, updatedAtMs: toFiniteMs(entry.updatedAtMs, savedMs) };
      }
    }
  } else if (Array.isArray(raw.extraPlanIds)) {
    for (const id of raw.extraPlanIds) {
      if (typeof id === 'string' && id) {
        extraPlanMeta[id] = { included: true, updatedAtMs: savedMs || 1 };
      }
    }
  }

  const confirmedPlaces = {};
  const confirmedPlacesMeta = {};
  if (isPlainObject(raw.confirmedPlaces)) {
    for (const [placeId, entry] of Object.entries(raw.confirmedPlaces)) {
      if (!isPlainObject(entry)) continue;
      const fallbackMs = placeId === 'carmelriver' ? 0 : savedMs || 1;
      const ts = toFiniteMs(raw.confirmedPlacesMeta?.[placeId]?.updatedAtMs ?? entry.updatedAtMs, fallbackMs);
      confirmedPlaces[placeId] = { ...entry };
      confirmedPlacesMeta[placeId] = { updatedAtMs: ts };
    }
  }

  const corrections = {};
  const correctionsMeta = {};
  if (isPlainObject(raw.correctionsMeta)) {
    for (const [sourceId, meta] of Object.entries(raw.correctionsMeta)) {
      if (!isPlainObject(meta)) continue;
      const ts = toFiniteMs(meta.updatedAtMs, savedMs || 1);
      correctionsMeta[sourceId] = { reverted: Boolean(meta.reverted), updatedAtMs: ts };
      if (!meta.reverted && isPlainObject(raw.corrections?.[sourceId])) {
        corrections[sourceId] = { ...raw.corrections[sourceId] };
      }
    }
  }
  if (isPlainObject(raw.corrections)) {
    for (const [sourceId, corr] of Object.entries(raw.corrections)) {
      if (!isPlainObject(corr)) continue;
      if (!correctionsMeta[sourceId]) {
        corrections[sourceId] = { ...corr };
        correctionsMeta[sourceId] = { reverted: false, updatedAtMs: toFiniteMs(corr.updatedAtMs, savedMs || 1) };
      }
    }
  }

  const sunriseChoice = ['mine', 'read', 'recheck'].includes(raw.sunriseChoice) ? raw.sunriseChoice : 'mine';
  const sunriseChoiceAtMs = toFiniteMs(
    raw.sunriseChoiceAtMs,
    isV1 && sunriseChoice !== 'mine' ? savedMs || 1 : 0
  );

  const emptyWorkspace = Boolean(raw.emptyWorkspace);
  const emptyWorkspaceAtMs = toFiniteMs(
    raw.emptyWorkspaceAtMs,
    isV1 && emptyWorkspace ? savedMs || 1 : 0
  );

  const planBanner =
    isPlainObject(raw.planBanner) && typeof raw.planBanner.title === 'string' ? { ...raw.planBanner } : null;
  const planBannerAtMs = toFiniteMs(raw.planBannerAtMs, isV1 && planBanner ? savedMs || 1 : 0);

  return {
    version: SCHEMA_VERSION,
    revision,
    savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date(savedMs || Date.now()).toISOString(),
    resetAtMs,
    userSources,
    removedMeta,
    removedSourceIds: Object.entries(removedMeta)
      .filter(([, entry]) => entry.removed)
      .map(([id]) => id),
    extraPlanMeta,
    extraPlanIds: Object.entries(extraPlanMeta)
      .filter(([, entry]) => entry.included)
      .map(([id]) => id),
    confirmedPlaces,
    confirmedPlacesMeta,
    corrections,
    correctionsMeta,
    sunriseChoice,
    sunriseChoiceAtMs,
    emptyWorkspace,
    emptyWorkspaceAtMs,
    planBanner,
    planBannerAtMs,
  };
}

function maxTimestampInSnapshot(snap) {
  if (!snap) return 0;
  let maxMs = Math.max(snap.resetAtMs || 0, snap.sunriseChoiceAtMs || 0, snap.emptyWorkspaceAtMs || 0, snap.planBannerAtMs || 0);
  for (const s of snap.userSources || []) {
    maxMs = Math.max(maxMs, s.createdAtMs || 0, s.updatedAtMs || 0);
  }
  for (const e of Object.values(snap.removedMeta || {})) maxMs = Math.max(maxMs, e.updatedAtMs || 0);
  for (const e of Object.values(snap.extraPlanMeta || {})) maxMs = Math.max(maxMs, e.updatedAtMs || 0);
  for (const e of Object.values(snap.correctionsMeta || {})) maxMs = Math.max(maxMs, e.updatedAtMs || 0);
  for (const e of Object.values(snap.confirmedPlacesMeta || {})) maxMs = Math.max(maxMs, e.updatedAtMs || 0);
  return maxMs;
}

export function serializeWorkspaceState(state, now = () => new Date().toISOString()) {
  const iso = now();
  const nowMs = Date.parse(iso) || Date.now();
  const meta = isPlainObject(state?._meta) ? state._meta : createInitialSyncMeta();

  const userSources = Array.isArray(state?.sources)
    ? state.sources
        .filter((s) => s && s.isUserCapture === true)
        .map((s) => {
          const copy = cloneSourceForStorage(s);
          const createdAtMs = toFiniteMs(copy.createdAtMs, nowMs);
          copy.createdAtMs = createdAtMs;
          copy.updatedAtMs = toFiniteMs(copy.updatedAtMs, createdAtMs);
          return copy;
        })
    : [];

  const removedMeta = isPlainObject(meta.removedMeta) ? structuredClone(meta.removedMeta) : {};
  for (const id of Array.isArray(state?.removedSourceIds) ? state.removedSourceIds : []) {
    if (typeof id === 'string' && id && !removedMeta[id]) {
      removedMeta[id] = { removed: true, updatedAtMs: nowMs };
    }
  }

  const extraPlanMeta = isPlainObject(meta.extraPlanMeta) ? structuredClone(meta.extraPlanMeta) : {};
  for (const id of Array.isArray(state?.extraPlanIds) ? state.extraPlanIds : []) {
    if (typeof id === 'string' && id && !extraPlanMeta[id]) {
      extraPlanMeta[id] = { included: true, updatedAtMs: nowMs };
    }
  }

  const confirmedPlaces = isPlainObject(state?.confirmedPlaces) ? structuredClone(state.confirmedPlaces) : {};
  const confirmedPlacesMeta = isPlainObject(meta.confirmedPlacesMeta) ? structuredClone(meta.confirmedPlacesMeta) : {};
  for (const placeId of Object.keys(confirmedPlaces)) {
    if (!confirmedPlacesMeta[placeId]) {
      confirmedPlacesMeta[placeId] = { updatedAtMs: placeId === 'carmelriver' ? 0 : nowMs };
    }
  }

  const corrections = isPlainObject(state?.corrections) ? structuredClone(state.corrections) : {};
  const correctionsMeta = isPlainObject(meta.correctionsMeta) ? structuredClone(meta.correctionsMeta) : {};
  for (const sourceId of Object.keys(corrections)) {
    if (!correctionsMeta[sourceId]) {
      correctionsMeta[sourceId] = { reverted: false, updatedAtMs: nowMs };
    }
  }

  return normalizeSnapshot({
    version: SCHEMA_VERSION,
    revision: toFiniteMs(meta.revision, 0),
    savedAt: iso,
    resetAtMs: toFiniteMs(meta.resetAtMs, 0),
    userSources,
    removedMeta,
    extraPlanMeta,
    confirmedPlaces,
    confirmedPlacesMeta,
    corrections,
    correctionsMeta,
    sunriseChoice: ['mine', 'read', 'recheck'].includes(state?.sunriseChoice) ? state.sunriseChoice : 'mine',
    sunriseChoiceAtMs: toFiniteMs(meta.sunriseChoiceAtMs, 0),
    emptyWorkspace: Boolean(state?.emptyWorkspace),
    emptyWorkspaceAtMs: toFiniteMs(meta.emptyWorkspaceAtMs, 0),
    planBanner: isPlainObject(state?.planBanner) ? { ...state.planBanner } : null,
    planBannerAtMs: toFiniteMs(meta.planBannerAtMs, 0),
  });
}

function pruneBeforeReset(snap, cutoffMs) {
  if (!cutoffMs) return snap;
  // Reset Carmel sample resets sample state (sample removals, sample corrections,
  // sample visit confirmations, sunrise choice, plan extras, blank mode) while preserving
  // the user's own personal captured records and their durable media blobs.
  const userIds = new Set(snap.userSources.map((s) => s.id));
  const removedMeta = {};
  for (const [id, entry] of Object.entries(snap.removedMeta)) {
    if (userIds.has(id) || entry.updatedAtMs > cutoffMs) removedMeta[id] = entry;
  }
  const extraPlanMeta = {};
  for (const [id, entry] of Object.entries(snap.extraPlanMeta)) {
    if (entry.updatedAtMs > cutoffMs) extraPlanMeta[id] = entry;
  }
  const confirmedPlaces = {};
  const confirmedPlacesMeta = {};
  for (const [placeId, entry] of Object.entries(snap.confirmedPlaces)) {
    const ts = snap.confirmedPlacesMeta[placeId]?.updatedAtMs ?? 0;
    if (placeId === 'carmelriver' || ts > cutoffMs) {
      confirmedPlaces[placeId] = entry;
      confirmedPlacesMeta[placeId] = { updatedAtMs: placeId === 'carmelriver' && ts <= cutoffMs ? 0 : ts };
    }
  }
  const corrections = {};
  const correctionsMeta = {};
  for (const [sourceId, meta] of Object.entries(snap.correctionsMeta)) {
    if (userIds.has(sourceId) || meta.updatedAtMs > cutoffMs) {
      correctionsMeta[sourceId] = meta;
      if (!meta.reverted && snap.corrections[sourceId]) {
        corrections[sourceId] = snap.corrections[sourceId];
      }
    }
  }
  return {
    ...snap,
    resetAtMs: cutoffMs,
    userSources: snap.userSources,
    removedMeta,
    extraPlanMeta,
    confirmedPlaces,
    confirmedPlacesMeta,
    corrections,
    correctionsMeta,
    sunriseChoice: snap.sunriseChoiceAtMs > cutoffMs ? snap.sunriseChoice : 'mine',
    sunriseChoiceAtMs: snap.sunriseChoiceAtMs > cutoffMs ? snap.sunriseChoiceAtMs : 0,
    emptyWorkspace: snap.emptyWorkspaceAtMs > cutoffMs ? snap.emptyWorkspace : false,
    emptyWorkspaceAtMs: snap.emptyWorkspaceAtMs > cutoffMs ? snap.emptyWorkspaceAtMs : 0,
    planBanner: snap.planBannerAtMs > cutoffMs ? snap.planBanner : null,
    planBannerAtMs: snap.planBannerAtMs > cutoffMs ? snap.planBannerAtMs : 0,
  };
}

/**
 * Conflict-free per-record / per-choice merge between remote and local snapshots.
 * Preserves personal records from both tabs and preserves manual choices via per-field timestamps.
 */
export function mergeWorkspaceSnapshots(rawRemote, rawLocal, now = () => new Date().toISOString()) {
  const remote = normalizeSnapshot(rawRemote);
  const local = normalizeSnapshot(rawLocal);
  if (!remote && !local) return null;
  if (!remote) return { ...local, revision: (local.revision || 0) + 1, savedAt: now() };
  if (!local) return remote;

  const effectiveResetAtMs = Math.max(remote.resetAtMs, local.resetAtMs);
  const r = pruneBeforeReset(remote, effectiveResetAtMs);
  const l = pruneBeforeReset(local, effectiveResetAtMs);

  // 1. Merge userSources by unique ID union (newest updatedAtMs wins on identical ID)
  const sourceMap = new Map();
  for (const src of r.userSources) {
    sourceMap.set(src.id, src);
  }
  for (const src of l.userSources) {
    const prev = sourceMap.get(src.id);
    if (!prev || src.updatedAtMs >= prev.updatedAtMs) {
      sourceMap.set(src.id, src);
    }
  }
  const userSources = [...sourceMap.values()].sort((a, b) => {
    const isoCmp = (b.occurredIso || '').localeCompare(a.occurredIso || '');
    if (isoCmp !== 0) return isoCmp;
    const msCmp = (b.createdAtMs || 0) - (a.createdAtMs || 0);
    if (msCmp !== 0) return msCmp;
    return String(a.id).localeCompare(String(b.id));
  });

  // 2. Merge per-source removed / undo state
  const removedMeta = { ...r.removedMeta };
  for (const [id, entry] of Object.entries(l.removedMeta)) {
    const prev = removedMeta[id];
    if (!prev || entry.updatedAtMs >= prev.updatedAtMs) {
      removedMeta[id] = { ...entry };
    }
  }

  // 3. Merge per-source extra plan additions / removals
  const extraPlanMeta = { ...r.extraPlanMeta };
  for (const [id, entry] of Object.entries(l.extraPlanMeta)) {
    const prev = extraPlanMeta[id];
    if (!prev || entry.updatedAtMs >= prev.updatedAtMs) {
      extraPlanMeta[id] = { ...entry };
    }
  }

  // 4. Merge confirmedPlaces per placeId
  const confirmedPlaces = { ...r.confirmedPlaces };
  const confirmedPlacesMeta = { ...r.confirmedPlacesMeta };
  for (const [placeId, entry] of Object.entries(l.confirmedPlaces)) {
    const lTs = l.confirmedPlacesMeta[placeId]?.updatedAtMs ?? 0;
    const rTs = confirmedPlacesMeta[placeId]?.updatedAtMs ?? -1;
    if (!confirmedPlaces[placeId] || lTs >= rTs) {
      confirmedPlaces[placeId] = { ...entry };
      confirmedPlacesMeta[placeId] = { updatedAtMs: lTs };
    }
  }

  // 5. Merge corrections & revert tombstones per sourceId
  const corrections = {};
  const correctionsMeta = {};
  const corrIds = new Set([...Object.keys(r.correctionsMeta), ...Object.keys(l.correctionsMeta)]);
  for (const sourceId of corrIds) {
    const rMeta = r.correctionsMeta[sourceId];
    const lMeta = l.correctionsMeta[sourceId];
    const pickLocal = !rMeta || (lMeta && lMeta.updatedAtMs >= rMeta.updatedAtMs);
    const chosenMeta = pickLocal ? lMeta : rMeta;
    const chosenCorr = pickLocal ? l.corrections[sourceId] : r.corrections[sourceId];
    correctionsMeta[sourceId] = { ...chosenMeta };
    if (!chosenMeta.reverted && chosenCorr) {
      corrections[sourceId] = { ...chosenCorr };
    }
  }

  // 6. Merge scalar manual choices by mutation timestamp (untouched tab has 0 and never clobbers a manual choice)
  const useLocalSunrise = l.sunriseChoiceAtMs >= r.sunriseChoiceAtMs;
  const sunriseChoice = useLocalSunrise ? l.sunriseChoice : r.sunriseChoice;
  const sunriseChoiceAtMs = useLocalSunrise ? l.sunriseChoiceAtMs : r.sunriseChoiceAtMs;

  const useLocalEmpty = l.emptyWorkspaceAtMs >= r.emptyWorkspaceAtMs;
  const emptyWorkspace = useLocalEmpty ? l.emptyWorkspace : r.emptyWorkspace;
  const emptyWorkspaceAtMs = useLocalEmpty ? l.emptyWorkspaceAtMs : r.emptyWorkspaceAtMs;

  const useLocalBanner = l.planBannerAtMs >= r.planBannerAtMs;
  const planBanner = useLocalBanner ? l.planBanner : r.planBanner;
  const planBannerAtMs = useLocalBanner ? l.planBannerAtMs : r.planBannerAtMs;

  return normalizeSnapshot({
    version: SCHEMA_VERSION,
    revision: Math.max(remote.revision || 0, local.revision || 0) + 1,
    savedAt: now(),
    resetAtMs: effectiveResetAtMs,
    userSources,
    removedMeta,
    extraPlanMeta,
    confirmedPlaces,
    confirmedPlacesMeta,
    corrections,
    correctionsMeta,
    sunriseChoice,
    sunriseChoiceAtMs,
    emptyWorkspace,
    emptyWorkspaceAtMs,
    planBanner,
    planBannerAtMs,
  });
}

export function applyWorkspaceSnapshot(baseState, rawSnapshot, blobUrlsById = new Map()) {
  const snapshot = normalizeSnapshot(rawSnapshot);
  if (!snapshot) {
    return baseState;
  }

  const next = structuredClone(baseState);
  const existingIds = new Set(next.sources.map((s) => s.id));
  const restoredUserSources = [];

  for (const raw of snapshot.userSources) {
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id || existingIds.has(raw.id)) {
      continue;
    }
    const hydrated = { ...raw, isUserCapture: true };
    if (hydrated.blobId) {
      const objectUrl = blobUrlsById.get(hydrated.blobId) || null;
      if (hydrated.kind === 'voice') {
        if (objectUrl) {
          hydrated.audioSrc = objectUrl;
          hydrated.audioState = 'local-blob';
        } else if (!hydrated.audioSrc) {
          hydrated.audioState = 'blob-unavailable';
          hydrated.audioCaption =
            'Original local audio file is unavailable in this browser context. Written note remains intact.';
        }
      } else if (hydrated.kind === 'photo') {
        if (objectUrl) {
          hydrated.media = objectUrl;
          hydrated.mediaUnavailable = false;
        } else if (!hydrated.media) {
          hydrated.mediaUnavailable = true;
        }
      }
    }
    restoredUserSources.push(hydrated);
    existingIds.add(hydrated.id);
  }

  next.sources = [...restoredUserSources, ...next.sources];
  next.removedSourceIds = [...snapshot.removedSourceIds];
  next.confirmedPlaces = structuredClone(snapshot.confirmedPlaces);
  next.corrections = structuredClone(snapshot.corrections);
  next.sunriseChoice = snapshot.sunriseChoice;
  next.extraPlanIds = [...snapshot.extraPlanIds];
  next.planBanner = snapshot.planBanner ? { ...snapshot.planBanner } : null;
  next.emptyWorkspace = Boolean(snapshot.emptyWorkspace);
  next._meta = {
    revision: snapshot.revision,
    resetAtMs: snapshot.resetAtMs,
    sunriseChoiceAtMs: snapshot.sunriseChoiceAtMs,
    emptyWorkspaceAtMs: snapshot.emptyWorkspaceAtMs,
    planBannerAtMs: snapshot.planBannerAtMs,
    removedMeta: structuredClone(snapshot.removedMeta),
    extraPlanMeta: structuredClone(snapshot.extraPlanMeta),
    correctionsMeta: structuredClone(snapshot.correctionsMeta),
    confirmedPlacesMeta: structuredClone(snapshot.confirmedPlacesMeta),
  };

  return next;
}

export function reconcileLiveStateWithSnapshot(liveState, baseState, rawSnapshot) {
  const snapshot = normalizeSnapshot(rawSnapshot);
  if (!snapshot) return { newBlobIds: [] };

  const existingUrls = new Map();
  for (const s of liveState.sources || []) {
    if (s && s.blobId) {
      if (s.kind === 'voice' && typeof s.audioSrc === 'string' && s.audioSrc.startsWith('blob:')) {
        existingUrls.set(s.blobId, s.audioSrc);
      } else if (s.kind === 'photo' && typeof s.media === 'string' && s.media.startsWith('blob:')) {
        existingUrls.set(s.blobId, s.media);
      }
    }
  }

  const rebuilt = applyWorkspaceSnapshot(baseState, snapshot, existingUrls);
  const newBlobIds = [];
  for (const s of rebuilt.sources) {
    if (s.isUserCapture && s.blobId && !existingUrls.has(s.blobId)) {
      newBlobIds.push(s.blobId);
      if (s.kind === 'photo') s.mediaUnavailable = false;
      if (s.kind === 'voice' && s.audioState === 'blob-unavailable') s.audioState = 'loading-blob';
    }
  }

  liveState.sources = rebuilt.sources;
  liveState.removedSourceIds = rebuilt.removedSourceIds;
  liveState.confirmedPlaces = rebuilt.confirmedPlaces;
  liveState.corrections = rebuilt.corrections;
  liveState.sunriseChoice = rebuilt.sunriseChoice;
  liveState.extraPlanIds = rebuilt.extraPlanIds;
  liveState.planBanner = rebuilt.planBanner;
  liveState.emptyWorkspace = rebuilt.emptyWorkspace;
  liveState._meta = rebuilt._meta;

  return { newBlobIds };
}

async function computeDigestHex(blob) {
  try {
    if (!globalThis.crypto?.subtle || typeof blob?.arrayBuffer !== 'function') return null;
    const buf = await blob.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export function createWorkspaceStorage(options = {}) {
  const storage = options.localStorage !== undefined ? options.localStorage : globalThis.localStorage ?? null;
  const idbFactory = options.indexedDB !== undefined ? options.indexedDB : globalThis.indexedDB ?? null;
  const locksApi = options.locks !== undefined ? options.locks : globalThis.navigator?.locks ?? null;
  const urlApi = options.URL !== undefined ? options.URL : globalThis.URL ?? null;
  const now = options.now || (() => new Date().toISOString());

  let dbPromise = null;
  let stateStorageAvailable = false;
  let mediaStorageAvailable = Boolean(idbFactory);
  let localSerialChain = Promise.resolve();

  try {
    if (storage) {
      const probeKey = `${STORAGE_KEY}.__probe__`;
      storage.setItem(probeKey, '1');
      storage.removeItem(probeKey);
      stateStorageAvailable = true;
    }
  } catch {
    stateStorageAvailable = false;
  }

  // Serializes within the current renderer AND across all renderers/tabs via native Web Locks.
  function withExclusiveWriteLock(task) {
    const run = async () => {
      if (locksApi && typeof locksApi.request === 'function') {
        return locksApi.request(LOCK_NAME, { mode: 'exclusive' }, () => task());
      }
      return task();
    };
    const next = localSerialChain.then(run, run);
    localSerialChain = next.catch(() => {});
    return next;
  }

  function readLocalStorageSnapshot() {
    if (!stateStorageAvailable || !storage) return { ok: false, snapshot: null, corrupt: false };
    let raw = null;
    try {
      raw = storage.getItem(STORAGE_KEY);
    } catch {
      return { ok: false, snapshot: null, corrupt: false };
    }
    if (!raw) return { ok: true, snapshot: null, corrupt: false };
    try {
      const parsed = JSON.parse(raw);
      const norm = normalizeSnapshot(parsed);
      return { ok: true, snapshot: norm, corrupt: !norm };
    } catch {
      return { ok: true, snapshot: null, corrupt: true };
    }
  }

  function writeLocalStorageSnapshot(snapshot) {
    if (!stateStorageAvailable || !storage) {
      return { ok: false, error: 'Browser localStorage unavailable.' };
    }
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
      return { ok: true, error: null };
    } catch (err) {
      const msg =
        err?.name === 'QuotaExceededError'
          ? 'Browser storage quota reached.'
          : err?.message || 'Could not save to browser storage.';
      return { ok: false, error: msg };
    }
  }

  function openDb() {
    if (!idbFactory) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(BLOB_STORE)) {
            db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STATE_STORE)) {
            db.createObjectStore(STATE_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          mediaStorageAvailable = true;
          resolve(db);
        };
        req.onerror = () => {
          mediaStorageAvailable = false;
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          mediaStorageAvailable = false;
          dbPromise = null;
          resolve(null);
        };
      } catch {
        mediaStorageAvailable = false;
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function readIdbSnapshot() {
    const db = await openDb();
    if (!db || !db.objectStoreNames.contains(STATE_STORE)) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STATE_STORE, 'readonly');
        const req = tx.objectStore(STATE_STORE).get(STATE_RECORD_ID);
        req.onsuccess = () => resolve(normalizeSnapshot(req.result?.snapshot || null));
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Single atomic IndexedDB readwrite transaction on STATE_STORE:
   * reads authoritative committed snapshot across all renderers, merges with localStorage & localSnap,
   * and writes back in the same transaction (guaranteed serialized by the browser process).
   */
  async function atomicIdbMergeAndPut(localSnap, lsSnap) {
    const db = await openDb();
    if (!db || !db.objectStoreNames.contains(STATE_STORE)) {
      return { ok: false, merged: null, hadNewerRemote: false, error: 'IndexedDB unavailable.' };
    }
    return new Promise((resolve) => {
      let merged = null;
      let hadNewerRemote = false;
      try {
        const tx = db.transaction(STATE_STORE, 'readwrite');
        const store = tx.objectStore(STATE_STORE);
        const req = store.get(STATE_RECORD_ID);
        req.onsuccess = () => {
          const idbSnap = normalizeSnapshot(req.result?.snapshot || null);
          let remote = idbSnap;
          if (lsSnap) {
            remote = remote ? mergeWorkspaceSnapshots(remote, lsSnap, now) : lsSnap;
          }
          hadNewerRemote = Boolean(
            remote &&
              (remote.revision > (localSnap.revision || 0) ||
                remote.resetAtMs > (localSnap.resetAtMs || 0) ||
                remote.userSources.some((rs) => !localSnap.userSources.some((ls) => ls.id === rs.id)))
          );
          merged = remote
            ? mergeWorkspaceSnapshots(remote, localSnap, now)
            : { ...localSnap, revision: (localSnap.revision || 0) + 1 };
          store.put({ id: STATE_RECORD_ID, snapshot: merged });
        };
        tx.oncomplete = () => resolve({ ok: true, merged, hadNewerRemote, error: null });
        tx.onerror = () => resolve({ ok: false, merged: null, hadNewerRemote: false, error: tx.error?.message || 'IndexedDB commit failed.' });
        tx.onabort = () => resolve({ ok: false, merged: null, hadNewerRemote: false, error: tx.error?.message || 'IndexedDB transaction aborted.' });
      } catch (err) {
        resolve({ ok: false, merged: null, hadNewerRemote: false, error: err?.message || 'IndexedDB write failed.' });
      }
    });
  }

  async function putBlob(blobId, blob, meta = {}) {
    const db = await openDb();
    if (!db) {
      return { ok: false, error: 'IndexedDB unavailable in this browser context.' };
    }
    const sha256 = await computeDigestHex(blob);
    const record = {
      id: blobId,
      blob,
      mimeType: blob?.type || meta.mimeType || 'application/octet-stream',
      size: typeof blob?.size === 'number' ? blob.size : 0,
      fileName: meta.fileName || '',
      sha256,
      savedAt: now(),
    };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE, 'readwrite');
        tx.objectStore(BLOB_STORE).put(record);
        tx.oncomplete = () =>
          resolve({ ok: true, sha256, bytes: record.size, mimeType: record.mimeType });
        tx.onerror = () => resolve({ ok: false, error: tx.error?.message || 'Could not write local media.' });
        tx.onabort = () => resolve({ ok: false, error: tx.error?.message || 'Local media transaction aborted.' });
      } catch (err) {
        resolve({ ok: false, error: err?.message || 'Could not persist local media.' });
      }
    });
  }

  async function getBlob(blobId) {
    const db = await openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE, 'readonly');
        const req = tx.objectStore(BLOB_STORE).get(blobId);
        req.onsuccess = () => resolve(req.result?.blob || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Serialized cross-renderer commit:
   * Acquires exclusive Web Lock -> executes atomic IndexedDB read-merge-write transaction ->
   * mirrors merged snapshot to localStorage -> reconciles merged state back into liveState.
   */
  async function save(liveState, baseStateFactory = null) {
    return withExclusiveWriteLock(async () => {
      const localSnap = serializeWorkspaceState(liveState, now);
      const { snapshot: lsRemote } = readLocalStorageSnapshot();

      let merged = null;
      let hadNewerRemote = false;
      let idbResult = { ok: false, error: 'IndexedDB unavailable.' };

      if (idbFactory) {
        idbResult = await atomicIdbMergeAndPut(localSnap, lsRemote);
        if (idbResult.ok && idbResult.merged) {
          merged = idbResult.merged;
          hadNewerRemote = idbResult.hadNewerRemote;
        }
      }

      if (!merged) {
        hadNewerRemote = Boolean(
          lsRemote &&
            (lsRemote.revision > (localSnap.revision || 0) ||
              lsRemote.resetAtMs > (localSnap.resetAtMs || 0) ||
              lsRemote.userSources.some((rs) => !localSnap.userSources.some((ls) => ls.id === rs.id)))
        );
        merged = lsRemote
          ? mergeWorkspaceSnapshots(lsRemote, localSnap, now)
          : { ...localSnap, revision: (localSnap.revision || 0) + 1 };
      }

      const lsWrite = writeLocalStorageSnapshot(merged);

      let newBlobIds = [];
      if (hadNewerRemote && typeof baseStateFactory === 'function') {
        const reconciled = reconcileLiveStateWithSnapshot(liveState, baseStateFactory(), merged);
        newBlobIds = reconciled.newBlobIds;
      } else {
        if (!isPlainObject(liveState._meta)) liveState._meta = createInitialSyncMeta();
        liveState._meta.revision = merged.revision;
      }

      // Report write failure honestly if localStorage failed (even if IDB succeeded) or if neither persisted.
      if (!lsWrite.ok && !idbResult.ok) {
        return {
          ok: false,
          merged,
          mergedFromRemote: hadNewerRemote,
          newBlobIds,
          error: lsWrite.error || idbResult.error || 'Could not persist changes to browser storage.',
        };
      }
      if (!lsWrite.ok && stateStorageAvailable) {
        return {
          ok: false,
          partial: idbResult.ok,
          merged,
          mergedFromRemote: hadNewerRemote,
          newBlobIds,
          error: lsWrite.error,
        };
      }

      return {
        ok: true,
        merged,
        mergedFromRemote: hadNewerRemote,
        newBlobIds,
        error: null,
      };
    });
  }

  function loadSync(baseState) {
    if (!stateStorageAvailable || !storage) {
      return {
        state: baseState,
        restored: false,
        hasPendingBlobs: false,
        persistence: { stateStorage: false, mediaStorage: mediaStorageAvailable },
        warning: mediaStorageAvailable ? null : 'Local browser storage is unavailable; edits apply to this tab only.',
      };
    }

    const { ok, snapshot, corrupt } = readLocalStorageSnapshot();
    if (!ok) {
      return {
        state: baseState,
        restored: false,
        hasPendingBlobs: false,
        persistence: { stateStorage: false, mediaStorage: mediaStorageAvailable },
        warning: 'Could not read local browser storage; starting fresh.',
      };
    }
    if (corrupt) {
      return {
        state: baseState,
        restored: false,
        hasPendingBlobs: false,
        persistence: { stateStorage: true, mediaStorage: mediaStorageAvailable },
        warning: 'Saved local snapshot was unreadable; loaded the Carmel sample.',
      };
    }
    if (!snapshot) {
      return {
        state: baseState,
        restored: false,
        hasPendingBlobs: false,
        persistence: { stateStorage: true, mediaStorage: mediaStorageAvailable },
        warning: null,
      };
    }

    const pendingBlobIds = snapshot.userSources
      .map((s) => (typeof s.blobId === 'string' && s.blobId ? s.blobId : null))
      .filter(Boolean);

    const merged = applyWorkspaceSnapshot(baseState, snapshot, new Map());
    if (pendingBlobIds.length > 0 && mediaStorageAvailable) {
      const pendingSet = new Set(pendingBlobIds);
      for (const src of merged.sources) {
        if (src.blobId && pendingSet.has(src.blobId)) {
          if (src.kind === 'photo') src.mediaUnavailable = false;
          if (src.kind === 'voice' && src.audioState === 'blob-unavailable') src.audioState = 'loading-blob';
        }
      }
    }

    return {
      state: merged,
      restored: true,
      hasPendingBlobs: pendingBlobIds.length > 0,
      persistence: { stateStorage: true, mediaStorage: mediaStorageAvailable },
      warning: null,
    };
  }

  /**
   * Reconciles authoritative IndexedDB snapshot (if newer or richer than localStorage)
   * and hydrates all pending binary originals from IndexedDB 'blobs'.
   */
  async function hydrateDurable(liveState, baseStateFactory) {
    let changed = false;
    const idbSnap = await readIdbSnapshot();
    if (idbSnap) {
      const localSnap = serializeWorkspaceState(liveState, now);
      const idbHasDiff =
        idbSnap.revision > (localSnap.revision || 0) ||
        idbSnap.resetAtMs > (localSnap.resetAtMs || 0) ||
        idbSnap.userSources.some((rs) => !localSnap.userSources.some((ls) => ls.id === rs.id));
      if (idbHasDiff && typeof baseStateFactory === 'function') {
        const merged = mergeWorkspaceSnapshots(idbSnap, localSnap, now);
        reconcileLiveStateWithSnapshot(liveState, baseStateFactory(), merged);
        liveState._meta.revision = Math.max(idbSnap.revision || 0, liveState._meta.revision || 0);
        changed = true;
      }
    }
    const { updated, objectUrls } = await hydrateBlobs(liveState);
    return { updated: changed || updated, objectUrls };
  }

  async function hydrateBlobs(liveState, onlyBlobIds = null) {
    const objectUrls = [];
    if (!Array.isArray(liveState?.sources) || !urlApi?.createObjectURL) {
      return { updated: false, objectUrls };
    }
    const filterSet = Array.isArray(onlyBlobIds) ? new Set(onlyBlobIds) : null;
    const targets = liveState.sources.filter(
      (s) =>
        s &&
        s.isUserCapture &&
        typeof s.blobId === 'string' &&
        s.blobId &&
        (!filterSet || filterSet.has(s.blobId)) &&
        ((s.kind === 'voice' && !(typeof s.audioSrc === 'string' && s.audioSrc.startsWith('blob:'))) ||
          (s.kind === 'photo' && !(typeof s.media === 'string' && s.media.startsWith('blob:'))))
    );
    if (targets.length === 0) {
      return { updated: false, objectUrls };
    }
    let updated = false;
    for (const src of targets) {
      const blob = await getBlob(src.blobId);
      if (blob) {
        const objectUrl = urlApi.createObjectURL(blob);
        objectUrls.push(objectUrl);
        if (src.kind === 'voice') {
          src.audioSrc = objectUrl;
          src.audioState = 'local-blob';
        } else if (src.kind === 'photo') {
          src.media = objectUrl;
          src.mediaUnavailable = false;
        }
        updated = true;
      } else {
        if (src.kind === 'voice' && !src.audioSrc) {
          src.audioState = 'blob-unavailable';
          src.audioCaption =
            'Original local audio file is unavailable in this browser context. Written note remains intact.';
          updated = true;
        } else if (src.kind === 'photo' && !src.media) {
          src.mediaUnavailable = true;
          updated = true;
        }
      }
    }
    return { updated, objectUrls };
  }

  async function load(baseState) {
    const syncRes = loadSync(baseState);
    const { objectUrls } = await hydrateDurable(syncRes.state, () => structuredClone(baseState));
    return {
      ...syncRes,
      restored: syncRes.restored || syncRes.state._meta?.revision > 0,
      persistence: { stateStorage: stateStorageAvailable, mediaStorage: mediaStorageAvailable },
      objectUrls,
    };
  }

  function mergeExternalIntoLive(liveState, baseState) {
    const { snapshot: remote } = readLocalStorageSnapshot();
    if (!remote) return { changed: false, newBlobIds: [] };
    const localSnap = serializeWorkspaceState(liveState, now);
    const merged = mergeWorkspaceSnapshots(remote, localSnap, now);
    const { newBlobIds } = reconcileLiveStateWithSnapshot(liveState, baseState, merged);
    liveState._meta.revision = Math.max(remote.revision || 0, liveState._meta.revision || 0);
    return { changed: true, newBlobIds };
  }

  /**
   * Resets Carmel sample records, sample edits, sample confirmations, and sample plan choices
   * back to defaults while preserving the user's own captured records and durable IndexedDB blobs.
   */
  async function resetSample(liveState, freshBaseStateFactory) {
    return withExclusiveWriteLock(async () => {
      const iso = now();
      const freshBase = typeof freshBaseStateFactory === 'function' ? freshBaseStateFactory() : freshBaseStateFactory;
      const { snapshot: lsRemote } = readLocalStorageSnapshot();
      const idbRemote = await readIdbSnapshot();
      const localSnap = serializeWorkspaceState(liveState, () => iso);

      // Combine all known remote + local snapshots first so no user-captured records are dropped
      let combined = idbRemote;
      if (lsRemote) combined = combined ? mergeWorkspaceSnapshots(combined, lsRemote, () => iso) : lsRemote;
      combined = combined ? mergeWorkspaceSnapshots(combined, localSnap, () => iso) : localSnap;

      const latestRev = Math.max(lsRemote?.revision || 0, idbRemote?.revision || 0, localSnap.revision || 0);
      const maxSeenMs = Math.max(maxTimestampInSnapshot(combined), Date.parse(iso) || Date.now());
      const resetAtMs = maxSeenMs + 1;

      const preservedUserIds = new Set((combined?.userSources || []).map((s) => s.id));
      const preservedRemovedMeta = {};
      for (const [id, entry] of Object.entries(combined?.removedMeta || {})) {
        if (preservedUserIds.has(id)) preservedRemovedMeta[id] = { ...entry };
      }
      const preservedCorrections = {};
      const preservedCorrectionsMeta = {};
      for (const [id, meta] of Object.entries(combined?.correctionsMeta || {})) {
        if (preservedUserIds.has(id)) {
          preservedCorrectionsMeta[id] = { ...meta };
          if (!meta.reverted && combined.corrections?.[id]) {
            preservedCorrections[id] = { ...combined.corrections[id] };
          }
        }
      }

      const resetSnap = normalizeSnapshot({
        version: SCHEMA_VERSION,
        revision: latestRev + 1,
        savedAt: new Date(resetAtMs).toISOString(),
        resetAtMs,
        userSources: combined?.userSources || [],
        removedMeta: preservedRemovedMeta,
        extraPlanMeta: {},
        confirmedPlaces: structuredClone(freshBase.confirmedPlaces),
        confirmedPlacesMeta: { carmelriver: { updatedAtMs: 0 } },
        corrections: preservedCorrections,
        correctionsMeta: preservedCorrectionsMeta,
        sunriseChoice: 'mine',
        sunriseChoiceAtMs: resetAtMs,
        emptyWorkspace: false,
        emptyWorkspaceAtMs: resetAtMs,
        planBanner: null,
        planBannerAtMs: resetAtMs,
      });

      let idbError = null;
      const db = await openDb();
      if (db && db.objectStoreNames.contains(STATE_STORE)) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(STATE_STORE, 'readwrite');
            tx.objectStore(STATE_STORE).put({ id: STATE_RECORD_ID, snapshot: resetSnap });
            tx.oncomplete = () => resolve();
            tx.onerror = () => {
              idbError = tx.error?.message || 'Could not reset sample state in IndexedDB.';
              resolve();
            };
            tx.onabort = () => {
              idbError = tx.error?.message || 'IndexedDB sample reset aborted.';
              resolve();
            };
          } catch (err) {
            idbError = err?.message || 'Could not reset sample state in IndexedDB.';
            resolve();
          }
        });
      }

      const lsWrite = writeLocalStorageSnapshot(resetSnap);
      const { newBlobIds } = reconcileLiveStateWithSnapshot(liveState, freshBase, resetSnap);

      const err = !lsWrite.ok ? lsWrite.error : idbError;
      return { ok: !err, error: err, newBlobIds };
    });
  }

  async function clearAll() {
    return withExclusiveWriteLock(async () => {
      if (stateStorageAvailable && storage) {
        try {
          storage.removeItem(STORAGE_KEY);
        } catch {
          // ignore
        }
      }
      const db = await openDb();
      if (!db) return;
      const stores = [BLOB_STORE, ...(db.objectStoreNames.contains(STATE_STORE) ? [STATE_STORE] : [])];
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(stores, 'readwrite');
          for (const name of stores) tx.objectStore(name).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    });
  }

  return {
    get persistence() {
      return { stateStorage: stateStorageAvailable, mediaStorage: mediaStorageAvailable };
    },
    loadSync,
    hydrateDurable,
    hydrateBlobs,
    load,
    save,
    mergeExternalIntoLive,
    resetSample,
    putBlob,
    getBlob,
    clearAll,
  };
}
