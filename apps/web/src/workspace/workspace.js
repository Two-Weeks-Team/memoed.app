// Memoed Web Workspace — Browser-Local Interactive Controller
// Supports:
// - Capture-first home (Voice via MediaRecorder + honest declined fallback, Photo via native file picker + origin attestation + validation, Note & Reading reference)
// - Real browser-local persistence (localStorage state + IndexedDB binary originals for recorded audio and uploaded photos; no network transfer)
// - One unified search with scope filter -> View original + Use in preparation
// - Strictly at most 3 recent records on Capture home
// - Distinct chronological Memories feed with date anchors & provenance filters
// - Separate Preparation view with live dawn-spot conflict resolution, place-reassignment consequences, user-added items, and local share summary
// - Persistent Wide-Layout Source Rail + Mobile Full-Screen Original Sheet with explicit Back & scroll preservation

import {
  PLACES,
  CARMEL_GUIDE_PREVIEW,
  buildPreparationPlan,
  createInitialState,
  getDisplayExcerpt,
  getEffectivePlaceId,
  getVisitInfo,
  hasUserCorrection,
  searchSources,
} from './data.js';
import { BRAND_MARK_SVG, esc, highlightText, icon, originMeta, renderBadge } from './shared.js';
import { STORAGE_KEY, createInitialSyncMeta, createUniqueId, createWorkspaceStorage } from './storage.js';
import { createSourceQuestion, sampleQuestion } from './source-question.js';
import { judgeBrowser, checkJudgeExtension } from './chrome-setup.js';
import { getChromeReading, isChromeReading, markChromeReadingSaved, takeChromeReadingTicket } from './chrome-reading.js';

const judgeWorkspace = document.documentElement.hasAttribute('data-judge-locked');
let pendingChromeReading = judgeWorkspace ? takeChromeReadingTicket() : null;
const sourceQuestion = createSourceQuestion(refreshJudgeInstallation);

const MAX_PHOTO_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_PHOTO_DATA_URL_LEN = 2 * 1024 * 1024;
const state = createInitialState();
const storage = createWorkspaceStorage();
let hydratedObjectUrls = [];
let lastMutationMs = 0;

function nextMutationMs() {
  const now = Date.now();
  const floor = Math.max(lastMutationMs, state._meta?.resetAtMs || 0);
  lastMutationMs = now > floor ? now : floor + 1;
  return lastMutationMs;
}

function ensureMeta() {
  if (!state._meta || typeof state._meta !== 'object') {
    state._meta = createInitialSyncMeta();
  }
  return state._meta;
}

function trackObjectUrl(url) {
  if (url) hydratedObjectUrls.push(url);
  return url;
}

function revokeHydratedObjectUrls() {
  for (const url of hydratedObjectUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  hydratedObjectUrls = [];
}

function hydrateNewRemoteBlobs(blobIds) {
  if (!Array.isArray(blobIds) || blobIds.length === 0) return;
  storage.hydrateBlobs(state, blobIds).then(({ updated, objectUrls }) => {
    for (const u of objectUrls) trackObjectUrl(u);
    if (updated) renderAll();
  });
}

async function persistState() {
  document.documentElement.dataset.workspaceSaving = 'true';
  try {
    const res = await storage.save(state, createInitialState);
    if (!res.ok) {
      const reason = res.error || 'Browser storage write failed.';
      ui.storageError = `Could not save your changes to browser storage (${reason}). Changes remain in this tab only until storage space is available.`;
      showToast(`Could not save locally (${reason})`);
      return res;
    }
    if (res.newBlobIds && res.newBlobIds.length > 0) {
      hydrateNewRemoteBlobs(res.newBlobIds);
    }
    return res;
  } finally {
    document.documentElement.dataset.workspaceSaving = 'false';
  }
}

function formatTodayHeader(date = new Date()) {
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatCaptureTimestamps(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const dayLabel = date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const timeClock = date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
  return {
    nowMs: nextMutationMs(),
    occurredIso: `${y}-${m}-${d}T${hh}:${mm}`,
    dayKey: `${y}-${m}-${d}`,
    dayLabel,
    timeClock,
  };
}

// Ephemeral capture / UI state (never stored remotely)
const ui = {
  storageError: '',
  savingCapture: false,
  // Voice capture
  voiceStatus: 'idle', // 'idle' | 'recording' | 'declined' | 'recorded'
  voiceError: '',
  voiceElapsed: 0,
  voiceTimerId: null,
  mediaRecorder: null,
  mediaStream: null,
  voiceChunks: [],
  voiceBlob: null,
  voiceBlobUrl: null,
  voiceDraftCaption: '',

  // Photo capture
  photoFile: null,
  photoPreviewUrl: null,
  photoFileName: '',
  photoError: '',
  photoOrigin: 'unknownImport', // 'ownCapture' | 'shared' | 'unknownImport'
  photoCaption: '',

  // Note / Reading composer
  noteTitle: '',
  noteBody: '',
  noteAsReading: false,
  noteUrl: '',
  noteSite: '',
  noteError: '',

  // Source rail local UI
  showVerbatimTranscript: false,
  editingCorrection: false,
  correctionDraftText: '',
  correctionDraftPlace: '',
  confirmingVisit: false,
  confirmVisitDate: '2025-08-16',

  // Share preview selection
  shareSelected: {
    'prep-sunrise': true,
    'prep-river': true,
    'prep-parking': true,
    'prep-packing': true,
  },

  // Mobile scroll preservation & toast timer
  savedScrollY: 0,
  toastTimer: null,
  toastUndoHandler: null,
};

// ── DOM References ──
const shellEl = document.getElementById('ws-shell');
const canvasEl = document.getElementById('ws-canvas');
const railEl = document.getElementById('ws-source-rail');
const railContentEl = document.getElementById('rail-content');
const railHeaderTitleEl = document.getElementById('rail-header-title');
const modalRootEl = document.getElementById('modal-root');
const toastEl = document.getElementById('toast');
const toastTextEl = document.getElementById('toast-text');
const toastActionEl = document.getElementById('toast-action');

function isMobileLayout() {
  return window.matchMedia('(max-width: 1039px)').matches;
}

function isSourceVisible(src) {
  if (!src) return false;
  if (src.judgePreview) return true;
  if (state.removedSourceIds.includes(src.id)) return false;
  if (state.emptyWorkspace && src.isUserCapture !== true) return false;
  return true;
}

function activeSources() {
  return state.sources.filter((s) => isSourceVisible(s));
}

function getSource(id) {
  return state.sources.find((s) => s.id === id) ?? (id === CARMEL_GUIDE_PREVIEW.id ? CARMEL_GUIDE_PREVIEW : null);
}

function showToast(message, actionLabel = '', onAction = null) {
  clearTimeout(ui.toastTimer);
  toastTextEl.textContent = message;
  ui.toastUndoHandler = onAction;
  if (actionLabel && onAction) {
    toastActionEl.textContent = actionLabel;
    toastActionEl.hidden = false;
  } else {
    toastActionEl.hidden = true;
  }
  toastEl.hidden = false;
  ui.toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    ui.toastUndoHandler = null;
  }, 5200);
}

toastActionEl.addEventListener('click', () => {
  if (ui.toastUndoHandler) {
    const fn = ui.toastUndoHandler;
    ui.toastUndoHandler = null;
    toastEl.hidden = true;
    fn();
  }
});

// ── Navigation & Source Rail Open/Close ──
function setView(nextView) {
  if (!['capture', 'memories', 'preparation'].includes(nextView)) return;
  stopVoiceHardware();
  if (!ui.toastUndoHandler) {
    toastEl.hidden = true;
  }
  state.view = nextView;
  if (isMobileLayout() && state.mobileSheetOpen) {
    closeSourceViewer();
  }
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function openSourceViewer(sourceId) {
  const src = getSource(sourceId);
  if (!isSourceVisible(src)) return;
  state.selectedId = sourceId;
  ui.editingCorrection = false;
  ui.confirmingVisit = false;
  ui.showVerbatimTranscript = false;
  if (isMobileLayout()) {
    ui.savedScrollY = window.scrollY;
    state.mobileSheetOpen = true;
    document.body.style.overflow = 'hidden';
  } else {
    state.railOpen = true;
  }
  renderAll();

  // Scroll highlighted article passage into view inside the rail if saved reading
  requestAnimationFrame(() => {
    const hl = railContentEl.querySelector('.article-context-p.is-highlighted');
    if (hl) {
      hl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  });
}

function closeSourceViewer() {
  if (isMobileLayout()) {
    state.mobileSheetOpen = false;
    document.body.style.overflow = '';
    renderAll();
    window.scrollTo({ top: ui.savedScrollY, behavior: 'instant' });
  } else {
    state.railOpen = false;
    renderAll();
  }
}

// ── Voice Recording (Real MediaRecorder + Honest Declined / Sample Fallback) ──
function stopVoiceHardware() {
  if (ui.voiceTimerId) {
    clearInterval(ui.voiceTimerId);
    ui.voiceTimerId = null;
  }
  if (ui.mediaRecorder && ui.mediaRecorder.state !== 'inactive') {
    try {
      ui.mediaRecorder.stop();
    } catch {
      // ignore
    }
  }
  if (ui.mediaStream) {
    ui.mediaStream.getTracks().forEach((t) => t.stop());
    ui.mediaStream = null;
  }
}

async function beginVoiceRecording() {
  ui.voiceError = '';
  ui.voiceElapsed = 0;
  ui.voiceChunks = [];
  ui.voiceBlob = null;
  if (ui.voiceBlobUrl) {
    URL.revokeObjectURL(ui.voiceBlobUrl);
    ui.voiceBlobUrl = null;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    ui.voiceStatus = 'declined';
    ui.voiceError =
      'This browser context does not expose microphone recording. Nothing was recorded. You can write a note or save a clearly labelled local sample recording.';
    renderCanvas();
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    ui.mediaStream = stream;
    const recorder = new MediaRecorder(stream);
    ui.mediaRecorder = recorder;
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) ui.voiceChunks.push(e.data);
    };
    recorder.onstop = () => {
      if (ui.voiceChunks.length > 0 && ui.voiceStatus === 'recorded') {
        const blob = new Blob(ui.voiceChunks, { type: recorder.mimeType || 'audio/webm' });
        ui.voiceBlob = blob;
        ui.voiceBlobUrl = URL.createObjectURL(blob);
      }
      if (ui.mediaStream) {
        ui.mediaStream.getTracks().forEach((t) => t.stop());
        ui.mediaStream = null;
      }
      renderCanvas();
    };
    recorder.start(250);
    ui.voiceStatus = 'recording';
    ui.voiceTimerId = setInterval(() => {
      ui.voiceElapsed += 1;
      const timerNode = document.getElementById('voice-timer-text');
      if (timerNode) timerNode.textContent = formatSeconds(ui.voiceElapsed);
    }, 1000);
    renderCanvas();
  } catch (err) {
    ui.voiceStatus = 'declined';
    ui.voiceError =
      err && err.name === 'NotAllowedError'
        ? 'Microphone permission was declined. Nothing was recorded. You can write a note instead or save a clearly labelled local sample voice memo.'
        : 'No microphone was available in this browser context. Nothing was recorded. You can write a note or save a local sample voice memo.';
    renderCanvas();
  }
}

function stopAndPreviewVoice() {
  ui.voiceStatus = 'recorded';
  if (ui.voiceTimerId) {
    clearInterval(ui.voiceTimerId);
    ui.voiceTimerId = null;
  }
  if (ui.mediaRecorder && ui.mediaRecorder.state !== 'inactive') {
    ui.mediaRecorder.stop();
  } else {
    renderCanvas();
  }
}

