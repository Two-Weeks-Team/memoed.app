// Memoed Launch Landing — Live Voice Hero + Exact-Selection Chrome Highlighter + Memory Ask + Theme-Shifting Prep
// Reads bundled recorded audio & measured cues directly from:
//   /assets/audio/gangmun-voice.wav
//   /assets/audio/gangmun-cues.json  { duration, transcript, words: [{text,start,end}], peaks: number[] }

const AUDIO_URL = '/assets/audio/gangmun-voice.wav';
const CUES_URL = '/assets/audio/gangmun-cues.json';
const EXACT_TRANSCRIPT = 'Quiet waves at Gangmun. Bring a notebook next weekend.';
const LOOP_REST_MS = 2200;
const BAR_COUNT = 48;

// Neutral fallback pacing only if gangmun-cues.json is temporarily unreachable
const FALLBACK_CUES = {
  fromBundle: false,
  duration: 3.76,
  transcript: EXACT_TRANSCRIPT,
  words: [
    { text: 'Quiet', start: 0.0, end: 0.4 },
    { text: 'waves', start: 0.48, end: 0.88 },
    { text: 'at', start: 0.96, end: 1.04 },
    { text: 'Gangmun.', start: 1.12, end: 1.68 },
    { text: 'Bring', start: 2.16, end: 2.32 },
    { text: 'a', start: 2.36, end: 2.4 },
    { text: 'notebook', start: 2.52, end: 2.8 },
    { text: 'next', start: 2.88, end: 3.04 },
    { text: 'weekend.', start: 3.12, end: 3.76 },
  ],
  peaks: new Array(BAR_COUNT).fill(0.25),
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function easeInOutCubic(x) {
  const t = clamp(x, 0, 1);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function resamplePeaks(rawPeaks, targetCount) {
  if (!Array.isArray(rawPeaks) || rawPeaks.length === 0) return FALLBACK_CUES.peaks.slice(0, targetCount);
  const out = [];
  const step = rawPeaks.length / targetCount;
  for (let i = 0; i < targetCount; i++) {
    const a = Math.floor(i * step);
    const b = Math.max(a + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = a; j < Math.min(b, rawPeaks.length); j++) {
      const val = Number(rawPeaks[j]) || 0;
      if (val > peak) peak = val;
    }
    out.push(clamp(peak, 0.03, 1));
  }
  return out;
}

function normalizeCues(json) {
  if (!json || !Array.isArray(json.words) || json.words.length === 0) return FALLBACK_CUES;
  const duration = Number(json.duration) > 0.5 ? Number(json.duration) : FALLBACK_CUES.duration;
  const words = json.words.map((w, idx) => ({
    text: String(w.text || ''),
    start: Math.max(0, Number(w.start) || 0),
    end: Math.max(Number(w.start) || 0, Number(w.end) || (idx + 1) * (duration / json.words.length)),
  }));
  return {
    fromBundle: true,
    duration,
    transcript: typeof json.transcript === 'string' && json.transcript.trim() ? json.transcript : EXACT_TRANSCRIPT,
    words,
    peaks: resamplePeaks(json.peaks, BAR_COUNT),
  };
}

function deriveWindows(cues) {
  const dur = cues.duration;
  const words = cues.words;
  let keyIdx = words.findIndex((w) => /notebook/i.test(w.text));
  if (keyIdx < 0) keyIdx = Math.max(0, words.length - 3);
  const keyWord = words[keyIdx];
  const lastWord = words[words.length - 1];

  const sweepStart = keyWord.start;
  const sweepEnd = Math.max(keyWord.end, keyWord.start + 0.28);
  const flightStart = Math.max(sweepStart + 0.14, keyWord.end - 0.04);
  const flightEnd = Math.min(dur - 0.04, Math.max(lastWord.end - 0.06, flightStart + 0.78));
  const dockStart = flightStart + (flightEnd - flightStart) * 0.34;
  const dockEnd = flightEnd;

  const keyBinFrom = Math.floor((keyWord.start / dur) * BAR_COUNT);
  const keyBinTo = Math.min(BAR_COUNT - 1, Math.ceil((keyWord.end / dur) * BAR_COUNT));

  return {
    keyIdx,
    sweepStart,
    sweepEnd,
    flightStart,
    flightEnd,
    dockStart,
    dockEnd,
    landAt: flightEnd,
    keyBinFrom,
    keyBinTo,
  };
}

/* ==========================================================================
   CHAPTER 1: UNIFIED HERO LIVE VOICE STAGE
   ========================================================================== */
const heroSection = document.getElementById('hero');
const audioEl = document.getElementById('vm-audio');
const playBtn = document.getElementById('vm-play-btn');
const playIcon = document.getElementById('vm-play-icon');
const playLabel = document.getElementById('vm-play-label');
const playTime = document.getElementById('vm-play-time');
const motionToggleBtn = document.getElementById('vm-motion-toggle');
const motionIcon = document.getElementById('vm-motion-icon');
const motionLabel = document.getElementById('vm-motion-label');
const motionReplayBtn = document.getElementById('vm-motion-replay');
const motionStepBtn = document.getElementById('vm-motion-step');
const statusNote = document.getElementById('vm-status-note');

const stageEl = document.getElementById('vm-stage');
const liveStageEl = document.getElementById('vm-live-stage');
const photoFillEl = document.getElementById('vm-photo-fill');
const theaterClockEl = document.getElementById('vm-theater-clock');
const waveTrackEl = document.getElementById('vm-wave-track');
const waveBarsEl = document.getElementById('vm-wave-bars');
const playheadEl = document.getElementById('vm-playhead');
const transcriptEl = document.getElementById('vm-transcript');
const prepDockEl = document.getElementById('vm-prep-dock');
const prepWordEl = document.getElementById('vm-prep-notebook');
const flyWordEl = document.getElementById('vm-fly-word');

const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let prefersReduced = reduceMotionQuery.matches;

let cues = FALLBACK_CUES;
let win = deriveWindows(cues);
let barEls = [];
let wordEls = [];
let notebookEl = null;
let flightGeom = { x1: 0, y1: 0, x2: 0, y2: 0, ready: false };

let mode = prefersReduced ? 'reduced-step' : 'looping';
let userPausedMotion = false;
let localOptInMotion = false;
let heroInView = true;
let currentTime = 0;
let reducedStepIndex = 2;

let frameTimer = null;
let restTimerId = null;
let loopOriginTs = 0;

// Race-safe async audio + Blob seek state
let wantPlaying = false;
let playRequestToken = 0;
let blobObjectUrl = null;
let audioStatus = 'idle';
let audioPrepPromise = null;
let pendingSeekTarget = null;

function getDuration() {
  if (audioStatus === 'ready' && Number.isFinite(audioEl.duration) && audioEl.duration > 0.5) {
    return audioEl.duration;
  }
  return cues.duration;
}

function formatTotal(dur) {
  return `0:0${Math.max(1, Math.round(dur))}`;
}

function formatClock(sec) {
  const dur = getDuration();
  const total = Math.max(1, Math.round(dur));
  if (sec >= dur - 0.05) return `0:0${total}`;
  const s = Math.max(0, Math.min(total, Math.floor(sec)));
  return `0:0${s}`;
}

function buildTheaterDOM() {
  waveBarsEl.innerHTML = '';
  barEls = cues.peaks.map((amp, idx) => {
    const bar = document.createElement('i');
    bar.className = 'wave-bar';
    bar.style.setProperty('--amp', amp.toFixed(3));
    bar.dataset.bin = String(idx);
    waveBarsEl.appendChild(bar);
    return bar;
  });

  transcriptEl.innerHTML = '';
  wordEls = cues.words.map((w, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === cues.words.length - 1;
    const display = `${isFirst ? '“' : ''}${w.text}${isLast ? '”' : ''}`;
    const span = document.createElement('span');
    span.className = 'vm-w';
    span.dataset.i = String(idx);

    if (idx === win.keyIdx) {
      span.classList.add('vm-w-anchor');
      span.id = 'vm-key-notebook';
      span.innerHTML = `<span class="vm-anchor-fill" aria-hidden="true"></span><span>${display}</span>`;
      notebookEl = span;
    } else {
      if (idx > win.keyIdx) span.classList.add('vm-w-time');
      span.textContent = display;
    }

    transcriptEl.appendChild(span);
    return span;
  });

  measureFlightGeometry();
}

function measureFlightGeometry() {
  if (!notebookEl) return;
  const hostRect = liveStageEl.getBoundingClientRect();
  const srcRect = notebookEl.getBoundingClientRect();
  const dstRect = prepWordEl.getBoundingClientRect();
  if (!hostRect.width || !srcRect.width || !dstRect.width) return;

  flightGeom = {
    x1: srcRect.left - hostRect.left,
    y1: srcRect.top - hostRect.top,
    x2: dstRect.left - hostRect.left,
    y2: dstRect.top - hostRect.top,
    ready: true,
  };
  renderAt(currentTime);
}

function cancelHeroLoops() {
  if (frameTimer !== null) {
    clearInterval(frameTimer);
    frameTimer = null;
  }
  if (restTimerId !== null) {
    clearTimeout(restTimerId);
    restTimerId = null;
  }
}

function renderStaticStage(stepIdx, timeSec) {
  const dur = getDuration();
  const clamped = clamp(timeSec, 0, dur);
  currentTime = clamped;
  const norm = clamped / dur;

  playheadEl.classList.remove('is-visible');
  waveTrackEl.setAttribute('aria-valuenow', clamped.toFixed(2));
  waveTrackEl.setAttribute('aria-valuemax', dur.toFixed(2));
  theaterClockEl.textContent = `${formatClock(mode === 'playing-audio' ? clamped : dur)} / ${formatTotal(dur)}`;
  playTime.textContent =
    mode === 'playing-audio' || mode === 'paused-audio' ? formatClock(clamped) : formatTotal(dur);

  barEls.forEach((bar, i) => {
    const isKey = i >= win.keyBinFrom && i <= win.keyBinTo;
    bar.classList.toggle('is-passed', !isKey);
    bar.classList.toggle('is-active', false);
    bar.classList.toggle('is-key-passed', isKey && stepIdx >= 1);
    bar.classList.toggle('is-key-active', false);
  });

  wordEls.forEach((el, i) => {
    el.classList.remove('is-speaking');
    el.classList.add('is-spoken');
    if (i > win.keyIdx) el.classList.toggle('is-time-lit', stepIdx >= 1);
  });

  if (notebookEl) {
    notebookEl.style.setProperty('--sweep', stepIdx >= 1 ? '1' : '0');
    notebookEl.classList.toggle('is-anchored', stepIdx >= 1);
  }

  flyWordEl.dataset.flying = 'false';
  flyWordEl.style.opacity = '0';

  const showPrep = stepIdx >= 2;
  prepDockEl.style.setProperty('--dock', showPrep ? '1' : '0');
  prepDockEl.dataset.landed = String(showPrep);

  const phase = stepIdx === 0 ? 'listening' : stepIdx === 1 ? 'extracting' : 'ready';
  stageEl.dataset.phase = phase;
  stageEl.style.setProperty('--progress', (mode === 'playing-audio' ? norm : showPrep ? 1 : stepIdx * 0.5).toFixed(3));
  stageEl.style.setProperty('--fly', '0');
  stageEl.style.setProperty('--dock', showPrep ? '1' : '0');
}

function renderAt(t) {
  const dur = getDuration();
  const clamped = clamp(t, 0, dur);
  currentTime = clamped;
  const norm = clamped / dur;

  // Under prefers-reduced-motion:
  // - Idle/Step stays calm & static (renderStaticStage)
  // - Explicit "Play demo" playback (playing-audio / paused-audio) visibly syncs words, waveform,
  //   highlight, and Next weekend arrival to audio.currentTime, WITHOUT spatial flight unless localOptInMotion is true.
  const activeTimedAudio = mode === 'playing-audio' || mode === 'paused-audio';
  if (prefersReduced && !localOptInMotion && !activeTimedAudio) {
    renderStaticStage(reducedStepIndex, clamped);
    return;
  }

  const allowSpatialFlight = !prefersReduced || localOptInMotion;

  waveTrackEl.setAttribute('aria-valuenow', clamped.toFixed(2));
  waveTrackEl.setAttribute('aria-valuemax', dur.toFixed(2));
  theaterClockEl.textContent = `${formatClock(clamped)} / ${formatTotal(dur)}`;
  playTime.textContent =
    mode === 'playing-audio' || mode === 'paused-audio' ? formatClock(clamped) : formatTotal(dur);

  // Synced progress bar across the hero photograph itself
  stageEl.style.setProperty('--progress', norm.toFixed(3));
  if (photoFillEl) photoFillEl.style.transform = `scaleX(${norm.toFixed(3)})`;

  // 1. Acoustic waveform + playhead
  const trackWidth = waveTrackEl.clientWidth || 1;
  playheadEl.style.transform = `translateX(${(norm * Math.max(0, trackWidth - 3)).toFixed(1)}px)`;
  const moving = mode === 'looping' || mode === 'playing-audio' || mode === 'paused-audio' || mode === 'paused-motion';
  playheadEl.classList.toggle('is-visible', moving && clamped > 0.02 && clamped < dur - 0.03);

  const exactBin = norm * barEls.length;
  for (let i = 0; i < barEls.length; i++) {
    const bar = barEls[i];
    const isKey = i >= win.keyBinFrom && i <= win.keyBinTo;
    const passed = i < exactBin;
    const active = allowSpatialFlight && (mode === 'looping' || mode === 'playing-audio') && Math.abs(i - exactBin) < 1.35;
    bar.classList.toggle('is-passed', passed && !isKey);
    bar.classList.toggle('is-active', active && !isKey);
    bar.classList.toggle('is-key-passed', passed && isKey);
    bar.classList.toggle('is-key-active', active && isKey);
  }

  // 2. Spoken original words (synced word-by-word to gangmun-cues.json)
  for (let i = 0; i < wordEls.length; i++) {
    const el = wordEls[i];
    const cue = cues.words[i];
    const speaking = clamped >= cue.start && clamped <= cue.end && (mode === 'looping' || mode === 'playing-audio');
    const spoken = clamped >= cue.start;
    el.classList.toggle('is-speaking', speaking);
    el.classList.toggle('is-spoken', spoken && !speaking);
    if (i > win.keyIdx) el.classList.toggle('is-time-lit', clamped >= cue.start);
  }

  // 3. Highlight sweep on "notebook" (2.52s from gangmun-cues.json)
  const sweep = smoothstep(win.sweepStart, win.sweepEnd, clamped);
  if (notebookEl) {
    notebookEl.style.setProperty('--sweep', sweep.toFixed(3));
    notebookEl.classList.toggle('is-anchored', sweep > 0.12);
  }

  // 4. Spatial flying copy runs when motion is permitted or locally opted-in;
  //    in reduced-motion audio demo, destination word reveals calmly in place without flying across the screen.
  const rawFly = clamp((clamped - win.flightStart) / (win.flightEnd - win.flightStart), 0, 1);
  const flyP = easeInOutCubic(rawFly);
  const landed = allowSpatialFlight ? clamped >= win.landAt : clamped >= win.dockStart + 0.18;
  const inFlight = allowSpatialFlight && rawFly > 0.005 && !landed && flightGeom.ready;

  if (inFlight) {
    const { x1, y1, x2, y2 } = flightGeom;
    const arcX = Math.sin(flyP * Math.PI) * 22;
    const arcY = -Math.sin(flyP * Math.PI) * 12;
    const x = x1 + (x2 - x1) * flyP + arcX;
    const y = y1 + (y2 - y1) * flyP + arcY;
    const scale = 1 + Math.sin(flyP * Math.PI) * 0.09;

    flyWordEl.dataset.flying = 'true';
    flyWordEl.style.opacity = '1';
    flyWordEl.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
  } else {
    flyWordEl.dataset.flying = 'false';
    flyWordEl.style.opacity = '0';
  }

  // 5. Preparation arrival (sole final "notebook" once landed)
  const dock = smoothstep(win.dockStart, win.dockEnd, clamped);
  prepDockEl.style.setProperty('--dock', dock.toFixed(3));
  prepDockEl.dataset.landed = String(landed);

  const phase = landed
    ? 'ready'
    : inFlight
      ? 'carrying'
      : clamped >= win.sweepStart
        ? 'extracting'
        : 'listening';

  stageEl.dataset.phase = phase;
  stageEl.style.setProperty('--fly', inFlight ? flyP.toFixed(3) : '0');
  stageEl.style.setProperty('--dock', dock.toFixed(3));
}

function syncHeroControls() {
  const isPlayingAudio = mode === 'playing-audio' || wantPlaying;
  const isPausedAudio = mode === 'paused-audio' && !wantPlaying;
  const isMotionActive = mode === 'looping' || mode === 'resting';

  stageEl.dataset.state = mode;

  playBtn.setAttribute('aria-pressed', String(isPlayingAudio));
  playIcon.textContent = isPlayingAudio ? '❚❚' : audioEl.ended ? '↻' : '▶';
  playLabel.textContent = isPlayingAudio
    ? 'Pause demo'
    : isPausedAudio
      ? 'Resume demo'
      : audioEl.ended
        ? 'Replay demo'
        : 'Play demo';

  motionToggleBtn.setAttribute('aria-pressed', String(isMotionActive));
  motionIcon.textContent = isMotionActive ? '❚❚' : '▶';
  motionLabel.textContent = isMotionActive
    ? 'Pause'
    : prefersReduced && !localOptInMotion
      ? 'Show motion'
      : 'Motion';

  motionStepBtn.classList.toggle('is-shown', prefersReduced && !localOptInMotion);

  if (isPlayingAudio) {
    statusNote.textContent = 'Playing recorded demo.';
  } else if (isPausedAudio) {
    statusNote.textContent = 'Demo paused.';
  } else if (prefersReduced && !localOptInMotion) {
    statusNote.textContent = `Step ${reducedStepIndex + 1} of 3.`;
  } else if (userPausedMotion) {
    statusNote.textContent = 'Motion paused.';
  } else {
    statusNote.textContent = 'Silent motion running.';
  }
}

function startSilentLoop(fromTime = 0) {
  if (wantPlaying || document.hidden || !heroInView) return;
  if (prefersReduced && !localOptInMotion) return;
  if (userPausedMotion) return;

  cancelHeroLoops();
  mode = 'looping';
  const dur = getDuration();
  const startOffset = fromTime >= dur - 0.06 ? 0 : clamp(fromTime, 0, dur);
  loopOriginTs = performance.now() - startOffset * 1000;
  renderAt(startOffset);
  syncHeroControls();

  const tick = () => {
    if (mode !== 'looping' || document.hidden || !heroInView) return;
    const elapsed = (performance.now() - loopOriginTs) / 1000;
    const total = getDuration();
    if (elapsed >= total) {
      cancelHeroLoops();
      mode = 'resting';
      renderAt(total);
      syncHeroControls();
      restTimerId = setTimeout(() => {
        restTimerId = null;
        if (mode === 'resting' && !document.hidden && heroInView && !userPausedMotion && !wantPlaying) {
          startSilentLoop(0);
        }
      }, LOOP_REST_MS);
      return;
    }
    renderAt(elapsed);
  };
  // A visible embedded browser can throttle animation frames to one per second.
  frameTimer = setInterval(tick, 1000 / 30);
}

// Blob-backed seekable audio for full HTMLAudio seek on static servers
function applyAudioSeek(target) {
  const dur = getDuration();
  const clamped = clamp(target, 0, dur);
  const canSeek =
    audioStatus === 'ready' &&
    audioEl.readyState >= 1 &&
    audioEl.seekable &&
    audioEl.seekable.length > 0 &&
    audioEl.seekable.end(audioEl.seekable.length - 1) > 0.5;
  if (canSeek) {
    pendingSeekTarget = null;
    audioEl.currentTime = clamped;
    return true;
  }
  pendingSeekTarget = clamped;
  return false;
}

function loadAudioBundle() {
  if (audioStatus === 'ready') return Promise.resolve(true);
  if (audioPrepPromise) return audioPrepPromise;

  audioStatus = 'loading';
  audioPrepPromise = fetch(AUDIO_URL)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => {
      if (blobObjectUrl) URL.revokeObjectURL(blobObjectUrl);
      blobObjectUrl = URL.createObjectURL(blob);
      return new Promise((resolve) => {
        const finish = (ok) => {
          audioEl.removeEventListener('loadedmetadata', onLoad);
          audioEl.removeEventListener('error', onErr);
          audioStatus = ok ? 'ready' : 'missing';
          if (!ok) audioPrepPromise = null;
          if (ok && pendingSeekTarget !== null) {
            const t = pendingSeekTarget;
            pendingSeekTarget = null;
            applyAudioSeek(t);
          }
          resolve(ok);
        };
        const onLoad = () => finish(true);
        const onErr = () => finish(false);
        audioEl.addEventListener('loadedmetadata', onLoad, { once: true });
        audioEl.addEventListener('error', onErr, { once: true });
        audioEl.src = blobObjectUrl;
        audioEl.load();
      });
    })
    .catch(() => {
      audioStatus = 'missing';
      audioPrepPromise = null;
      return false;
    });

  return audioPrepPromise;
}

function loadCuesBundle() {
  return fetch(CUES_URL, { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((json) => {
      if (!json) return false;
      cues = normalizeCues(json);
      win = deriveWindows(cues);
      buildTheaterDOM();
      renderAt(prefersReduced && !localOptInMotion ? getDuration() : currentTime);
      syncHeroControls();
      loadAudioBundle();
      return true;
    })
    .catch(() => false);
}

function startAudioLoop() {
  cancelHeroLoops();
  renderAt(audioEl.currentTime);
  frameTimer = setInterval(() => renderAt(audioEl.currentTime), 1000 / 30);
}

function toggleVoicePlayback() {
  cancelHeroLoops();

  if (wantPlaying) {
    wantPlaying = false;
    playRequestToken++;
    audioEl.pause();
    mode = 'paused-audio';
    renderAt(audioEl.currentTime);
    syncHeroControls();
    return;
  }

  const dur = getDuration();
  const shouldRestart = mode !== 'paused-audio' || audioEl.ended || currentTime >= dur - 0.08;
  const startAt = shouldRestart ? 0 : currentTime;
  if (shouldRestart) renderAt(0);

  wantPlaying = true;
  const myToken = ++playRequestToken;
  syncHeroControls();

  const ensureBoth = () => {
    const cueTask = cues.fromBundle ? Promise.resolve(true) : loadCuesBundle();
    return cueTask.then(() => loadAudioBundle());
  };

  ensureBoth().then((ok) => {
    if (myToken !== playRequestToken || !wantPlaying || document.hidden) {
      if (!wantPlaying || document.hidden) audioEl.pause();
      return;
    }
    if (!ok) {
      wantPlaying = false;
      mode = 'paused-motion';
      syncHeroControls();
      playLabel.textContent = 'Retry audio';
      statusNote.textContent = 'The recording could not load. Press Retry audio to try again.';
      return;
    }

    applyAudioSeek(startAt);
    const p = audioEl.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (myToken !== playRequestToken) {
          if (!wantPlaying || document.hidden) audioEl.pause();
          return;
        }
        if (!wantPlaying || document.hidden) {
          audioEl.pause();
          return;
        }
        mode = 'playing-audio';
        syncHeroControls();
        startAudioLoop();
      }).catch(() => {
        if (myToken !== playRequestToken) return;
        wantPlaying = false;
        mode = 'paused-audio';
        syncHeroControls();
        playLabel.textContent = 'Retry audio';
        statusNote.textContent = 'The recording could not play. Press Retry audio to try again.';
      });
    } else {
      mode = 'playing-audio';
      syncHeroControls();
      startAudioLoop();
    }
  });
}

playBtn.addEventListener('click', toggleVoicePlayback);

motionToggleBtn.addEventListener('click', () => {
  if (wantPlaying) toggleVoicePlayback();
  if (mode === 'looping' || mode === 'resting') {
    userPausedMotion = true;
    cancelHeroLoops();
    mode = 'paused-motion';
    renderAt(currentTime);
    syncHeroControls();
  } else {
    userPausedMotion = false;
    localOptInMotion = true;
    startSilentLoop(currentTime >= getDuration() - 0.08 ? 0 : currentTime);
  }
});

motionReplayBtn.addEventListener('click', () => {
  if (wantPlaying) {
    wantPlaying = false;
    playRequestToken++;
    audioEl.pause();
  }
  userPausedMotion = false;
  localOptInMotion = true;
  startSilentLoop(0);
});

motionStepBtn.addEventListener('click', () => {
  if (wantPlaying) toggleVoicePlayback();
  cancelHeroLoops();
  localOptInMotion = false;
  reducedStepIndex = (reducedStepIndex + 1) % 3;
  mode = 'reduced-step';
  renderStaticStage(reducedStepIndex, getDuration());
  syncHeroControls();
});

audioEl.addEventListener('ended', () => {
  wantPlaying = false;
  cancelHeroLoops();
  mode = prefersReduced && !localOptInMotion ? 'reduced-step' : 'resting';
  reducedStepIndex = 2;
  renderAt(getDuration());
  syncHeroControls();
  if ((!prefersReduced || localOptInMotion) && !userPausedMotion && heroInView && !document.hidden) {
    restTimerId = setTimeout(() => {
      restTimerId = null;
      if (mode === 'resting' && !wantPlaying && !userPausedMotion && heroInView && !document.hidden) {
        startSilentLoop(0);
      }
    }, LOOP_REST_MS + 800);
  }
});