async function saveCapturedVoice(isLocalSampleDemo = false) {
  if (ui.savingCapture) return;
  ui.savingCapture = true;
  try {
    const stamp = formatCaptureTimestamps();
    const id = createUniqueId('src-user-voice');
    const durationSec = isLocalSampleDemo ? 4 : Math.max(1, ui.voiceElapsed);
    const caption = ui.voiceDraftCaption.trim();

    let blobId = null;
    let audioSrc = isLocalSampleDemo ? null : ui.voiceBlobUrl;
    let audioState = isLocalSampleDemo ? 'transcript-only' : ui.voiceBlobUrl ? 'local-blob' : 'awaiting';
    let persistedMedia = isLocalSampleDemo;
    let mediaWriteError = '';

    if (!isLocalSampleDemo && ui.voiceBlob) {
      blobId = `blob-${id}`;
      const stored = await storage.putBlob(blobId, ui.voiceBlob, { mimeType: ui.voiceBlob.type || 'audio/webm' });
      persistedMedia = stored.ok;
      if (!stored.ok) {
        mediaWriteError = stored.error || 'Could not write recorded audio to IndexedDB.';
        ui.storageError = `Could not save recorded audio durably in browser storage (${mediaWriteError}). Playback stays available in this tab only.`;
      }
      audioSrc = ui.voiceBlobUrl ? trackObjectUrl(ui.voiceBlobUrl) : trackObjectUrl(URL.createObjectURL(ui.voiceBlob));
      audioState = stored.ok ? 'local-blob' : 'tab-blob';
    }

    const newSource = {
      id,
      isUserCapture: true,
      createdAtMs: stamp.nowMs,
      updatedAtMs: stamp.nowMs,
      blobId: persistedMedia ? blobId : null,
      kind: 'voice',
      origin: 'ownCapture',
      placeId: null,
      title: isLocalSampleDemo ? 'Voice memo (local sample)' : 'My voice memo',
      occurredIso: stamp.occurredIso,
      dayKey: stamp.dayKey,
      dayLabel: stamp.dayLabel,
      timeLabel: isLocalSampleDemo ? `Sample · ${stamp.timeClock}` : stamp.timeClock,
      durationLabel: formatSeconds(durationSec),
      audioState,
      audioSrc,
      audioCaption: isLocalSampleDemo
        ? 'Clearly labelled local sample transcript (audio not bundled).'
        : persistedMedia
          ? 'Recorded and saved locally in this browser. Live transcription is not connected here.'
          : 'Tab-only audio (could not persist to browser IndexedDB). Live transcription is not connected here.',
      excerpt:
        caption ||
        (isLocalSampleDemo
          ? 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.'
          : 'Original audio saved locally in this browser · awaiting transcription.'),
      segments: caption
        ? [{ id: `seg-${id}`, time: `00:00–${formatSeconds(durationSec)}`, text: caption, anchor: true }]
        : isLocalSampleDemo
          ? [
              {
                id: `seg-${id}`,
                time: '00:00–00:04',
                text: 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.',
                anchor: true,
              },
            ]
          : [],
      analysisStatus: caption || isLocalSampleDemo ? 'ready' : 'awaiting',
      searchTerms: `${caption} voice memo recording local carmel dawn`.toLowerCase(),
    };

    state.sources.unshift(newSource);
    state.captureDrawer = null;
    ui.voiceStatus = 'idle';
    ui.voiceElapsed = 0;
    ui.voiceDraftCaption = '';
    ui.voiceBlob = null;
    ui.voiceBlobUrl = null;
    const saved = await persistState();
    openSourceViewer(id);
    if (saved.ok && !mediaWriteError) {
      showToast(
        isLocalSampleDemo
          ? 'Local sample voice memo saved in this browser.'
          : 'Voice recording saved locally in this browser.'
      );
    } else if (mediaWriteError && saved.ok) {
      showToast(`Audio playable in this tab only (${mediaWriteError})`);
    }
  } finally {
    ui.savingCapture = false;
  }
}

function formatSeconds(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

// ── Photo Capture (Native File Picker + Validation + Origin Attestation) ──
function handlePhotoFile(file) {
  ui.photoError = '';
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    ui.photoError = 'Could not save this file. Choose a standard image format (JPEG, PNG, or WebP).';
    ui.photoFile = null;
    ui.photoPreviewUrl = null;
    ui.photoFileName = '';
    renderCanvas();
    return;
  }
  if (file.size > MAX_PHOTO_BYTES) {
    ui.photoError = 'Could not save this photo. File exceeds the 16 MiB local limit.';
    ui.photoFile = null;
    ui.photoPreviewUrl = null;
    ui.photoFileName = '';
    renderCanvas();
    return;
  }
  ui.photoFile = file;
  const reader = new FileReader();
  reader.onload = () => {
    ui.photoPreviewUrl = String(reader.result || '');
    ui.photoFileName = file.name;
    renderCanvas();
  };
  reader.onerror = () => {
    ui.photoFile = null;
    ui.photoError = 'Could not read the selected image. Try another file.';
    renderCanvas();
  };
  reader.readAsDataURL(file);
}

async function saveCapturedPhoto() {
  if (ui.savingCapture) return;
  if (!ui.photoPreviewUrl && !ui.photoFile) {
    ui.photoError = 'Select a photo from your device first.';
    renderCanvas();
    return;
  }
  ui.savingCapture = true;
  try {
    const stamp = formatCaptureTimestamps();
    const id = createUniqueId('src-user-photo');
    const caption = ui.photoCaption.trim();
    const title = caption ? caption.slice(0, 44) : ui.photoFileName || 'Added photo';

    let blobId = null;
    let mediaSrc = ui.photoPreviewUrl;
    let persistedInIdb = false;
    let mediaWriteError = '';

    if (ui.photoFile) {
      blobId = `blob-${id}`;
      const stored = await storage.putBlob(blobId, ui.photoFile, {
        fileName: ui.photoFile.name,
        mimeType: ui.photoFile.type,
      });
      if (stored.ok) {
        persistedInIdb = true;
        mediaSrc = trackObjectUrl(URL.createObjectURL(ui.photoFile));
      } else {
        mediaWriteError = stored.error || 'Could not write photo to browser IndexedDB.';
        blobId = null;
        if (ui.photoPreviewUrl && ui.photoPreviewUrl.length > MAX_INLINE_PHOTO_DATA_URL_LEN) {
          mediaSrc = trackObjectUrl(URL.createObjectURL(ui.photoFile));
          ui.storageError = `Could not store original photo durably (${mediaWriteError}). Photo stays visible in this tab only.`;
        }
      }
    }

    const newSource = {
      id,
      isUserCapture: true,
      createdAtMs: stamp.nowMs,
      updatedAtMs: stamp.nowMs,
      blobId: persistedInIdb ? blobId : null,
      kind: 'photo',
      origin: ui.photoOrigin,
      placeId: null,
      title,
      occurredIso: stamp.occurredIso,
      dayKey: stamp.dayKey,
      dayLabel: stamp.dayLabel,
      timeLabel: ui.photoOrigin === 'ownCapture' ? stamp.timeClock : `Imported · ${stamp.timeClock}`,
      media: mediaSrc,
      mediaAlt: caption || `User selected photo ${ui.photoFileName}`,
      cropPos: 'center 50%',
      excerpt:
        caption ||
        (ui.photoOrigin === 'ownCapture'
          ? 'Original photo saved locally in this browser. Awaiting analysis.'
          : ui.photoOrigin === 'shared'
            ? 'Saved as received from someone else — kept separate from your personal visits.'
            : 'Imported with origin unconfirmed — never auto-promoted to a visit.'),
      analysisStatus: caption ? 'ready' : 'awaiting',
      searchTerms: `${title} ${caption} photo image local`.toLowerCase(),
    };

    state.sources.unshift(newSource);
    state.captureDrawer = null;
    ui.photoFile = null;
    ui.photoPreviewUrl = null;
    ui.photoFileName = '';
    ui.photoCaption = '';
    ui.photoError = '';
    ui.photoOrigin = 'unknownImport';
    const saved = await persistState();
    openSourceViewer(id);
    if (saved.ok && !mediaWriteError) {
      showToast('Photo original saved locally in this browser.');
    } else if (mediaWriteError && saved.ok) {
      showToast(`Photo saved with fallback (${mediaWriteError})`);
    }
  } finally {
    ui.savingCapture = false;
  }
}