audioEl.addEventListener('pause', () => {
  if (mode === 'playing-audio' && !audioEl.ended && wantPlaying) {
    wantPlaying = false;
    cancelHeroLoops();
    mode = 'paused-audio';
    renderAt(audioEl.currentTime);
    syncHeroControls();
  }
});

function scrubToRatio(ratio) {
  const target = clamp(ratio, 0, 1) * getDuration();
  if (mode === 'looping' || mode === 'resting') {
    cancelHeroLoops();
    userPausedMotion = true;
    mode = 'paused-motion';
  }
  applyAudioSeek(target);
  renderAt(target);
  syncHeroControls();
}

waveTrackEl.addEventListener('click', (e) => {
  const rect = waveTrackEl.getBoundingClientRect();
  if (!rect.width) return;
  scrubToRatio((e.clientX - rect.left) / rect.width);
});

waveTrackEl.addEventListener('keydown', (e) => {
  const dur = getDuration();
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    scrubToRatio((currentTime + 0.35) / dur);
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    scrubToRatio((currentTime - 0.35) / dur);
  } else if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault();
    toggleVoicePlayback();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    wantPlaying = false;
    playRequestToken++;
    cancelHeroLoops();
    if (!audioEl.paused) audioEl.pause();
    if (mode === 'playing-audio') mode = 'paused-audio';
    syncHeroControls();
  } else if ((!prefersReduced || localOptInMotion) && !userPausedMotion && !wantPlaying && heroInView) {
    startSilentLoop(0);
  } else if (prefersReduced && !localOptInMotion) {
    renderStaticStage(reducedStepIndex, getDuration());
    syncHeroControls();
  }
});

if (typeof IntersectionObserver !== 'undefined') {
  const heroIo = new IntersectionObserver(
    (entries) => {
      heroInView = Boolean(entries[0]?.isIntersecting);
      if (!heroInView) {
        if (mode === 'looping' || mode === 'resting') cancelHeroLoops();
      } else if (!document.hidden && !wantPlaying && !userPausedMotion && (!prefersReduced || localOptInMotion)) {
        startSilentLoop(0);
      }
    },
    { threshold: 0.18 }
  );
  heroIo.observe(heroSection);
}

reduceMotionQuery.addEventListener('change', (ev) => {
  prefersReduced = ev.matches;
  if (prefersReduced) {
    localOptInMotion = false;
    cancelHeroLoops();
    if (mode === 'playing-audio') {
      startAudioLoop();
    } else {
      mode = 'reduced-step';
      reducedStepIndex = 2;
      renderStaticStage(reducedStepIndex, currentTime);
    }
    syncHeroControls();
  } else if (!userPausedMotion && !wantPlaying && heroInView && !document.hidden) {
    startSilentLoop(0);
  }
});

window.addEventListener('pagehide', (event) => {
  cancelHeroLoops();
  if (!event.persisted && blobObjectUrl) {
    URL.revokeObjectURL(blobObjectUrl);
    blobObjectUrl = null;
  }
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted && !wantPlaying) startSilentLoop(0);
});

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => measureFlightGeometry()).observe(liveStageEl);
}
window.addEventListener('resize', measureFlightGeometry);
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(measureFlightGeometry);
}