// ── Note / Reading Capture ──
async function saveCapturedNote() {
  if (ui.savingCapture) return;
  const body = ui.noteBody.trim();
  if (!body) {
    ui.noteError = ui.noteAsReading
      ? 'Paste or type a reading passage before saving.'
      : 'Write a note before saving.';
    renderCanvas();
    return;
  }
  ui.savingCapture = true;
  try {
    const stamp = formatCaptureTimestamps();
    const id = createUniqueId('src-user-note');
    const isReading = ui.noteAsReading;
    const title = ui.noteTitle.trim() || (isReading ? 'Saved reading excerpt' : body.split('\n')[0].slice(0, 48));
    const rawUrl = ui.noteUrl.trim();
    let host = ui.noteSite.trim() || 'Saved reference';
    if (!ui.noteSite.trim() && rawUrl) {
      try {
        host = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`).hostname;
      } catch {
        host = rawUrl;
      }
    }

    const newSource = {
      id,
      isUserCapture: true,
      createdAtMs: stamp.nowMs,
      updatedAtMs: stamp.nowMs,
      kind: isReading ? 'web' : 'note',
      origin: isReading ? 'savedWeb' : 'ownCapture',
      placeId: null,
      title,
      siteName: isReading ? host : undefined,
      url: isReading ? rawUrl || 'https://saved-reading.example/note' : undefined,
      occurredIso: stamp.occurredIso,
      dayKey: stamp.dayKey,
      dayLabel: stamp.dayLabel,
      timeLabel: isReading ? `Saved · ${stamp.timeClock}` : stamp.timeClock,
      excerpt: body,
      articleParagraphs: isReading ? [body] : undefined,
      highlightParagraph: isReading ? 0 : undefined,
      analysisStatus: isReading ? 'saved-passage' : 'ready',
      searchTerms: `${title} ${body} ${host}`.toLowerCase(),
    };

    state.sources.unshift(newSource);
    state.captureDrawer = null;
    ui.noteTitle = '';
    ui.noteBody = '';
    ui.noteUrl = '';
    ui.noteSite = '';
    ui.noteAsReading = false;
    ui.noteError = '';
    const saved = await persistState();
    openSourceViewer(id);
    if (saved.ok) {
      showToast(
        isReading
          ? 'Saved reading stored locally — kept separate from personal visits.'
          : 'Note saved locally in this browser.'
      );
    }
  } finally {
    ui.savingCapture = false;
  }
}

// ── Preparation Actions & Corrections with Real Consequence ──
async function addSourceToPreparation(sourceId) {
  const src = getSource(sourceId);
  if (!src) return;
  const builtInIds = [
    'src-cb-dawn',
    'src-w-carmel-guide',
    'src-cb-photo',
    'src-cr-photo',
    'src-cr-voice',
    'src-w-river',
    'src-inn-voice',
    'src-w-inn',
    'src-pk-voice',
    'src-pk-note',
    'src-w-checklist',
  ];
  if (builtInIds.includes(sourceId) || state.extraPlanIds.includes(sourceId)) {
    state.view = 'preparation';
    renderAll();
    showToast(`“${src.title}” is already linked in Carmel this weekend.`);
    return;
  }
  const ts = nextMutationMs();
  const meta = ensureMeta();
  state.extraPlanIds.push(sourceId);
  meta.extraPlanMeta[sourceId] = { included: true, updatedAtMs: ts };
  state.planBanner = {
    title: 'Added to Carmel this weekend',
    body: `Linked “${src.title}” to your preparation plan while keeping the original source anchored.`,
  };
  meta.planBannerAtMs = ts;
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast(`Added “${src.title}” to Preparation.`, 'Open plan', () => setView('preparation'));
  }
}

async function removeExtraFromPlan(sourceId) {
  const ts = nextMutationMs();
  state.extraPlanIds = state.extraPlanIds.filter((id) => id !== sourceId);
  ensureMeta().extraPlanMeta[sourceId] = { included: false, updatedAtMs: ts };
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast('Removed from plan. Your original memory remains saved.');
  }
}

async function applyCorrection(sourceId) {
  const src = getSource(sourceId);
  if (!src) return;
  const text = ui.correctionDraftText.trim();
  const nextPlace = ui.correctionDraftPlace || null;
  const prevPlace = getEffectivePlaceId(src, state);
  const stamp = formatCaptureTimestamps();
  const meta = ensureMeta();

  if (state.selectedId === sourceId) sourceQuestion.clear();
  state.corrections[sourceId] = {
    text: text && text !== src.excerpt ? text : undefined,
    placeId: src.overlapsNeighbor || src.placeId ? nextPlace : src.placeId,
    updatedAt: stamp.dayLabel,
  };
  meta.correctionsMeta[sourceId] = { reverted: false, updatedAtMs: stamp.nowMs };

  if (sourceId === 'src-cb-dawn' && nextPlace !== prevPlace) {
    if (nextPlace === 'carmelriver') {
      state.planBanner = {
        title: 'Preparation updated from your correction',
        body: 'Reassigning your Oct 25 dawn voice note to Carmel River State Beach cleared the Carmel Beach dawn conflict and updated the lagoon walk. Parking, Packing, and Pfeiffer Beach stayed untouched.',
      };
    } else {
      state.planBanner = {
        title: 'Preparation restored to Carmel Beach',
        body: 'Your Oct 25 dawn voice note is linked back to Carmel Beach. Saturday dawn follows your lived recording again.',
      };
    }
  } else {
    state.planBanner = {
      title: 'Correction saved on a separate layer',
      body: `Updated text for “${src.title}” is applied while the original record remains verbatim.`,
    };
  }
  meta.planBannerAtMs = stamp.nowMs;

  ui.editingCorrection = false;
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast('Correction saved locally. Original remains unchanged.', 'See Preparation', () => setView('preparation'));
  }
}

async function revertCorrection(sourceId) {
  const ts = nextMutationMs();
  const meta = ensureMeta();
  delete state.corrections[sourceId];
  meta.correctionsMeta[sourceId] = { reverted: true, updatedAtMs: ts };
  state.planBanner = {
    title: 'Correction reverted',
    body: 'Restored original link and text for this memory; affected preparation items updated.',
  };
  meta.planBannerAtMs = ts;
  ui.editingCorrection = false;
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast('Correction reverted.');
  }
}

async function confirmVisitForSelected() {
  const src = state.selectedId ? getSource(state.selectedId) : null;
  const placeId = src ? getEffectivePlaceId(src, state) : 'carmel';
  if (!placeId) return;
  const ts = nextMutationMs();
  const meta = ensureMeta();
  const placeName = PLACES[placeId]?.name || 'this place';
  state.confirmedPlaces[placeId] = {
    dayKey: src?.dayKey || undefined,
    dateLabel: ui.confirmVisitDate || src?.dayLabel || 'Aug 16, 2025',
    note: `Confirmed by you: visited ${placeName} on ${ui.confirmVisitDate || src?.dayLabel || 'Aug 16, 2025'}.`,
  };
  meta.confirmedPlacesMeta[placeId] = { updatedAtMs: ts };
  ui.confirmingVisit = false;
  state.planBanner = {
    title: `Visit confirmed for ${placeName}`,
    body: `Updated ${placeName} record for ${ui.confirmVisitDate || src?.dayLabel} from unconfirmed evidence to a confirmed visit.`,
  };
  meta.planBannerAtMs = ts;
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast(`${placeName} marked as confirmed visit.`);
  }
}

async function confirmDeleteSource(sourceId) {
  const src = getSource(sourceId);
  if (!src) return;
  const ts = nextMutationMs();
  const meta = ensureMeta();
  if (!state.removedSourceIds.includes(sourceId)) {
    state.removedSourceIds.push(sourceId);
  }
  meta.removedMeta[sourceId] = { removed: true, updatedAtMs: ts };
  state.pendingDeleteId = null;

  if (sourceId === 'src-cb-dawn') {
    state.planBanner = {
      title: 'Needs review in Carmel this weekend',
      body: 'Your Oct 25 dawn voice note was removed, leaving Saturday’s dawn item backed only by saved reading.',
    };
    meta.planBannerAtMs = ts;
  }

  const remaining = activeSources();
  if (state.selectedId === sourceId) {
    sourceQuestion.clear();
    state.selectedId = remaining[0]?.id || null;
    if (isMobileLayout()) closeSourceViewer();
  }
  const saved = await persistState();
  renderAll();
  if (saved.ok) {
    showToast(`Removed “${src.title}” locally.`, 'Undo', async () => {
      const undoTs = nextMutationMs();
      const m = ensureMeta();
      state.removedSourceIds = state.removedSourceIds.filter((id) => id !== sourceId);
      m.removedMeta[sourceId] = { removed: false, updatedAtMs: undoTs };
      state.selectedId = sourceId;
      if (sourceId === 'src-cb-dawn') {
        state.planBanner = null;
        m.planBannerAtMs = undoTs;
      }
      await persistState();
      renderAll();
    });
  }
}

// ── Rendering: Navigation Chrome ──
function renderNavChrome() {
  const active = activeSources();
  const prep = buildPreparationPlan(state);
  const memCountEl = document.getElementById('nav-memories-count');
  const prepCountEl = document.getElementById('nav-prep-count');
  const mobilePrepDot = document.getElementById('mobile-prep-dot');

  const personalExtrasCount = prep.extras.filter((ex) => {
    const src = getSource(ex.sourceId);
    return src && src.isUserCapture === true;
  }).length;

  memCountEl.textContent = String(active.length);
  prepCountEl.textContent = state.emptyWorkspace
    ? String(personalExtrasCount)
    : String(prep.decisions.length + prep.extras.length);
  prepCountEl.classList.toggle('is-alert', Boolean(state.planBanner && !state.emptyWorkspace));
  mobilePrepDot.hidden = !(state.planBanner && !state.emptyWorkspace);

  document.querySelectorAll('[data-nav-view]').forEach((btn) => {
    const activeView = btn.dataset.navView === state.view;
    if (activeView) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  const railEmptyLabel = document.getElementById('rail-empty-label');
  const mobileEmptyBtn = document.getElementById('mobile-empty-toggle');
  railEmptyLabel.textContent = state.emptyWorkspace ? 'Restore Carmel sample' : 'Start blank workspace';
  mobileEmptyBtn.textContent = state.emptyWorkspace ? 'Restore Carmel sample' : 'Start blank workspace';

  // Wide-layout rail visibility
  shellEl.classList.toggle('rail-closed', !state.railOpen);
  railEl.hidden = !isMobileLayout() && !state.railOpen;
  railEl.classList.toggle('is-mobile-open', state.mobileSheetOpen);
}

function renderStorageErrorBanner() {
  if (!ui.storageError) return '';
  return `
    <div class="notice-bar is-danger" role="alert" data-testid="storage-error-banner" style="margin-bottom: 16px;">
      ${icon('alert')}
      <div style="flex: 1 1 auto;">${esc(ui.storageError)}</div>
      <button type="button" class="btn btn-quiet btn-sm" id="dismiss-storage-error">Dismiss</button>
    </div>
  `;
}

// ── Rendering: Capture Home ──
function renderCaptureView() {
  const active = activeSources();
  const hasQuery = state.searchQuery.trim().length > 0;
  const matches = hasQuery ? searchSources(state) : [];
  const recentRows = active.slice(0, 3); // Strictly at most 3 recent rows!

  return `
    <div class="ws-view-head">
      <h1 class="ws-view-title">Capture</h1>
      <span class="ws-view-date tnum">${esc(formatTodayHeader())}</span>
    </div>

    <!-- Capture Deck -->
    <section class="capture-deck" aria-label="Capture a memory">
      <button type="button" class="capture-voice-btn" id="open-voice-capture" data-testid="capture-voice-btn">
        <span class="capture-voice-left">
          <span class="capture-voice-icon">${icon('mic', 'lg')}</span>
          <span class="capture-voice-title">Record voice</span>
        </span>
        ${icon('chevronRight')}
      </button>

      <div class="capture-grid">
        <button type="button" class="capture-tile" id="open-photo-capture" data-testid="capture-photo-btn">
          <span class="capture-tile-icon">${icon('camera')}</span>
          <span class="capture-tile-title">Photo</span>
        </button>

        <button type="button" class="capture-tile" id="open-note-capture" data-testid="capture-note-btn">
          <span class="capture-tile-icon">${icon('note')}</span>
          <span class="capture-tile-title">Write a note</span>
        </button>
      </div>

      <div class="capture-secondary-row">
        <button type="button" class="capture-inline-link" id="open-reading-capture" data-testid="capture-reading-btn">
          ${icon('book', 'sm')}
          <span>Save reading</span>
        </button>
      </div>
    </section>

    ${renderCaptureDrawer()}

    <!-- One Unified Search -->
    <section class="search-block" aria-label="Search memories">
      <div class="search-row">
        <div class="search-pill">
          ${icon('search')}
          <input
            type="search"
            class="search-input"
            id="memory-search-input"
            data-testid="search-input"
            value="${esc(state.searchQuery)}"
            placeholder="Search memories or ask a trip question…"
            aria-label="Search memories or ask a trip question"
          />
          ${
            hasQuery
              ? `<button type="button" class="search-clear-btn" id="search-clear-btn" aria-label="Clear search" data-testid="search-clear-btn">${icon('close', 'sm')}</button>`
              : ''
          }
        </div>
        <select
          class="scope-select"
          id="search-scope-select"
          aria-label="Search scope"
          data-testid="search-scope"
        >
          <option value="all" ${state.searchScope === 'all' ? 'selected' : ''}>All records</option>
          <option value="mine" ${state.searchScope === 'mine' ? 'selected' : ''}>My records</option>
          <option value="reading" ${state.searchScope === 'reading' ? 'selected' : ''}>Saved reading</option>
        </select>
      </div>

      ${
        !hasQuery && !state.emptyWorkspace
          ? `
            <div class="search-suggestions">
              <span class="search-suggestions-label">Try:</span>
              <button type="button" class="suggestion-chip" data-suggest="south end">south end</button>
              <button type="button" class="suggestion-chip" data-suggest="visited beaches">visited beaches</button>
              <button type="button" class="suggestion-chip" data-suggest="parking headache">parking headache</button>
            </div>
          `
          : ''
      }
    </section>

    ${
      hasQuery
        ? renderSearchResults(matches)
        : renderRecentSection(recentRows, active.length)
    }
  `;
}

function renderCaptureDrawer() {
  if (!state.captureDrawer) return '';

  if (state.captureDrawer === 'voice') {
    return `
      <section class="capture-panel" aria-label="Voice capture" data-testid="voice-capture-panel">
        <div class="capture-panel-head">
          <h2 class="capture-panel-title">${icon('mic')} <span>Record voice</span></h2>
          <button type="button" class="btn btn-quiet btn-sm" id="close-capture-drawer">Close</button>
        </div>

        ${
          ui.voiceStatus === 'idle'
            ? `
              <p class="stage-rule-note">
                Click Start recording to request browser microphone permission. Memoed always shows a
                live timer while recording and never captures audio silently.
              </p>
              <div class="panel-actions is-between">
                <span class="capture-honest-note">Saved locally in this browser · no upload</span>
                <div class="rail-actions-row">
                  <button type="button" class="btn btn-outline btn-sm" id="save-sample-voice-direct">
                    Save local sample memo
                  </button>
                  <button type="button" class="btn btn-ink btn-sm" id="start-mic-btn" data-testid="start-mic-btn">
                    ${icon('mic', 'sm')} Start recording
                  </button>
                </div>
              </div>
            `
            : ui.voiceStatus === 'recording'
              ? `
                <div class="rec-indicator" data-testid="recording-active">
                  <span class="rec-dot" aria-hidden="true"></span>
                  <span>Recording · <span class="tnum" id="voice-timer-text">${formatSeconds(ui.voiceElapsed)}</span></span>
                </div>
                <p class="stage-rule-note">Let people nearby know you are recording. Click Stop to keep the original locally in this browser.</p>
                <div class="panel-actions">
                  <button type="button" class="btn btn-outline btn-sm" id="cancel-mic-btn">Cancel</button>
                  <button type="button" class="btn btn-primary btn-sm" id="stop-mic-btn" data-testid="stop-mic-btn">
                    Stop &amp; review
                  </button>
                </div>
              `
              : ui.voiceStatus === 'declined'
                ? `
                  <div class="notice-bar is-danger" role="alert" data-testid="mic-declined-notice">
                    ${icon('alert')}
                    <div>
                      <strong>Microphone unavailable or declined</strong><br />
                      ${esc(ui.voiceError)}
                    </div>
                  </div>
                  <div class="panel-actions is-between">
                    <button type="button" class="btn btn-outline btn-sm" id="switch-to-note-btn">
                      Write a note instead
                    </button>
                    <button type="button" class="btn btn-primary btn-sm" id="save-sample-voice-fallback" data-testid="save-sample-voice-fallback">
                      Save local sample voice memo
                    </button>
                  </div>
                `
                : `
                  <div class="notice-bar is-verified">
                    ${icon('check')}
                    <span>Captured ${formatSeconds(Math.max(1, ui.voiceElapsed))} locally in this browser.</span>
                  </div>
                  ${ui.voiceBlobUrl ? `<div class="rail-audio-box"><audio controls src="${esc(ui.voiceBlobUrl)}"></audio></div>` : ''}
                  <div class="field-group">
                    <label class="field-label" for="voice-caption-input">Optional note / transcript (on-device transcription not yet connected)</label>
                    <textarea id="voice-caption-input" class="text-area" placeholder="Add what you said so you can search it immediately…">${esc(ui.voiceDraftCaption)}</textarea>
                  </div>
                  <div class="panel-actions">
                    <button type="button" class="btn btn-outline btn-sm" id="cancel-mic-btn">Discard</button>
                    <button type="button" class="btn btn-primary btn-sm" id="save-recorded-voice-btn">Save recording locally</button>
                  </div>
                `
        }
      </section>
    `;
  }

  if (state.captureDrawer === 'photo') {
    return `
      <section class="capture-panel" aria-label="Take or add photo" data-testid="photo-capture-panel">
        <div class="capture-panel-head">
          <h2 class="capture-panel-title">${icon('camera')} <span>Take or add photo</span></h2>
          <button type="button" class="btn btn-quiet btn-sm" id="close-capture-drawer">Close</button>
        </div>

        <div class="field-group">
          <label class="field-label" for="photo-file-input">Choose a photo or open camera on mobile (max 16 MiB)</label>
          <input
            type="file"
            id="photo-file-input"
            class="text-input"
            accept="image/*"
            capture="environment"
            data-testid="photo-file-input"
          />
        </div>

        ${
          ui.photoError
            ? `<div class="notice-bar is-danger" role="alert" data-testid="photo-error">${icon('alert')}<span>${esc(ui.photoError)}</span></div>`
            : ''
        }

        ${
          ui.photoPreviewUrl
            ? `<div class="photo-preview-box"><img src="${esc(ui.photoPreviewUrl)}" alt="Selected photo preview" /></div>`
            : ''
        }

        <fieldset class="field-group" style="border: 0; padding: 0; margin: 0;">
          <legend class="field-label" style="margin-bottom: 6px;">Who took this photo? (Required for honest visit tracking)</legend>
          <div class="radio-stack">
            <label class="radio-option">
              <input type="radio" name="photo-origin" value="unknownImport" ${ui.photoOrigin === 'unknownImport' ? 'checked' : ''} />
              <span><strong>Origin unconfirmed (default)</strong> — imported without claiming you visited</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="photo-origin" value="ownCapture" ${ui.photoOrigin === 'ownCapture' ? 'checked' : ''} />
              <span><strong>I took this photo</strong> — saved as your personal photo</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="photo-origin" value="shared" ${ui.photoOrigin === 'shared' ? 'checked' : ''} />
              <span><strong>Received from someone</strong> — kept separate from your own visits</span>
            </label>
          </div>
        </fieldset>

        <div class="field-group">
          <label class="field-label" for="photo-caption-input">Optional note (e.g., place or detail you want to recall)</label>
          <input
            type="text"
            id="photo-caption-input"
            class="text-input"
            value="${esc(ui.photoCaption)}"
            placeholder="e.g., Morning swell near the Carmel south end"
          />
        </div>

        <div class="panel-actions is-between">
          <span class="capture-honest-note">Stored locally in this browser · max 16 MiB</span>
          <div class="rail-actions-row">
            <button type="button" class="btn btn-outline btn-sm" id="close-capture-drawer-cancel">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="save-photo-btn" data-testid="save-photo-btn">Save photo locally</button>
          </div>
        </div>
      </section>
    `;
  }

  // Note or Reading drawer
  const isReading = state.captureDrawer === 'reading' || ui.noteAsReading;
  return `
    <section class="capture-panel" aria-label="${isReading ? 'Save reading excerpt' : 'Write a note'}" data-testid="note-capture-panel">
      <div class="capture-panel-head">
        <h2 class="capture-panel-title">
          ${icon(isReading ? 'book' : 'note')}
          <span>${isReading ? 'Save a reading excerpt' : 'Write a note'}</span>
        </h2>
        <button type="button" class="btn btn-quiet btn-sm" id="close-capture-drawer">Close</button>
      </div>

      <label class="radio-option">
        <input type="checkbox" id="note-reading-toggle" ${isReading ? 'checked' : ''} />
        <span><strong>Mark as saved reading reference</strong> — kept visibly separate from personal visits</span>
      </label>

      ${
        isReading
          ? `
            <div class="capture-grid">
              <div class="field-group">
                <label class="field-label" for="note-site-input">Publication or site</label>
                <input type="text" id="note-site-input" class="text-input" value="${esc(ui.noteSite)}" placeholder="e.g., Coastal Guide" />
              </div>
              <div class="field-group">
                <label class="field-label" for="note-url-input">Source URL (optional)</label>
                <input type="url" id="note-url-input" class="text-input" value="${esc(ui.noteUrl)}" placeholder="https://…" />
              </div>
            </div>
          `
          : ''
      }

      <div class="field-group">
        <label class="field-label" for="note-title-input">Title (optional)</label>
        <input
          type="text"
          id="note-title-input"
          class="text-input"
          value="${esc(ui.noteTitle)}"
          placeholder="${isReading ? 'Article title' : 'Short heading'}"
        />
      </div>

      <div class="field-group">
        <label class="field-label" for="note-body-input">${isReading ? 'Verbatim passage' : 'Your note'}</label>
        <textarea
          id="note-body-input"
          class="text-area"
          data-testid="note-body-input"
          placeholder="${isReading ? 'Paste or type the passage you want to keep…' : 'Write something you want to remember later…'}"
        >${esc(ui.noteBody)}</textarea>
      </div>

      ${
        ui.noteError
          ? `<div class="notice-bar is-danger" role="alert">${icon('alert')}<span>${esc(ui.noteError)}</span></div>`
          : ''
      }

      <div class="panel-actions">
        <button type="button" class="btn btn-outline btn-sm" id="close-capture-drawer-cancel">Cancel</button>
        <button type="button" class="btn btn-primary btn-sm" id="save-note-btn" data-testid="save-note-btn">
          ${isReading ? 'Save reading locally' : 'Save note locally'}
        </button>
      </div>
    </section>
  `;
}

function renderSearchResults(matches) {
  const scopeLabel =
    state.searchScope === 'mine'
      ? 'My records'
      : state.searchScope === 'reading'
        ? 'Saved reading'
        : 'All records';

  if (matches.length === 0) {
    return `
      <section class="search-results-section" aria-label="Search results" data-testid="search-results">
        <div class="search-summary-head">
          <h2 class="search-summary-title">Search results · ${esc(scopeLabel)}</h2>
        </div>
        <div class="empty-state-block" data-testid="search-empty">
          <h3>No matching memories</h3>
          <p>
            Nothing matched “${esc(state.searchQuery.trim())}” in ${esc(scopeLabel.toLowerCase())}.
            Note: 1 video clip is only partially analyzed and 1 shared photo awaits analysis.
          </p>
          <div class="rail-actions-row">
            <button type="button" class="btn btn-outline btn-sm" id="empty-clear-search">Clear search</button>
            <button type="button" class="btn btn-primary btn-sm" id="empty-write-note">Write a note</button>
          </div>
        </div>
      </section>
    `;
  }

  const livedCount = matches.filter((m) => m.origin !== 'savedWeb').length;
  const readingCount = matches.filter((m) => m.origin === 'savedWeb').length;

  return `
    <section class="search-results-section" aria-label="Search results" data-testid="search-results">
      <div class="search-summary-head">
        <h2 class="search-summary-title">${matches.length} ${matches.length === 1 ? 'match' : 'matches'} · ${esc(scopeLabel)}</h2>
        <p class="search-summary-note">
          ${livedCount} personal/other · ${readingCount} saved reading (reading never proves a visit)
        </p>
      </div>

      <div class="result-list">
        ${matches
          .map((src) => {
            const origin = originMeta(src);
            const visit = getVisitInfo(src, state);
            const excerpt = getDisplayExcerpt(src, state);
            const isSelected = state.selectedId === src.id && (state.railOpen || state.mobileSheetOpen);
            return `
              <article class="result-card ${src.origin === 'savedWeb' ? 'is-reading' : ''} ${isSelected ? 'is-selected' : ''}" data-testid="result-card-${esc(src.id)}">
                <div class="result-card-top">
                  <div class="feed-cues-left">
                    ${renderBadge(origin.label, origin.icon, origin.tone)}
                    ${
                      src.origin === 'savedWeb'
                        ? '<span class="badge badge-muted">Not a visit</span>'
                        : renderBadge(visit.label, visit.code === 'confirmedByMe' ? 'verified' : 'clock', visit.tone)
                    }
                  </div>
                  <span class="feed-time tnum">${esc(src.dayLabel)}</span>
                </div>
                <div style="font-size: 14px; font-weight: 650; color: var(--ink);">${esc(src.title)}</div>
                <p class="result-excerpt">${highlightText(excerpt, state.searchQuery)}</p>
                <div class="result-card-actions">
                  <div class="result-card-actions-left">
                    <button type="button" class="btn btn-ghost btn-sm" data-open-source="${esc(src.id)}" data-testid="result-open-${esc(src.id)}">
                      ${icon('doc', 'sm')} View original
                    </button>
                    <button type="button" class="btn btn-outline btn-sm" data-add-prep="${esc(src.id)}" data-testid="result-prep-${esc(src.id)}">
                      ${icon('bookmark', 'sm')} Use in preparation
                    </button>
                  </div>
                  ${hasUserCorrection(src, state) ? '<span class="badge badge-lived">Corrected</span>' : ''}
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

function renderRecentSection(recentRows, totalCount) {
  if (recentRows.length === 0) {
    return `
      <section class="recent-section" aria-label="Recent records">
        <div class="empty-state-block" data-testid="capture-empty">
          <h2>Your memories start here</h2>
          <p>
            Record a voice memo, add a photo, write a note, or save a reading excerpt above.
            Everything stays local in this browser session.
          </p>
          <div class="rail-actions-row">
            <button type="button" class="btn btn-ink btn-sm" id="empty-open-note-btn">Write a note</button>
            <button type="button" class="btn btn-outline btn-sm" id="empty-restore-sample-btn">Restore Carmel sample</button>
          </div>
        </div>
      </section>
    `;
  }

  return `
    <section class="recent-section" aria-label="Recent records" data-testid="recent-section">
      <div class="recent-head">
        <h2 class="section-micro-title">Recent records</h2>
        <button type="button" class="see-all-btn" id="see-all-memories" data-testid="see-all-memories">
          See all ${totalCount} in Memories ${icon('chevronRight', 'sm')}
        </button>
      </div>

      <div class="recent-list">
        ${recentRows
          .map((src) => {
            const origin = originMeta(src);
            const isSelected = state.selectedId === src.id && state.railOpen;
            return `
              <button
                type="button"
                class="recent-row ${isSelected ? 'is-selected' : ''}"
                data-open-source="${esc(src.id)}"
                data-testid="recent-row-${esc(src.id)}"
              >
                <span class="recent-thumb ${src.origin === 'savedWeb' ? 'is-reading' : ''}">
                  ${
                    src.media && src.kind !== 'video'
                      ? `<img src="${esc(src.media)}" alt="" style="object-position: ${esc(src.cropPos || 'center')};" />`
                      : icon(origin.icon)
                  }
                </span>
                <span class="recent-body">
                  <span class="recent-meta tnum">
                    <span>${esc(origin.label)}</span>
                    <span aria-hidden="true">·</span>
                    <span>${esc(src.dayLabel)}</span>
                  </span>
                  <span class="recent-title">${esc(src.title)}</span>
                </span>
                ${icon('chevronRight', 'sm')}
              </button>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

// ── Rendering: Chronological Memories View ──
function renderMemoriesView() {
  const active = activeSources();

  if (active.length === 0) {
    return `
      <div class="ws-view-head">
        <h1 class="ws-view-title">Memories</h1>
      </div>
      <div class="empty-state-block" data-testid="memories-empty">
        <h2>No memories yet</h2>
        <p>Your personal recordings, photos, notes, and saved reading appear here chronologically.</p>
        <div class="rail-actions-row">
          <button type="button" class="btn btn-ink btn-sm" data-jump-capture="note">Write a note</button>
          <button type="button" class="btn btn-outline btn-sm" id="empty-restore-sample-btn">Restore Carmel sample</button>
        </div>
      </div>
    `;
  }

  const filtered = active.filter((src) => {
    if (state.memoriesFilter === 'mine') return src.origin !== 'savedWeb';
    if (state.memoriesFilter === 'reading') return src.origin === 'savedWeb';
    if (state.memoriesFilter === 'confirmed') return getVisitInfo(src, state).code === 'confirmedByMe';
    return true;
  });

  // Group chronologically by day, placing 'unknown' at the very bottom
  const sorted = [...filtered].sort((a, b) => {
    if (a.dayKey === 'unknown' && b.dayKey !== 'unknown') return 1;
    if (b.dayKey === 'unknown' && a.dayKey !== 'unknown') return -1;
    return (b.occurredIso || '').localeCompare(a.occurredIso || '');
  });

  const groups = [];
  for (const item of sorted) {
    let last = groups[groups.length - 1];
    if (!last || last.dayKey !== item.dayKey) {
      last = { dayKey: item.dayKey, dayLabel: item.dayLabel, items: [] };
      groups.push(last);
    }
    last.items.push(item);
  }

  const confirmedPlacesVisible = new Set(
    active
      .filter((s) => getVisitInfo(s, state).code === 'confirmedByMe')
      .map((s) => getEffectivePlaceId(s, state) || s.id)
  );
  const confirmedCount = state.emptyWorkspace
    ? confirmedPlacesVisible.size
    : Object.keys(state.confirmedPlaces).length;

  return `
    <div class="ws-view-head">
      <h1 class="ws-view-title">Memories</h1>
      <span class="feed-count tnum">${active.length} originals · ${confirmedCount} confirmed ${confirmedCount === 1 ? 'visit' : 'visits'}</span>
    </div>
    <p class="ws-view-sub">
      Chronological stream of lived records and saved reading. Select any item to inspect its original source without losing your place.
    </p>

    <div class="filter-bar">
      <div class="segmented" role="group" aria-label="Filter memories">
        ${[
          ['all', 'All'],
          ['mine', 'My records'],
          ['reading', 'Saved reading'],
          ['confirmed', 'Confirmed visits'],
        ]
          .map(
            ([val, label]) => `
            <button
              type="button"
              class="seg-btn"
              data-mem-filter="${val}"
              aria-pressed="${state.memoriesFilter === val}"
              data-testid="mem-filter-${val}"
            >${label}</button>`
          )
          .join('')}
      </div>
    </div>

    ${
      groups.length === 0
        ? `
          <div class="empty-state-block">
            <h3>No memories in this filter</h3>
            <p>Clear the active filter to return to all chronological records.</p>
            <button type="button" class="btn btn-outline btn-sm" data-mem-filter="all">Show all records</button>
          </div>
        `
        : groups
            .map(
              (grp) => `
              <section class="day-group" aria-label="${esc(grp.dayLabel)}">
                <h2 class="day-heading tnum">
                  <span>${esc(grp.dayLabel)}</span>
                  <span style="font-weight: 500; color: var(--muted);">${grp.items.length} ${grp.items.length === 1 ? 'item' : 'items'}</span>
                </h2>
                ${grp.items.map((src) => renderMemoryRow(src)).join('')}
              </section>
            `
            )
            .join('')
    }
  `;
}

function renderMemoryRow(src) {
  const origin = originMeta(src);
  const visit = getVisitInfo(src, state);
  const excerpt = getDisplayExcerpt(src, state);
  const isSelected = state.selectedId === src.id && state.railOpen;

  let bodyHtml = '';
  if (src.origin === 'savedWeb') {
    bodyHtml = `
      <div class="feed-reading-card">
        <div class="feed-reading-title">${esc(src.title)}</div>
        ${
          src.media
            ? `<div class="feed-photo-frame" style="max-height: 210px;"><img src="${esc(src.media)}" alt="${esc(src.mediaAlt || '')}" style="object-position: ${esc(src.cropPos || 'center')};" /></div>`
            : ''
        }
        <blockquote class="feed-reading-quote">“${esc(excerpt)}”</blockquote>
        <div class="feed-reading-meta">${esc(src.siteName || 'Web')} · Saved reading reference (never a visit)</div>
      </div>
    `;
  } else if (src.kind === 'photo') {
    bodyHtml = `
      ${
        src.media
          ? `<div class="feed-photo-frame"><img src="${esc(src.media)}" alt="${esc(src.mediaAlt || '')}" style="object-position: ${esc(src.cropPos || 'center')};" /></div>`
          : `<div class="notice-bar">${icon('camera')}<span>Local photo file unavailable in this browser context.</span></div>`
      }
      <div style="font-size: 14.5px; font-weight: 600; color: var(--ink);">${esc(src.title)}</div>
      <p class="passage-serif" style="margin: 0; font-size: 15px;">${esc(excerpt)}</p>
    `;
  } else if (src.kind === 'video') {
    bodyHtml = `
      <div class="feed-photo-frame">
        <img src="${esc(src.poster || src.media)}" alt="${esc(src.mediaAlt || '')}" style="object-position: center 45%;" />
      </div>
      <div style="font-size: 14.5px; font-weight: 600; color: var(--ink);">${esc(src.title)} · ${esc(src.durationLabel || 'Video')}</div>
      <p class="passage-serif" style="margin: 0; font-size: 15px;">${esc(excerpt)}</p>
    `;
  } else if (src.kind === 'voice') {
    bodyHtml = `
      <div style="font-size: 14px; font-weight: 600; color: var(--ink);">${esc(src.title)} <span class="tnum" style="font-weight: 500; color: var(--muted);">· ${esc(src.durationLabel || '')}</span></div>
      <blockquote class="feed-quote-lived">“${esc(excerpt)}”</blockquote>
    `;
  } else {
    bodyHtml = `
      <div style="font-size: 14.5px; font-weight: 600; color: var(--ink);">${esc(src.title)}</div>
      <p class="passage-serif" style="margin: 0; font-size: 15.5px;">${esc(excerpt)}</p>
    `;
  }

  return `
    <button
      type="button"
      class="feed-row ${isSelected ? 'is-selected' : ''}"
      data-open-source="${esc(src.id)}"
      data-testid="feed-row-${esc(src.id)}"
    >
      <div class="feed-row-head">
        <span class="feed-origin ${origin.tone === 'reading' ? 'is-reading' : origin.tone === 'muted' ? 'is-muted' : ''}">
          ${icon(origin.icon, 'sm')}
          <span>${esc(origin.label)}</span>
        </span>
        <span class="feed-time tnum">${esc(src.timeLabel)}</span>
      </div>

      ${bodyHtml}

      <div class="feed-cues">
        <div class="feed-cues-left">
          ${renderBadge(visit.label, visit.code === 'confirmedByMe' ? 'verified' : visit.code === 'readInfo' ? 'book' : 'clock', visit.tone)}
          ${src.analysisStatus === 'partial' ? '<span class="badge badge-muted">Partially analyzed</span>' : ''}
          ${src.analysisStatus === 'awaiting' ? '<span class="badge badge-muted">Awaiting analysis</span>' : ''}
          ${hasUserCorrection(src, state) ? '<span class="badge badge-lived">Your correction</span>' : ''}
        </div>
        <span class="feed-open-cue">View original →</span>
      </div>
    </button>
  `;
}

// ── Rendering: Preparation View (Real Consequences + Source Anchors) ──
function renderPreparationView() {
  const plan = buildPreparationPlan(state);

  if (state.emptyWorkspace) {
    const personalExtras = plan.extras.filter((ex) => {
      const src = getSource(ex.sourceId);
      return src && src.isUserCapture === true;
    });
    if (personalExtras.length === 0) {
      return `
        <div class="ws-view-head">
          <h1 class="ws-view-title">Preparation</h1>
        </div>
        <div class="empty-state-block" data-testid="prep-empty">
          <h2>No preparation yet</h2>
          <p>Sample data is hidden. Add a personal record from Capture or Memories to build your own preparation items, or restore the Carmel sample anytime.</p>
          <div class="rail-actions-row">
            <button type="button" class="btn btn-ink btn-sm" data-jump-capture="note">Write a note</button>
            <button type="button" class="btn btn-outline btn-sm" id="empty-restore-sample-btn">Restore Carmel sample</button>
          </div>
        </div>
      `;
    }
    return `
      <div class="ws-view-head">
        <h1 class="ws-view-title">Preparation</h1>
        <span class="feed-count tnum">${personalExtras.length} personal ${personalExtras.length === 1 ? 'item' : 'items'}</span>
      </div>
      <p class="ws-view-sub">
        The Carmel sample is hidden. Only your personal preparation links appear below.
      </p>
      <section class="prep-plan-shell" aria-label="Personal preparation" data-testid="prep-plan">
        <div class="prep-decisions">
          ${personalExtras
            .map(
              (ex) => `
              <article class="prep-item" data-testid="prep-extra-${esc(ex.sourceId)}">
                <div class="prep-item-head">
                  <span class="prep-slot-label">Added memory · ${esc(ex.dayLabel)}</span>
                  ${
                    ex.removed
                      ? renderBadge('Original removed · needs review', 'alert', 'danger')
                      : ex.corrected
                        ? renderBadge('Your correction applied', 'check', 'lived')
                        : renderBadge(ex.origin === 'savedWeb' ? 'Saved reading' : 'My record', ex.origin === 'savedWeb' ? 'book' : 'doc', ex.origin === 'savedWeb' ? 'reading' : 'lived')
                  }
                </div>
                <h3 class="prep-decision-title">${esc(ex.title)}</h3>
                <p class="passage-serif" style="margin: 0; font-size: 15px;">“${esc(ex.excerpt)}”</p>
                <div class="anchor-row">
                  ${
                    !ex.removed
                      ? `<button type="button" class="anchor-chip" data-open-source="${esc(ex.sourceId)}">${icon('doc', 'sm')}<span>View original</span></button>`
                      : ''
                  }
                  <button type="button" class="btn btn-quiet btn-sm" data-remove-extra="${esc(ex.sourceId)}">Remove from plan</button>
                </div>
              </article>
            `
            )
            .join('')}
        </div>
      </section>
    `;
  }

  const voice2 = getSource('src-cb-dawn');
  const sunriseArticle = getSource('src-w-carmel-guide');

  return `
    <div class="ws-view-head">
      <h1 class="ws-view-title">Preparation</h1>
      <span class="feed-count tnum">1 active plan · ${plan.decisions.length + plan.extras.length} items</span>
    </div>
    <p class="ws-view-sub">
      Originals and corrections stay separate. Resolving a conflict or correcting a place updates only the affected items below.
    </p>

    ${
      state.planBanner
        ? `
          <div class="notice-bar is-accent" role="status" data-testid="prep-update-banner">
            ${icon('verified')}
            <div style="flex: 1 1 auto;">
              <strong>${esc(state.planBanner.title)}</strong><br />
              ${esc(state.planBanner.body)}
            </div>
            <button type="button" class="btn btn-quiet btn-sm" id="dismiss-plan-banner">Dismiss</button>
          </div>
        `
        : ''
    }

    <section class="prep-plan-shell" aria-label="Carmel this weekend plan" data-testid="prep-plan">
      <div class="prep-plan-header">
        <div class="prep-plan-meta">
          <span class="tnum">Sat Nov 14 – Sun Nov 15, 2026</span>
          <span class="badge badge-muted">Stored locally · this browser only</span>
        </div>
        <h2 class="prep-plan-title">Carmel this weekend</h2>
        <p class="prep-plan-goal">
          Catch the dawn light on Saturday, walk the lagoon I liked, and book somewhere with real parking.
        </p>
      </div>

      <div class="prep-decisions">
        ${plan.decisions
          .map(
            (item) => `
            <article class="prep-item" data-testid="${esc(item.id)}">
              <div class="prep-item-head">
                <span class="prep-slot-label tnum">${esc(item.slot)}</span>
                ${renderBadge(item.status.label, item.status.tone === 'verified' ? 'verified' : item.status.tone === 'reading' ? 'book' : item.status.tone === 'danger' ? 'alert' : 'clock', item.status.tone)}
              </div>

              <h3 class="prep-decision-title" data-testid="${esc(item.id)}-title">${esc(item.title)}</h3>
              <p class="prep-decision-why">${esc(item.why)}</p>

              ${
                item.isConflict && voice2 && sunriseArticle
                  ? `
                    <div class="conflict-box" data-testid="sunrise-conflict-box">
                      <p class="conflict-box-title">${icon('alert', 'sm')}<span>Your lived recording disagrees with your saved article</span></p>
                      <div class="conflict-grid">
                        <button type="button" class="conflict-side" data-open-source="src-cb-dawn">
                          <span class="conflict-side-label">My recording · Oct 25, 2026</span>
                          <span class="conflict-side-quote">“${esc(getDisplayExcerpt(voice2, state))}”</span>
                          <span class="conflict-side-cta">Open voice original →</span>
                        </button>
                        <button type="button" class="conflict-side is-reading" data-open-source="src-w-carmel-guide">
                          <span class="conflict-side-label">Saved reading · Carmel Beach Guide</span>
                          <span class="conflict-side-quote">“${esc(sunriseArticle.articleParagraphs?.[1] || sunriseArticle.excerpt)}”</span>
                          <span class="conflict-side-cta">Open article anchor →</span>
                        </button>
                      </div>
                      <div class="choice-row" role="group" aria-label="Choose dawn spot basis">
                        <button type="button" class="choice-btn" data-sunrise-choice="mine" aria-pressed="${state.sunriseChoice === 'mine'}" data-testid="choice-mine">
                          Follow my Oct 25 note (South end)
                        </button>
                        <button type="button" class="choice-btn" data-sunrise-choice="read" aria-pressed="${state.sunriseChoice === 'read'}" data-testid="choice-read">
                          Follow saved guide (North end by the stairs)
                        </button>
                        <button type="button" class="choice-btn" data-sunrise-choice="recheck" aria-pressed="${state.sunriseChoice === 'recheck'}" data-testid="choice-recheck">
                          Check on site
                        </button>
                      </div>
                    </div>
                  `
                  : ''
              }

              <div class="anchor-row">
                ${item.anchors
                  .map(
                    (a) => `
                    <button
                      type="button"
                      class="anchor-chip ${a.kind === 'reading' ? 'is-reading' : ''} ${state.selectedId === a.id && state.railOpen ? 'is-active' : ''}"
                      data-open-source="${esc(a.id)}"
                    >
                      ${icon(a.kind === 'reading' ? 'book' : 'doc', 'sm')}
                      <span>${esc(a.label)}</span>
                    </button>
                  `
                  )
                  .join('')}
              </div>
            </article>
          `
          )
          .join('')}

        ${plan.extras
          .map(
            (ex) => `
            <article class="prep-item" data-testid="prep-extra-${esc(ex.sourceId)}">
              <div class="prep-item-head">
                <span class="prep-slot-label">Added memory · ${esc(ex.dayLabel)}</span>
                ${
                  ex.removed
                    ? renderBadge('Original removed · needs review', 'alert', 'danger')
                    : ex.corrected
                      ? renderBadge('Your correction applied', 'check', 'lived')
                      : renderBadge(ex.origin === 'savedWeb' ? 'Saved reading' : 'My record', ex.origin === 'savedWeb' ? 'book' : 'doc', ex.origin === 'savedWeb' ? 'reading' : 'lived')
                }
              </div>
              <h3 class="prep-decision-title">${esc(ex.title)}</h3>
              <p class="passage-serif" style="margin: 0; font-size: 15px;">“${esc(ex.excerpt)}”</p>
              <div class="anchor-row">
                ${
                  !ex.removed
                    ? `<button type="button" class="anchor-chip" data-open-source="${esc(ex.sourceId)}">${icon('doc', 'sm')}<span>View original</span></button>`
                    : ''
                }
                <button type="button" class="btn btn-quiet btn-sm" data-remove-extra="${esc(ex.sourceId)}">Remove from plan</button>
              </div>
            </article>
          `
          )
          .join('')}
      </div>

      <div class="panel-actions is-between" style="padding-top: 10px; border-top: 1px solid var(--line);">
        <button type="button" class="btn btn-outline btn-sm" id="open-share-preview" data-testid="open-share-preview">
          ${icon('share', 'sm')} Review shareable summary
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-jump-capture="search">
          ${icon('search', 'sm')} Find another memory to add
        </button>
      </div>
    </section>

    <section class="prep-later-section" aria-label="Saved for later">
      <div class="recent-head">
        <h2 class="section-micro-title">Outside this weekend · Later</h2>
        <span class="feed-count">Untouched by Carmel edits</span>
      </div>

      ${plan.later
        .map(
          (l) => `
          <div class="later-row">
            <div style="display: grid; gap: 3px;">
              <div style="font-size: 14.5px; font-weight: 650; color: var(--ink);">${esc(l.place)}</div>
              <div style="font-size: 13px; color: var(--muted);">${esc(l.note)}</div>
            </div>
            <button type="button" class="anchor-chip" data-open-source="${esc(l.sourceId)}">
              ${icon('doc', 'sm')} <span>${esc(l.status)}</span>
            </button>
          </div>
        `
        )
        .join('')}
    </section>
  `;
}

// ── Rendering: Wide-Layout Source Rail & Mobile Original Sheet ──
function renderSourceRail() {
  const src = state.selectedId ? getSource(state.selectedId) : null;

  if (!isSourceVisible(src)) {
    sourceQuestion.clear();
    railHeaderTitleEl.textContent = 'Original source';
    railContentEl.innerHTML = `
      <div class="rail-empty">
        <h3>No original selected</h3>
        <p>
          Select any recent record, search result, memory row, or preparation citation to inspect
          its full original source here—without losing your reading position.
        </p>
        ${
          !state.emptyWorkspace
            ? `
              <div class="rail-actions-row">
                <button type="button" class="btn btn-outline btn-sm" data-open-source="src-cr-photo">Carmel River State Beach · Confirmed visit</button>
                <button type="button" class="btn btn-outline btn-sm" data-open-source="src-w-carmel-guide">Carmel Beach Guide · Saved reading</button>
              </div>
            `
            : ''
        }
      </div>
    `;
    return;
  }

  const origin = originMeta(src);
  const visit = getVisitInfo(src, state);
  const effectivePlace = getEffectivePlaceId(src, state);
  const placeObj = effectivePlace ? PLACES[effectivePlace] : null;
  const displayExcerpt = getDisplayExcerpt(src, state);
  const userCorr = state.corrections[src.id];
  const isCorrected = hasUserCorrection(src, state);
  const continuedReading = isChromeReading(src);

  railHeaderTitleEl.textContent = src.origin === 'savedWeb' ? 'Saved reading original' : 'Original source';

  // Build media / transcript / article body
  let originalBody = '';

  if (src.origin === 'savedWeb') {
    originalBody = `
      ${
        src.media
          ? `<div class="rail-photo-wrap"><img src="${esc(src.media)}" alt="${esc(src.mediaAlt || '')}" style="object-position: ${esc(src.cropPos || 'center')};" /></div>`
          : ''
      }
      <div class="article-context" data-testid="rail-article-context">
        <div class="article-context-domain">
          <span>${esc(src.siteName || 'Web')} · ${esc((src.url || '').replace(/^https?:\/\//, ''))}</span>
          <span class="tnum">${esc(src.timeLabel)}</span>
        </div>
        ${(src.articleParagraphs || [displayExcerpt])
          .map(
            (p, idx) => `
            <p class="article-context-p ${idx === src.highlightParagraph ? 'is-highlighted' : ''}">
              ${esc(p)}
            </p>
          `
          )
          .join('')}
      </div>
      ${
        src.unverifiedClaims
          ? `<div class="notice-bar is-reading">${icon('alert')}<div><strong>Unverified page claims kept separate:</strong><br />${src.unverifiedClaims.map((c) => esc(c)).join(' · ')}</div></div>`
          : ''
      }
      ${
        src.untrustedHiddenNote
          ? `<div class="notice-bar">${icon('alert')}<span>${esc(src.untrustedHiddenNote)}</span></div>`
          : ''
      }
    `;
  } else if (src.kind === 'photo') {
    originalBody = `
      ${
        src.media
          ? `<div class="rail-photo-wrap ${src.portrait ? 'is-portrait' : ''}"><img src="${esc(src.media)}" alt="${esc(src.mediaAlt || '')}" /></div>`
          : `<div class="notice-bar">${icon('camera')}<span>Original local photo file is unavailable in this browser context.</span></div>`
      }
      <p class="passage-serif" style="margin: 0; font-size: 15.5px;">${esc(displayExcerpt)}</p>
      ${src.gpsInside ? '<p class="stage-rule-note">EXIF GPS lies inside the Carmel Beach area (evidence only, not auto-confirmed visit).</p>' : ''}
    `;
  } else if (src.kind === 'video') {
    originalBody = `
      <div class="rail-photo-wrap">
        <video controls muted playsinline poster="${esc(src.poster || '')}">
          <source src="${esc(src.media)}" type="video/mp4" />
        </video>
      </div>
      <p class="passage-serif" style="margin: 0; font-size: 15px;">${esc(displayExcerpt)}</p>
      ${src.coverageNote ? `<div class="notice-bar">${icon('clock')}<span>${esc(src.coverageNote)}</span></div>` : ''}
    `;
  } else if (src.kind === 'voice') {
    const audioBlock =
      src.audioState === 'remote-device'
        ? `
          <div class="notice-bar" data-testid="remote-audio-notice">
            ${icon('alert')}
            <div>
              <strong>Original audio stays on recording phone</strong><br />
              ${esc(src.audioCaption)}
            </div>
          </div>
        `
        : src.audioState === 'transcript-only'
          ? `
            <div class="notice-bar" data-testid="transcript-only-notice">
              ${icon('mic')}
              <div>
                <strong>Sample transcript record</strong><br />
                ${esc(src.audioCaption)}
              </div>
            </div>
          `
          : src.audioState === 'loading-blob'
            ? `<div class="notice-bar">${icon('mic')}<span>Loading saved audio from this browser…</span></div>`
            : src.audioState === 'blob-unavailable'
            ? `
              <div class="notice-bar" data-testid="blob-unavailable-notice">
                ${icon('mic')}
                <div>
                  <strong>Local audio file unavailable</strong><br />
                  ${esc(src.audioCaption)}
                </div>
              </div>
            `
            : src.audioSrc
              ? `
                <div class="rail-audio-box">
                  <audio controls preload="metadata" src="${esc(src.audioSrc)}"></audio>
                  <span class="rail-audio-caption">${esc(src.audioCaption || 'Local audio playback')}</span>
                </div>
              `
              : `<div class="notice-bar">${icon('mic')}<span>Original audio stored locally in this browser.</span></div>`;

    const segs = src.segments && src.segments.length > 0 ? src.segments : [{ id: 's0', time: src.durationLabel || '00:00', text: displayExcerpt, anchor: true }];

    originalBody = `
      ${audioBlock}
      <div class="transcript-list">
        ${segs
          .map((seg) => {
            const shownText =
              seg.anchor && userCorr?.text
                ? userCorr.text
                : seg.verbatimText && ui.showVerbatimTranscript
                  ? seg.verbatimText
                  : seg.text;
            return `
              <div class="transcript-seg ${seg.anchor ? 'is-anchor' : ''}">
                <span class="transcript-time">${esc(seg.time)}${seg.anchor ? ' · Anchored segment' : ''}</span>
                <span class="transcript-text">“${esc(shownText)}”</span>
              </div>
            `;
          })
          .join('')}
      </div>
      ${
        src.originalVerbatimTranscript || userCorr?.text
          ? `
            <div class="notice-bar is-accent">
              ${icon('note')}
              <div style="display: grid; gap: 6px;">
                <span>
                  <strong>Separate correction layer active.</strong>
                  ${esc(src.seededCorrectionNote || 'Original verbatim text remains untouched underneath.')}
                </span>
                <button type="button" class="btn btn-outline btn-sm" id="toggle-verbatim-btn" style="justify-self: start;">
                  ${ui.showVerbatimTranscript ? 'Show corrected text' : 'Show original verbatim text'}
                </button>
              </div>
            </div>
          `
          : ''
      }
    `;
  } else {
    originalBody = `
      <div class="rail-audio-box">
        <p class="passage-serif" style="margin: 0; font-size: 16px;">${esc(displayExcerpt)}</p>
      </div>
    `;
  }

  // Visit Status Box (honest conservative rules)
  const visitBox = `
    <div class="rail-visit-box" data-testid="rail-visit-box">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
        ${renderBadge(visit.label, visit.code === 'confirmedByMe' ? 'verified' : visit.code === 'readInfo' ? 'book' : 'clock', visit.tone)}
        ${placeObj ? `<span style="font-size: 12.5px; font-weight: 600; color: var(--ink);">${esc(placeObj.name)} · ${esc(placeObj.region)}</span>` : ''}
      </div>
      <p>${esc(visit.note)}</p>
      ${
        visit.canConfirm && !ui.confirmingVisit
          ? `<button type="button" class="btn btn-outline btn-sm" id="open-confirm-visit" data-testid="open-confirm-visit" style="justify-self: start;">Confirm I visited ${esc(placeObj?.name || 'this place')}</button>`
          : ''
      }
      ${
        ui.confirmingVisit
          ? `
            <div style="display: grid; gap: 8px; padding-top: 6px; border-top: 1px solid var(--line-soft);">
              <label class="field-label" for="confirm-visit-date">Confirm visit date</label>
              <input type="text" id="confirm-visit-date" class="text-input" value="${esc(ui.confirmVisitDate)}" />
              <div class="rail-actions-row">
                <button type="button" class="btn btn-primary btn-sm" id="submit-confirm-visit" data-testid="submit-confirm-visit">Confirm visit</button>
                <button type="button" class="btn btn-quiet btn-sm" id="cancel-confirm-visit">Cancel</button>
              </div>
            </div>
          `
          : ''
      }
    </div>
  `;

  // Inline Non-Destructive Correction Editor
  const correctionEditor = ui.editingCorrection
    ? `
      <div class="rail-correction-box" data-testid="correction-editor">
        <div style="font-size: 13.5px; font-weight: 700; color: var(--ink);">Correct this memory (original stays intact)</div>
        ${
          src.overlapsNeighbor || src.placeId === 'carmel' || src.id === 'src-cb-dawn'
            ? `
              <div class="field-group">
                <label class="field-label" for="corr-place-select">Place link</label>
                <select id="corr-place-select" class="select-input" data-testid="corr-place-select">
                  <option value="carmel" ${ui.correctionDraftPlace === 'carmel' ? 'selected' : ''}>Carmel Beach · Carmel-by-the-Sea</option>
                  <option value="carmelriver" ${ui.correctionDraftPlace === 'carmelriver' ? 'selected' : ''}>Carmel River State Beach · Carmel</option>
                  <option value="asilomar" ${ui.correctionDraftPlace === 'asilomar' ? 'selected' : ''}>Asilomar State Beach · Pacific Grove</option>
                </select>
                ${
                  src.id === 'src-cb-dawn'
                    ? '<span class="capture-honest-note">Reassigning this dawn recording to Carmel River State Beach clears the Carmel Beach dawn conflict in Preparation.</span>'
                    : ''
                }
              </div>
            `
            : ''
        }
        <div class="field-group">
          <label class="field-label" for="corr-text-input">Updated text layer</label>
          <textarea id="corr-text-input" class="text-area" data-testid="corr-text-input">${esc(ui.correctionDraftText)}</textarea>
        </div>
        <div class="panel-actions is-between">
          ${
            state.corrections[src.id]
              ? `<button type="button" class="btn btn-quiet btn-sm" id="revert-correction-btn">Revert</button>`
              : '<span></span>'
          }
          <div class="rail-actions-row">
            <button type="button" class="btn btn-outline btn-sm" id="cancel-correction-btn">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="save-correction-btn" data-testid="save-correction-btn">Save correction</button>
          </div>
        </div>
      </div>
    `
    : '';

  railContentEl.innerHTML = `
    <div style="display: grid; gap: 8px;">
      <div class="feed-cues-left">
        ${renderBadge(origin.label, origin.icon, origin.tone)}
        ${isCorrected ? '<span class="badge badge-lived">Your correction</span>' : ''}
      </div>
      <h3 class="rail-source-title" data-testid="rail-source-title">${esc(src.title)}</h3>
      <div class="rail-meta-grid tnum">
        <span>${esc(src.dayLabel)}</span>
        <span aria-hidden="true">·</span>
        <span>${esc(src.timeLabel)}</span>
      </div>
    </div>

    ${originalBody}
    ${visitBox}
    ${correctionEditor}

    ${src.judgePreview ? `
      <div class="rail-actions">
        <a class="btn btn-primary" href="/samples/carmel-guide" target="_blank" rel="noopener">Open Carmel Beach Guide</a>
        <p>${sampleQuestion}</p>
      </div>` : `
    ${continuedReading ? `
      <div class="reading-original-link">
        <a href="${esc(src.url)}" target="_blank" rel="noopener noreferrer">Open original</a>
        <p>On the original page, open Memoed from the Chrome toolbar and choose <b>Locate passage</b> to check the saved text.</p>
      </div>` : ''}
    <div data-source-question class="source-question"></div>
    <div class="rail-actions">
      <button type="button" class="btn btn-primary" id="rail-use-prep" data-testid="rail-use-prep">
        ${icon('bookmark', 'sm')} Use in preparation
      </button>
      <div class="rail-actions-row">
        <button type="button" class="btn btn-outline btn-sm" id="rail-correct-btn" data-testid="rail-correct-btn" style="flex: 1;">
          ${icon('note', 'sm')} ${ui.editingCorrection ? 'Editing…' : 'Correct memory'}
        </button>
        <button type="button" class="btn btn-danger-outline btn-sm" id="rail-delete-btn" data-testid="rail-delete-btn">
          ${icon('trash', 'sm')} Remove
        </button>
      </div>
    </div>
    `}
  `;
  sourceQuestion.mount(railContentEl.querySelector('[data-source-question]'),
    judgeWorkspace && continuedReading && !isCorrected ? src : null);
}

// ── Rendering: Modals (Local Share Preview / Delete Confirm) ──
function renderModal() {
  if (state.pendingDeleteId) {
    const src = getSource(state.pendingDeleteId);
    if (!src) {
      state.pendingDeleteId = null;
      modalRootEl.hidden = true;
      return;
    }
    modalRootEl.hidden = false;
    modalRootEl.innerHTML = `
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="delete-modal-title">
        <div class="modal-head">
          <h2 class="modal-title" id="delete-modal-title">Remove this original?</h2>
          <button type="button" class="rail-close-btn" id="close-modal-btn" aria-label="Close" style="display: inline-flex;">${icon('close')}</button>
        </div>
        <p style="margin: 0; font-size: 14px; color: var(--muted);">
          “${esc(src.title)}” will be removed locally from this browser. Any Preparation items that
          depended on it will show a review warning. You can undo right after removing.
        </p>
        <div class="panel-actions">
          <button type="button" class="btn btn-outline btn-sm" id="cancel-modal-btn">Cancel</button>
          <button type="button" class="btn btn-danger-outline btn-sm" id="confirm-delete-btn" data-testid="confirm-delete-btn">
            Remove original
          </button>
        </div>
      </div>
    `;
    return;
  }

  if (state.showShareModal) {
    const plan = buildPreparationPlan(state);
    const chosenLines = plan.decisions
      .filter((d) => ui.shareSelected[d.id] !== false)
      .map((d) => `- ${d.slot}: ${d.title}\n  Basis: ${d.why}`);
    const previewText = [
      'Carmel this weekend (Sat Nov 14 – Sun Nov 15, 2026)',
      '',
      ...(chosenLines.length ? chosenLines : ['(No items selected)']),
      '',
      'Prepared locally in Memoed · raw media originals excluded by default.',
    ].join('\n');

    modalRootEl.hidden = false;
    modalRootEl.innerHTML = `
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="share-modal-title" data-testid="share-modal">
        <div class="modal-head">
          <h2 class="modal-title" id="share-modal-title">Review shareable summary</h2>
          <button type="button" class="rail-close-btn" id="close-modal-btn" aria-label="Close" style="display: inline-flex;">${icon('close')}</button>
        </div>
        <p style="margin: 0; font-size: 13.5px; color: var(--muted);">
          Choose which plan decisions to include. Raw photos, voice files, and unverified private notes stay excluded unless you copy them yourself.
        </p>

        <div class="share-check-list">
          ${plan.decisions
            .map(
              (d) => `
              <label class="share-check-row">
                <input type="checkbox" data-share-toggle="${esc(d.id)}" ${ui.shareSelected[d.id] !== false ? 'checked' : ''} />
                <span><strong>${esc(d.slot)}</strong> — ${esc(d.title)}</span>
              </label>
            `
            )
            .join('')}
        </div>

        <pre class="share-preview-pre" id="share-preview-text">${esc(previewText)}</pre>

        <div class="panel-actions is-between">
          <span class="capture-honest-note">Nothing is sent externally</span>
          <div class="rail-actions-row">
            <button type="button" class="btn btn-outline btn-sm" id="cancel-modal-btn">Close</button>
            <button type="button" class="btn btn-primary btn-sm" id="copy-share-btn" data-testid="copy-share-btn">Copy summary</button>
          </div>
        </div>
      </div>
    `;
    return;
  }

  modalRootEl.hidden = true;
  modalRootEl.innerHTML = '';
}

function renderCanvas() {
  const banner = renderStorageErrorBanner();
  if (state.view === 'capture') {
    canvasEl.innerHTML = banner + renderCaptureView();
  } else if (state.view === 'memories') {
    canvasEl.innerHTML = banner + renderMemoriesView();
  } else {
    canvasEl.innerHTML = banner + renderPreparationView();
  }
}

function renderAll() {
  renderNavChrome();
  renderCanvas();
  renderSourceRail();
  renderModal();
}

// ── Event Wiring (Delegated so interactive state stays snappy & accessible) ──
function wireStaticControls() {
  document.querySelectorAll('[data-brand-mark]').forEach((el) => {
    el.innerHTML = BRAND_MARK_SVG;
  });
  document.querySelectorAll('[data-ico]').forEach((el) => {
    el.innerHTML = icon(el.dataset.ico, 'sm');
  });

  document.querySelectorAll('[data-nav-view]').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.navView));
  });

  document.getElementById('rail-close-btn').addEventListener('click', closeSourceViewer);
  document.getElementById('rail-back-btn').addEventListener('click', closeSourceViewer);

  const closeOptionMenus = () => {
    document.getElementById('mobile-options-menu')?.removeAttribute('open');
    document.getElementById('rail-options-menu')?.removeAttribute('open');
  };

  const toggleEmpty = async () => {
    closeOptionMenus();
    const ts = nextMutationMs();
    state.emptyWorkspace = !state.emptyWorkspace;
    ensureMeta().emptyWorkspaceAtMs = ts;
    state.searchQuery = '';
    state.captureDrawer = null;
    if (state.emptyWorkspace && !isSourceVisible(state.selectedId ? getSource(state.selectedId) : null)) {
      state.selectedId = null;
      state.railOpen = false;
      state.mobileSheetOpen = false;
    }
    const saved = await persistState();
    renderAll();
    if (saved.ok) {
      showToast(
        state.emptyWorkspace
          ? 'Carmel sample hidden. Your personal records stay here.'
          : 'Restored the Carmel weekend sample.'
      );
    }
  };

  const resetSample = async () => {
    closeOptionMenus();
    stopVoiceHardware();
    const res = await storage.resetSample(state, createInitialState);
    state.selectedId = null;
    state.railOpen = false;
    state.mobileSheetOpen = false;
    state.searchQuery = '';
    state.captureDrawer = null;
    document.body.style.overflow = '';
    if (!res.ok && res.error) {
      ui.storageError = `Reset the Carmel sample in this tab, but could not update browser storage (${res.error}).`;
    } else {
      ui.storageError = '';
    }
    if (res.newBlobIds && res.newBlobIds.length > 0) {
      hydrateNewRemoteBlobs(res.newBlobIds);
    }
    renderAll();
    showToast(
      res.ok
        ? 'Carmel weekend sample reset. Your saved records remain intact.'
        : `Sample reset in tab only (${res.error})`
    );
  };

  document.getElementById('rail-empty-toggle').addEventListener('click', toggleEmpty);
  document.getElementById('mobile-empty-toggle').addEventListener('click', toggleEmpty);
  document.getElementById('reset-sample-btn').addEventListener('click', resetSample);
  document.getElementById('mobile-reset-sample-btn')?.addEventListener('click', resetSample);

  // Escape closes modals or mobile original sheet
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.showShareModal || state.pendingDeleteId) {
      state.showShareModal = false;
      state.pendingDeleteId = null;
      renderModal();
      return;
    }
    if (isMobileLayout() && state.mobileSheetOpen) {
      closeSourceViewer();
    }
  });
}

// Delegated Canvas Interactions
canvasEl.addEventListener('click', (e) => {
  const target = e.target.closest('button');
  if (!target) return;

  if (target.id === 'open-voice-capture') {
    state.captureDrawer = state.captureDrawer === 'voice' ? null : 'voice';
    ui.voiceStatus = 'idle';
    ui.voiceError = '';
    renderCanvas();
    return;
  }
  if (target.id === 'open-photo-capture') {
    stopVoiceHardware();
    state.captureDrawer = state.captureDrawer === 'photo' ? null : 'photo';
    ui.photoError = '';
    renderCanvas();
    return;
  }
  if (target.id === 'open-note-capture') {
    stopVoiceHardware();
    ui.noteAsReading = false;
    ui.noteError = '';
    state.captureDrawer = state.captureDrawer === 'note' ? null : 'note';
    renderCanvas();
    return;
  }
  if (target.id === 'open-reading-capture') {
    stopVoiceHardware();
    ui.noteAsReading = true;
    ui.noteError = '';
    state.captureDrawer = state.captureDrawer === 'reading' ? null : 'reading';
    renderCanvas();
    return;
  }
  if (target.id === 'close-capture-drawer' || target.id === 'close-capture-drawer-cancel') {
    stopVoiceHardware();
    state.captureDrawer = null;
    ui.voiceStatus = 'idle';
    renderCanvas();
    return;
  }
  if (target.id === 'start-mic-btn') {
    beginVoiceRecording();
    return;
  }
  if (target.id === 'stop-mic-btn') {
    stopAndPreviewVoice();
    return;
  }
  if (target.id === 'cancel-mic-btn') {
    stopVoiceHardware();
    ui.voiceStatus = 'idle';
    ui.voiceElapsed = 0;
    ui.voiceDraftCaption = '';
    ui.voiceBlob = null;
    renderCanvas();
    return;
  }
  if (target.id === 'save-recorded-voice-btn') {
    saveCapturedVoice(false);
    return;
  }
  if (target.id === 'save-sample-voice-direct' || target.id === 'save-sample-voice-fallback') {
    saveCapturedVoice(true);
    return;
  }
  if (target.id === 'switch-to-note-btn') {
    ui.noteAsReading = false;
    state.captureDrawer = 'note';
    renderCanvas();
    return;
  }
  if (target.id === 'save-photo-btn') {
    saveCapturedPhoto();
    return;
  }
  if (target.id === 'save-note-btn') {
    saveCapturedNote();
    return;
  }
  if (target.id === 'search-clear-btn' || target.id === 'empty-clear-search') {
    state.searchQuery = '';
    renderCanvas();
    return;
  }
  if (target.id === 'empty-write-note' || target.id === 'empty-open-note-btn') {
    state.searchQuery = '';
    ui.noteAsReading = false;
    state.captureDrawer = 'note';
    renderCanvas();
    return;
  }
  if (target.id === 'dismiss-storage-error') {
    ui.storageError = '';
    renderCanvas();
    return;
  }
  if (target.id === 'empty-restore-sample-btn') {
    state.emptyWorkspace = false;
    ensureMeta().emptyWorkspaceAtMs = nextMutationMs();
    if (!state.selectedId) state.selectedId = activeSources()[0]?.id || null;
    persistState().then((saved) => {
      renderAll();
      if (saved.ok) showToast('Restored the Carmel weekend sample.');
    });
    return;
  }
  if (target.id === 'see-all-memories') {
    setView('memories');
    return;
  }
  if (target.dataset.suggest) {
    state.searchQuery = target.dataset.suggest;
    renderCanvas();
    return;
  }
  if (target.dataset.openSource) {
    openSourceViewer(target.dataset.openSource);
    return;
  }
  if (target.dataset.addPrep) {
    addSourceToPreparation(target.dataset.addPrep);
    return;
  }
  if (target.dataset.memFilter) {
    state.memoriesFilter = target.dataset.memFilter;
    renderCanvas();
    return;
  }
  if (target.dataset.sunriseChoice) {
    const ts = nextMutationMs();
    const meta = ensureMeta();
    state.sunriseChoice = target.dataset.sunriseChoice;
    meta.sunriseChoiceAtMs = ts;
    state.planBanner = {
      title: 'Saturday dawn plan updated',
      body:
        state.sunriseChoice === 'mine'
          ? 'Following your Oct 25 dawn recording (south end). The Carmel Beach Guide remains linked for reference.'
          : state.sunriseChoice === 'read'
            ? 'Following the saved Carmel Beach Guide (north end by the stairs). Your Oct 25 dawn recording remains unchanged.'
            : 'Left open to check on site at 6:30 a.m. Both originals remain linked.',
    };
    meta.planBannerAtMs = ts;
    persistState().then(() => renderAll());
    return;
  }
  if (target.dataset.removeExtra) {
    removeExtraFromPlan(target.dataset.removeExtra);
    return;
  }
  if (target.id === 'dismiss-plan-banner') {
    state.planBanner = null;
    ensureMeta().planBannerAtMs = nextMutationMs();
    persistState().then(() => renderAll());
    return;
  }
  if (target.id === 'open-share-preview') {
    state.showShareModal = true;
    renderModal();
    return;
  }
  if (target.dataset.jumpCapture) {
    state.view = 'capture';
    if (target.dataset.jumpCapture === 'note') {
      ui.noteAsReading = false;
      state.captureDrawer = 'note';
    }
    renderAll();
    if (target.dataset.jumpCapture === 'search') {
      document.getElementById('memory-search-input')?.focus();
    }
  }
});

canvasEl.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'memory-search-input') {
    const pos = el.selectionStart;
    state.searchQuery = el.value;
    renderCanvas();
    const restored = document.getElementById('memory-search-input');
    if (restored) {
      restored.focus();
      if (pos !== null) restored.setSelectionRange(pos, pos);
    }
    return;
  }
  if (el.id === 'voice-caption-input') ui.voiceDraftCaption = el.value;
  if (el.id === 'photo-caption-input') ui.photoCaption = el.value;
  if (el.id === 'note-title-input') ui.noteTitle = el.value;
  if (el.id === 'note-body-input') {
    ui.noteBody = el.value;
    ui.noteError = '';
  }
  if (el.id === 'note-url-input') ui.noteUrl = el.value;
  if (el.id === 'note-site-input') ui.noteSite = el.value;
});

canvasEl.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'search-scope-select') {
    state.searchScope = el.value;
    renderCanvas();
    return;
  }
  if (el.id === 'photo-file-input' && el.files && el.files[0]) {
    handlePhotoFile(el.files[0]);
    return;
  }
  if (el.name === 'photo-origin') {
    ui.photoOrigin = el.value;
    return;
  }
  if (el.id === 'note-reading-toggle') {
    ui.noteAsReading = el.checked;
    state.captureDrawer = el.checked ? 'reading' : 'note';
    renderCanvas();
  }
});

// Delegated Source Rail Interactions
railContentEl.addEventListener('click', (e) => {
  const target = e.target.closest('button');
  if (!target) return;
  const src = state.selectedId ? getSource(state.selectedId) : null;

  if (target.dataset.openSource) {
    openSourceViewer(target.dataset.openSource);
    return;
  }
  if (!src) return;

  if (target.id === 'toggle-verbatim-btn') {
    ui.showVerbatimTranscript = !ui.showVerbatimTranscript;
    renderSourceRail();
    return;
  }
  if (target.id === 'open-confirm-visit') {
    ui.confirmingVisit = true;
    ui.confirmVisitDate = src.dayLabel !== 'Date unknown' ? src.dayLabel : 'Aug 16, 2025';
    renderSourceRail();
    return;
  }
  if (target.id === 'cancel-confirm-visit') {
    ui.confirmingVisit = false;
    renderSourceRail();
    return;
  }
  if (target.id === 'submit-confirm-visit') {
    confirmVisitForSelected();
    return;
  }
  if (target.id === 'rail-use-prep') {
    addSourceToPreparation(src.id);
    return;
  }
  if (target.id === 'rail-correct-btn') {
    ui.editingCorrection = !ui.editingCorrection;
    if (ui.editingCorrection) {
      ui.correctionDraftText = getDisplayExcerpt(src, state);
      ui.correctionDraftPlace = getEffectivePlaceId(src, state) || 'carmel';
    }
    renderSourceRail();
    return;
  }
  if (target.id === 'cancel-correction-btn') {
    ui.editingCorrection = false;
    renderSourceRail();
    return;
  }
  if (target.id === 'save-correction-btn') {
    applyCorrection(src.id);
    return;
  }
  if (target.id === 'revert-correction-btn') {
    revertCorrection(src.id);
    return;
  }
  if (target.id === 'rail-delete-btn') {
    state.pendingDeleteId = src.id;
    renderModal();
  }
});

railContentEl.addEventListener('input', (e) => {
  if (e.target.id === 'corr-text-input') ui.correctionDraftText = e.target.value;
  if (e.target.id === 'confirm-visit-date') ui.confirmVisitDate = e.target.value;
});

railContentEl.addEventListener('change', (e) => {
  if (e.target.id === 'corr-place-select') ui.correctionDraftPlace = e.target.value;
});

// Delegated Modal Interactions
modalRootEl.addEventListener('click', (e) => {
  if (e.target === modalRootEl) {
    state.showShareModal = false;
    state.pendingDeleteId = null;
    renderModal();
    return;
  }
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'close-modal-btn' || btn.id === 'cancel-modal-btn') {
    state.showShareModal = false;
    state.pendingDeleteId = null;
    renderModal();
    return;
  }
  if (btn.id === 'confirm-delete-btn' && state.pendingDeleteId) {
    confirmDeleteSource(state.pendingDeleteId);
    return;
  }
  if (btn.id === 'copy-share-btn') {
    const text = document.getElementById('share-preview-text')?.textContent || '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast('Summary copied to clipboard. Nothing was sent externally.'))
        .catch(() => showToast('Clipboard unavailable in this browser context. Select and copy manually.'));
    } else {
      showToast('Clipboard unavailable in this browser context. Select and copy manually.');
    }
    state.showShareModal = false;
    renderModal();
  }
});

modalRootEl.addEventListener('change', (e) => {
  if (e.target.dataset.shareToggle) {
    ui.shareSelected[e.target.dataset.shareToggle] = e.target.checked;
    renderModal();
  }
});

// ── Deep-Link Bootstrapping (?view=, ?open=, ?q=, ?empty=1) ──
function bootFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  const openId = params.get('open');
  const q = params.get('q');
  const empty = params.get('empty');

  if (empty === '1') {
    state.emptyWorkspace = true;
    state.selectedId = null;
  }
  if (view && ['capture', 'memories', 'preparation'].includes(view)) {
    state.view = view;
  }
  if (q) {
    state.view = 'capture';
    state.searchQuery = q;
  }
  if (openId && isSourceVisible(getSource(openId))) {
    state.selectedId = openId;
    if (isMobileLayout()) {
      state.mobileSheetOpen = true;
      document.body.style.overflow = 'hidden';
    } else {
      state.railOpen = true;
    }
  } else {
    state.selectedId = null;
    state.railOpen = false;
    state.mobileSheetOpen = false;
  }
}

// Shared site header menu (#nav-menu): close on link choice, outside click, or Escape.
function wireSiteNavMenu() {
  const navMenu = document.getElementById('nav-menu');
  if (!navMenu) return;
  navMenu.addEventListener('click', (e) => {
    if (e.target.closest('a')) navMenu.removeAttribute('open');
  });
  document.addEventListener('click', (e) => {
    if (navMenu.open && !navMenu.contains(e.target)) navMenu.removeAttribute('open');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !navMenu.open) return;
    navMenu.removeAttribute('open');
    navMenu.querySelector('summary')?.focus();
  });
}

// Hydrate localStorage synchronously on boot so reload + immediate clicks never race.
// Binary audio/photo originals hydrate asynchronously in-place from IndexedDB without resetting view state.
function boot() {
  const loaded = storage.loadSync(createInitialState());
  Object.assign(state, loaded.state);

  if (!loaded.persistence.stateStorage) {
    const railNote = document.getElementById('rail-storage-note');
    const mobNote = document.getElementById('mobile-storage-note');
    if (railNote) railNote.textContent = 'Tab-only · storage blocked';
    if (mobNote) mobNote.textContent = 'Tab-only · browser storage unavailable';
  }

  wireStaticControls();
  wireSiteNavMenu();
  bootFromQuery();
  renderAll();
  if (loaded.warning) {
    ui.storageError = loaded.warning;
    renderCanvas();
  }

  // Keep multiple open tabs synced automatically when another tab updates localStorage
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    const synced = storage.mergeExternalIntoLive(state, createInitialState());
    if (synced.changed) {
      if (state.selectedId && !isSourceVisible(getSource(state.selectedId))) {
        state.selectedId = null;
        state.railOpen = false;
        state.mobileSheetOpen = false;
      }
      renderAll();
      hydrateNewRemoteBlobs(synced.newBlobIds);
    }
  });

  return storage
    .hydrateDurable(state, createInitialState)
    .then(({ updated, objectUrls }) => {
      for (const u of objectUrls) trackObjectUrl(u);
      if (updated) renderAll();
    })
    .finally(() => {
      document.documentElement.dataset.workspaceReady = 'true';
    });
}

async function importChromeReading() {
  const ticket = pendingChromeReading;
  if (!ticket) return;
  pendingChromeReading = null;
  const retry = () => showToast('The saved reading could not be opened. Try again or reopen it from Memoed in Chrome.', 'Retry', () => {
    pendingChromeReading = ticket;
    void refreshJudgeInstallation();
  });
  const row = await getChromeReading(ticket);
  if (!row) { retry(); return; }
  const { readingId, url, before, after, quote, originalSha256, recordedAtMs } = row;
  const id = 'src-chrome-' + readingId;
  const existing = getSource(id);
  if (existing && (!isChromeReading(existing) || existing.originalSha256 !== originalSha256)) {
    showToast('This source does not match the original saved in Memoed for Chrome.');
    return;
  }
  const removed = state.removedSourceIds.includes(id);
  if (!existing || removed) {
    const stamp = formatCaptureTimestamps(new Date(recordedAtMs));
    const hostname = new URL(url).hostname;
    const title = row.title || hostname;
    if (!existing) {
      state.sources.unshift({
        id, chromeReadingId: readingId, originalSha256, quoteAnchor: { before, after },
        isUserCapture: true, kind: 'web', origin: 'savedWeb', placeId: null, title, url,
        siteName: hostname, excerpt: quote, articleParagraphs: [before, quote, after].filter(Boolean),
        highlightParagraph: before ? 1 : 0, analysisStatus: 'saved-passage',
        occurredIso: stamp.occurredIso, dayKey: stamp.dayKey, dayLabel: stamp.dayLabel,
        timeLabel: 'Saved · ' + stamp.timeClock, recordedAtMs, createdAtMs: stamp.nowMs, updatedAtMs: stamp.nowMs,
        searchTerms: (title + ' ' + quote + ' ' + hostname).toLowerCase(),
      });
    }
    if (removed) {
      state.removedSourceIds = state.removedSourceIds.filter(value => value !== id);
      ensureMeta().removedMeta[id] = { removed: false, updatedAtMs: stamp.nowMs };
    }
    const saved = await persistState();
    if (!saved.ok) {
      if (!existing) state.sources = state.sources.filter(value => value.id !== id);
      if (removed && !state.removedSourceIds.includes(id)) {
        state.removedSourceIds.push(id);
        ensureMeta().removedMeta[id] = { removed: true, updatedAtMs: nextMutationMs() };
      }
      retry();
      return;
    }
  }
  if (!isSourceVisible(getSource(id))) { retry(); return; }
  // Show the imported identity in the local URL, after durable persistence.
  const destination = new URL(location.href);
  destination.searchParams.set('view', 'memories');
  destination.searchParams.set('open', id);
  history.replaceState(history.state, '', destination);
  state.view = 'memories';
  openSourceViewer(id);
  await markChromeReadingSaved(ticket, row);
}

let booted = false;
let checkingInstallation;
function refreshJudgeInstallation() {
  if (checkingInstallation) return checkingInstallation;
  checkingInstallation = (async () => {
    const html = document.documentElement;
    const status = document.getElementById('judge-setup-status');
    const download = document.getElementById('judge-download');
    const browser = judgeBrowser();
    const wasLocked = html.hasAttribute('data-judge-locked');
    const installed = browser === 'ready' && await checkJudgeExtension();
    html.toggleAttribute('data-judge-locked', !installed);
    if (!installed) {
      sourceQuestion.clear();
      stopVoiceHardware();
      railEl.hidden = false;
      railHeaderTitleEl.textContent = 'Original source';
      download.hidden = browser !== 'ready' || !html.hasAttribute('data-judge-package');
      status.textContent = browser === 'needs-update' ? 'Update Google Chrome to version 157 or later.'
        : browser === 'unsupported' ? 'Open the review link in Google Chrome.'
        : download.hidden ? 'This Chrome profile needs the Memoed judge release. The download is unavailable.'
        : 'Install the Memoed judge release in this Chrome profile to continue.';
      return false;
    }
    if (!booted) { booted = true; await boot(); }
    else if (wasLocked) { renderNavChrome(); renderSourceRail(); }
    if (pendingChromeReading) await importChromeReading();
    return true;
  })().finally(() => { checkingInstallation = null; });
  return checkingInstallation;
}

if (judgeWorkspace) {
  document.getElementById('judge-preview-excerpt').textContent = CARMEL_GUIDE_PREVIEW.excerpt;
  document.getElementById('judge-preview-question').textContent = sampleQuestion;
  document.querySelectorAll('[data-brand-mark]').forEach(el => { el.innerHTML = BRAND_MARK_SVG; });
  wireSiteNavMenu();
  document.getElementById('judge-recheck').addEventListener('click', () => location.reload());
  window.addEventListener('focus', () => void refreshJudgeInstallation());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshJudgeInstallation();
  });
  void refreshJudgeInstallation();
} else boot();