/* ==========================================================================
   CHAPTER 2: CHROME HIGHLIGHTER — STARTS EMPTY & SAVES EXACT DRAGGED SUBSTRING
   ========================================================================== */
const OTHER_MODALITIES = {
  voice: {
    img: '/assets/images/voice-coast.webp',
    alt: 'Woman recording a voice memo beside a coastal window',
    crop: '80% 26%',
    badge: 'Voice memo · Aug 17, 2025 · 00:00–00:08',
    quote: '“The café by the sea at Gangmun was lovely. Quiet — I want to come back.”',
    href: '/workspace/?preview=1&view=memories&open=src-gm-voice2',
    cta: 'Open voice original →',
  },
  photo: {
    img: '/media/gangmun-0817.jpg',
    alt: 'Wooden seaside café deck facing Gangmun Beach',
    crop: 'center 56%',
    badge: 'Photo · Gangmun Beach · Confirmed visit',
    quote: 'Seaside café terrace overlooking Gangmun Beach (Aug 17, 2025).',
    href: '/workspace/?preview=1&view=memories&open=src-gm-photo',
    cta: 'Open photo original →',
  },
  note: {
    img: '/media/web/checklist.jpg',
    alt: 'Coastal packing flat-lay with windbreaker, thermos, and map',
    crop: 'center 50%',
    badge: 'Quick note · Nov 5, 2026',
    quote: '“Buy before leaving on the 14th: windbreaker, thermos lid.”',
    href: '/workspace/?preview=1&view=memories&open=src-wk-note',
    cta: 'Open note →',
  },
};

const chromePanelEl = document.getElementById('cap-panel-chrome');
const otherPanelEl = document.getElementById('cap-panel-other');
const articleBodyEl = document.getElementById('chrome-article-body');
const clipPanelEl = document.getElementById('clip-panel');
const clipListEl = document.getElementById('clip-list');
const clipCountEl = document.getElementById('clip-count');
const clipSaveBtn = document.getElementById('clip-save-btn');
const clipPreviewEl = document.getElementById('clip-selection-preview');
const tapSentenceEls = [...document.querySelectorAll('.tap-sentence')];

// Starts FRESH (0 saved) so the visitor watches their first highlight appear in the right panel!
let clips = [];
let clipSeq = 1;
let activeCandidate = {
  text: tapSentenceEls[0]?.textContent.trim() || 'the breakwater at the north end stays quieter than the pine-grove boardwalk.',
  para: '¶2',
  isCustomDrag: false,
};

function esc(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function truncatePreview(str, max = 44) {
  return str.length > max ? `${str.slice(0, max).trim()}…` : str;
}

function updateSelectionPreview() {
  clipPreviewEl.textContent = activeCandidate.isCustomDrag
    ? `Selected (${activeCandidate.para}): “${truncatePreview(activeCandidate.text)}”`
    : `Ready (${activeCandidate.para}): “${truncatePreview(activeCandidate.text)}”`;
}

function renderClipPanel() {
  clipPanelEl.dataset.hasClips = String(clips.length > 0);
  clipCountEl.textContent = `${clips.length} saved`;

  if (clips.length === 0) {
    clipListEl.innerHTML = `
      <div class="clip-empty-state" data-testid="clip-empty-state">
        <strong>Nothing clipped yet</strong>
        <span>Drag any words on the left—or tap a highlighted line—and press Save highlight.</span>
      </div>
    `;
    return;
  }

  clipListEl.innerHTML = clips
    .map(
      (c) => `
      <div class="clip-item" data-clip-uid="${c.uid}" data-testid="saved-clip-item">
        <div class="clip-item-top">
          <span>Tidewalk · ${esc(c.para)}</span>
          <button type="button" class="clip-remove-btn" data-remove-uid="${c.uid}">Remove</button>
        </div>
        <blockquote>“${esc(c.text)}”</blockquote>
        <div class="clip-item-foot">Saved reading · not a visit</div>
      </div>
    `
    )
    .join('');
}

function captureDraggedSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text) return false;

  const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const focusEl = sel.focusNode?.nodeType === 1 ? sel.focusNode : sel.focusNode?.parentElement;
  if (!anchorEl || !articleBodyEl.contains(anchorEl) || !focusEl || !articleBodyEl.contains(focusEl)) {
    return false;
  }
  const paraHost = anchorEl.closest('[data-para]');
  activeCandidate = {
    text,
    para: paraHost?.dataset.para || '¶2',
    isCustomDrag: true,
  };
  updateSelectionPreview();
  return true;
}

function selectTapSentence(el) {
  tapSentenceEls.forEach((s) => {
    const active = s === el;
    s.classList.toggle('is-selected', active);
    s.setAttribute('aria-pressed', String(active));
  });
  activeCandidate = {
    text: el.textContent.replace(/\s+/g, ' ').trim(),
    para: el.dataset.para || '¶2',
    isCustomDrag: false,
  };
  updateSelectionPreview();
}

tapSentenceEls.forEach((el) => {
  el.addEventListener('click', () => {
    // If user just finished dragging a custom substring, preserve the dragged substring!
    if (captureDraggedSelection()) return;
    selectTapSentence(el);
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectTapSentence(el);
    }
  });
});

document.addEventListener('selectionchange', () => {
  captureDraggedSelection();
});

// Prevent mousedown on Save from clearing the browser's live text selection before click runs
clipSaveBtn.addEventListener('mousedown', (e) => {
  captureDraggedSelection();
  e.preventDefault();
});

clipSaveBtn.addEventListener('click', () => {
  captureDraggedSelection();
  const text = activeCandidate.text.trim();
  if (!text) return;

  clips = [
    {
      uid: clipSeq++,
      text,
      para: activeCandidate.para,
    },
    ...clips,
  ];
  renderClipPanel();
  clipPreviewEl.textContent = `Saved to Memoed (${activeCandidate.para}).`;
});

clipListEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-uid]');
  if (!btn) return;
  const uid = Number(btn.dataset.removeUid);
  clips = clips.filter((c) => c.uid !== uid);
  renderClipPanel();
});

document.querySelectorAll('.mod-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const key = tab.dataset.modality;
    document.querySelectorAll('.mod-tab').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    if (key === 'chrome') {
      chromePanelEl.hidden = false;
      otherPanelEl.hidden = true;
      return;
    }
    const item = OTHER_MODALITIES[key];
    if (!item) return;
    chromePanelEl.hidden = true;
    otherPanelEl.hidden = false;
    otherPanelEl.innerHTML = `
      <div class="mod-media">
        <img src="${esc(item.img)}" alt="${esc(item.alt)}" style="object-position: ${esc(item.crop)};" />
      </div>
      <div class="mod-body">
        <span class="mod-badge">${esc(item.badge)}</span>
        <blockquote class="mod-quote">${esc(item.quote)}</blockquote>
        <a class="mod-link" href="${esc(item.href)}">${esc(item.cta)}</a>
      </div>
    `;
  });
});

/* ==========================================================================
   CHAPTER 3: MEMORY & ASK + EVIDENCE INSPECTOR
   ========================================================================== */
const EVIDENCE_RECORDS = {
  gangmun: {
    kicker: 'Confirmed visit · Aug 17, 2025',
    img: '/media/gangmun-0817.jpg',
    alt: 'Wooden seaside café deck facing Gangmun Beach',
    crop: 'center 56%',
    quote: '“The café by the sea at Gangmun was lovely. Quiet — I want to come back.”',
    links: [
      { label: 'Open photo original →', href: '/workspace/?preview=1&view=memories&open=src-gm-photo' },
      { label: 'Open voice note (00:00–00:08) →', href: '/workspace/?preview=1&view=memories&open=src-gm-voice2' },
    ],
  },
  sokcho: {
    kicker: 'Friend’s shared photo · Not your visit · Jun 20, 2025',
    img: '/media/sokcho-0620.jpg',
    alt: 'Overcast red lighthouse near Sokcho Beach sent by a friend',
    crop: 'center 44%',
    quote: 'Friend wrote: “The raw fish by Sokcho Beach was great. You should go sometime.”',
    links: [{ label: 'Open shared record →', href: '/workspace/?preview=1&view=memories&open=src-sc-photo' }],
  },
  dawn: {
    kicker: 'My recording · Gyeongpo Beach · Oct 25, 2026',
    img: '/media/gyeongpo-0816.jpg',
    alt: 'Wide sandy shoreline at Gyeongpo Beach',
    crop: 'center 46%',
    quote: '“Came at dawn and the north breakwater was packed with photographers. The south end would be better next time.”',
    links: [
      { label: 'Open dawn voice note →', href: '/workspace/?preview=1&view=preparation&open=src-gp-voice2' },
      { label: 'Open Gyeongpo photo →', href: '/workspace/?preview=1&view=memories&open=src-gp-photo' },
    ],
  },
  tidewalk: {
    kicker: 'Saved reading · Tidewalk · Nov 12, 2026',
    img: '/media/web/sunrise.jpg',
    alt: 'Sunrise over wide East Sea beach and breakwater',
    crop: 'center 54%',
    quote:
      '“In mid-November the sun rises around 7:00 a.m. at Gyeongpo Beach; the sky begins to shift from slate to pale apricot about thirty minutes earlier, and the breakwater at the north end stays quieter than the pine-grove boardwalk.”',
    links: [{ label: 'Open saved article →', href: '/workspace/?preview=1&view=memories&open=src-w-sunrise' }],
  },
  parkingMine: {
    kicker: 'My recording · Aug 16, 2025 · 10:30 PM',
    img: '/media/capture/parking.webp',
    alt: 'Small paved lodging car park beside coastal pine trees',
    crop: 'center 56%',
    quote: "“The lodging car park was too narrow, it was a pain. Next time let's book somewhere with more parking.”",
    links: [{ label: 'Open voice transcript →', href: '/workspace/?preview=1&q=lodging+parking&open=src-np-voice' }],
  },
  parkingListing: {
    kicker: 'Saved listing · Seaforest Stay · Nov 10, 2026',
    img: '/media/capture/parking.webp',
    alt: 'Small paved lodging car park beside coastal pine trees',
    crop: 'center 56%',
    quote: '“Parking is 8 spaces in front of the building, first come first served; large cars struggle to fit.”',
    links: [{ label: 'Open saved listing →', href: '/workspace/?preview=1&q=lodging+parking&open=src-w-lodging' }],
  },
};

const ASK_SCENARIOS = {
  visited: {
    query: 'Which beach did I actually visit last summer?',
    cards: [
      {
        tone: 'confirmed',
        badgeClass: 'is-verified',
        badge: 'Confirmed visit · by you',
        date: 'Aug 17, 2025',
        place: 'Gangmun Beach',
        thumb: '/media/gangmun-0817.jpg',
        thumbAlt: 'Wooden seaside café terrace facing Gangmun Beach',
        crop: 'center 56%',
        quote: '“The café by the sea at Gangmun was lovely. Quiet — I want to come back.”',
        evidenceId: 'gangmun',
        href: '/workspace/?preview=1&view=memories&open=src-gm-photo',
        linkText: 'Open original →',
      },
      {
        tone: 'excluded',
        badgeClass: 'is-excluded',
        badge: 'Friend’s photo · not your visit',
        date: 'Jun 20, 2025',
        place: 'Sokcho Beach',
        thumb: '/media/sokcho-0620.jpg',
        thumbAlt: 'Red lighthouse near Sokcho Beach sent by a friend',
        crop: 'center 44%',
        quote: 'Friend wrote: “The raw fish by Sokcho Beach was great. You should go sometime.”',
        evidenceId: 'sokcho',
        href: '/workspace/?preview=1&view=memories&open=src-sc-photo',
        linkText: 'Open source →',
      },
    ],
  },
  parking: {
    query: 'Was the lodging car park narrow?',
    cards: [
      {
        tone: 'confirmed',
        badgeClass: 'is-lived',
        badge: 'My voice note',
        date: 'Aug 16, 2025',
        place: 'Lodging car park',
        thumb: '/media/capture/parking.webp',
        thumbAlt: 'Small paved lodging car park beside pines',
        crop: 'center 56%',
        quote: "“The lodging car park was too narrow, it was a pain. Next time let's book somewhere with more parking.”",
        evidenceId: 'parkingMine',
        href: '/workspace/?preview=1&q=lodging+parking&open=src-np-voice',
        linkText: 'Open original →',
      },
      {
        tone: 'excluded',
        badgeClass: 'is-excluded',
        badge: 'Saved listing',
        date: 'Saved Nov 10, 2026',
        place: 'Seaforest Stay',
        thumb: '/media/capture/parking.webp',
        thumbAlt: 'Small paved lodging car park beside pines',
        crop: 'center 56%',
        quote: '“Parking is 8 spaces in front of the building, first come first served; large cars struggle to fit.”',
        evidenceId: 'parkingListing',
        href: '/workspace/?preview=1&q=lodging+parking&open=src-w-lodging',
        linkText: 'Open listing →',
      },
    ],
  },
  sunrise: {
    query: 'Where should I watch sunrise at Gyeongpo?',
    cards: [
      {
        tone: 'confirmed',
        badgeClass: 'is-lived',
        badge: 'My dawn note · Gyeongpo',
        date: 'Oct 25, 2026',
        place: 'Gyeongpo South End',
        thumb: '/media/gyeongpo-0816.jpg',
        thumbAlt: 'Wide sandy shoreline at Gyeongpo Beach',
        crop: 'center 46%',
        quote: '“Came at dawn and the north breakwater was packed with photographers. The south end would be better next time.”',
        evidenceId: 'dawn',
        href: '/workspace/?preview=1&view=preparation&open=src-gp-voice2',
        linkText: 'Open original →',
      },
      {
        tone: 'excluded',
        badgeClass: 'is-excluded',
        badge: 'Saved reading · not a visit',
        date: 'Saved Nov 12, 2026',
        place: 'Tidewalk guide',
        thumb: '/media/web/sunrise.jpg',
        thumbAlt: 'Sunrise over East Sea beach and breakwater',
        crop: 'center 54%',
        quote:
          '“In mid-November the sun rises around 7:00 a.m. at Gyeongpo Beach… the breakwater at the north end stays quieter than the pine-grove boardwalk.”',
        evidenceId: 'tidewalk',
        href: '/workspace/?preview=1&view=memories&open=src-w-sunrise',
        linkText: 'Open article →',
      },
    ],
  },
};

const TIMELINE_ITEMS = [
  { id: 'tidewalk', date: 'Nov 12, 2026', title: 'Tidewalk · Sunrise', origin: 'Saved reading', tone: 'is-reading' },
  { id: 'dawn', date: 'Oct 25, 2026', title: 'Gyeongpo dawn note', origin: 'My recording', tone: 'is-lived' },
  { id: 'gangmun', date: 'Aug 17, 2025', title: 'Gangmun seaside café', origin: 'Confirmed visit', tone: '' },
  { id: 'sokcho', date: 'Jun 20, 2025', title: 'Sokcho lighthouse', origin: 'Friend’s photo', tone: 'is-reading' },
];

const askFormEl = document.getElementById('mem-ask-form');
const askInputEl = document.getElementById('mem-ask-input');
const answerGridEl = document.getElementById('mem-answer-grid');
const evidenceDrawerEl = document.getElementById('mem-evidence-drawer');
const timelineEl = document.getElementById('mem-timeline');
const presetBtns = [...document.querySelectorAll('.preset-btn')];

let openEvidenceId = null;

function renderEvidenceDrawer(id) {
  openEvidenceId = id;
  if (!id || !EVIDENCE_RECORDS[id]) {
    evidenceDrawerEl.hidden = true;
    evidenceDrawerEl.innerHTML = '';
    syncEvidenceButtons();
    return;
  }
  const rec = EVIDENCE_RECORDS[id];
  evidenceDrawerEl.hidden = false;
  evidenceDrawerEl.innerHTML = `
    <div class="ev-head">
      <span class="ev-kicker">${esc(rec.kicker)}</span>
      <button type="button" class="ev-close" id="ev-close-btn">Close</button>
    </div>
    <div class="ev-body">
      <div class="ev-media">
        <img src="${esc(rec.img)}" alt="${esc(rec.alt)}" style="object-position: ${esc(rec.crop)};" />
      </div>
      <div>
        <blockquote class="ev-quote">${esc(rec.quote)}</blockquote>
        <div class="ev-links">
          ${rec.links.map((l) => `<a href="${esc(l.href)}">${esc(l.label)}</a>`).join('')}
        </div>
      </div>
    </div>
  `;
  document.getElementById('ev-close-btn')?.addEventListener('click', () => renderEvidenceDrawer(null));
  syncEvidenceButtons();
}

function syncEvidenceButtons() {
  document.querySelectorAll('[data-inspect-evidence]').forEach((btn) => {
    btn.setAttribute('aria-expanded', String(btn.dataset.inspectEvidence === openEvidenceId));
  });
  document.querySelectorAll('.tl-btn').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.tlId === openEvidenceId));
  });
}

function renderAskScenario(key) {
  presetBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.q === key));
  if (!key || !ASK_SCENARIOS[key]) {
    answerGridEl.innerHTML = `
      <div class="ans-empty" data-testid="memory-ask-empty">
        <strong>No matching record in this sample.</strong>
        <p>Try asking about visited beaches, lodging parking, or Gyeongpo sunrise.</p>
      </div>
    `;
    renderEvidenceDrawer(null);
    return;
  }

  const sc = ASK_SCENARIOS[key];
  answerGridEl.innerHTML = sc.cards
    .map(
      (c) => `
      <article class="ans-card is-${esc(c.tone)}">
        <div class="ans-top">
          <span class="ans-badge ${esc(c.badgeClass)}">${esc(c.badge)}</span>
          <span class="ans-date tnum">${esc(c.date)}</span>
        </div>
        <h3 class="ans-place">${esc(c.place)}</h3>
        <div class="ans-evidence-row">
          <div class="ans-thumb">
            <img src="${esc(c.thumb)}" alt="${esc(c.thumbAlt)}" style="object-position: ${esc(c.crop)};" />
          </div>
          <blockquote class="ans-quote">${esc(c.quote)}</blockquote>
        </div>
        <div class="ans-actions">
          <button
            type="button"
            class="btn-evidence"
            aria-expanded="${String(openEvidenceId === c.evidenceId)}"
            data-inspect-evidence="${esc(c.evidenceId)}"
            data-testid="evidence-open-${esc(c.evidenceId)}"
          >
            View evidence
          </button>
          <a class="ans-link" href="${esc(c.href)}">${esc(c.linkText)}</a>
        </div>
      </article>
    `
    )
    .join('');
  syncEvidenceButtons();
}

function resolveMemoryQuestion(raw) {
  const words = raw
    .trim()
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (!words.length) return null;
  if (words.some((w) => ['parking', 'carpark', 'lodging', 'narrow', 'seaforest'].includes(w))) return 'parking';
  if (words.some((w) => ['sunrise', 'dawn', 'breakwater', 'gyeongpo', 'tidewalk'].includes(w))) return 'sunrise';
  if (words.some((w) => ['visit', 'visited', 'beach', 'gangmun', 'sokcho', 'summer', 'cafe', 'café'].includes(w))) return 'visited';
  return null;
}

askFormEl.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!askInputEl.value.trim()) {
    askInputEl.focus();
    return;
  }
  renderAskScenario(resolveMemoryQuestion(askInputEl.value));
});

presetBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.q;
    const sc = ASK_SCENARIOS[key];
    if (!sc) return;
    askInputEl.value = sc.query;
    renderAskScenario(key);
  });
});

answerGridEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-inspect-evidence]');
  if (!btn) return;
  const id = btn.dataset.inspectEvidence;
  renderEvidenceDrawer(openEvidenceId === id ? null : id);
});

timelineEl.innerHTML = TIMELINE_ITEMS.map(
  (item) => `
    <li>
      <button type="button" class="tl-btn" aria-pressed="false" data-tl-id="${esc(item.id)}" data-testid="timeline-${esc(item.id)}">
        <span class="tl-date tnum">${esc(item.date)}</span>
        <strong class="tl-title">${esc(item.title)}</strong>
        <span class="tl-origin ${esc(item.tone)}">${esc(item.origin)}</span>
      </button>
    </li>
  `
).join('');

timelineEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.tl-btn');
  if (!btn) return;
  const id = btn.dataset.tlId;
  renderEvidenceDrawer(openEvidenceId === id ? null : id);
});

/* ==========================================================================
   CHAPTER 4: DRAMATIC THEME-SHIFTING PREPARATION CHOICE
   ========================================================================== */
const PREP_CHOICES = {
  mine: {
    decision: 'Watch sunrise from Gyeongpo South End',
    why: 'Your Oct 25 dawn note overrides the saved Tidewalk guide.',
    activeSource: 'voice',
  },
  read: {
    decision: 'Watch sunrise from Gyeongpo North Breakwater',
    why: 'Follows the Tidewalk guide while your Oct 25 dawn note stays untouched.',
    activeSource: 'article',
  },
  recheck: {
    decision: 'Decide on site at 6:30 AM',
    why: 'Both options stay open with both original sources linked.',
    activeSource: 'both',
  },
};

const prepStageEl = document.getElementById('prep-decision-stage');
const prepDecisionEl = document.getElementById('prep-live-decision');
const prepWhyEl = document.getElementById('prep-live-why');
const prepSrcVoiceEl = document.getElementById('prep-src-voice');
const prepSrcArticleEl = document.getElementById('prep-src-article');
const choiceBtns = [...document.querySelectorAll('.choice-btn')];

function applyPrepChoice(key) {
  const item = PREP_CHOICES[key] || PREP_CHOICES.mine;
  prepStageEl.dataset.choiceTone = key;
  choiceBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.choice === key)));
  prepDecisionEl.textContent = item.decision;
  prepWhyEl.textContent = item.why;

  prepSrcVoiceEl.classList.toggle('is-active-source', item.activeSource === 'voice' || item.activeSource === 'both');
  prepSrcArticleEl.classList.toggle('is-active-source', item.activeSource === 'article' || item.activeSource === 'both');
}

choiceBtns.forEach((btn) => {
  btn.addEventListener('click', () => applyPrepChoice(btn.dataset.choice));
});

/* ==========================================================================
   SCROLL CHAPTER REVEAL (subtle, disabled under prefers-reduced-motion)
   ========================================================================== */
if (!prefersReduced && typeof IntersectionObserver !== 'undefined') {
  const reveals = [...document.querySelectorAll('.reveal')];
  reveals.forEach((el) => el.classList.add('is-waiting'));
  const revIo = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.remove('is-waiting');
          revIo.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.08 }
  );
  reveals.forEach((el) => revIo.observe(el));
}

/* ==========================================================================
   BOOT
   ========================================================================== */
buildTheaterDOM();
renderClipPanel();
updateSelectionPreview();
renderAskScenario('visited');
applyPrepChoice('mine');

if (prefersReduced) {
  mode = 'reduced-step';
  reducedStepIndex = 2;
  renderStaticStage(2, getDuration());
  syncHeroControls();
} else if (!document.hidden) {
  startSilentLoop(0);
} else {
  renderAt(0);
  syncHeroControls();
}

loadCuesBundle();
