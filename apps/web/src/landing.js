// Memoed landing — film facade, Carmel Beach Guide highlighter, memory answers, non-destructive correction.
// Everything here runs locally. The YouTube player is only requested after an explicit play click.

const YT_ID = 'QgEnE1_rjAY';
const YT_EMBED = `https://www.youtube-nocookie.com/embed/${YT_ID}?autoplay=1&rel=0&modestbranding=1&playsinline=1`;
const WS = '/workspace/?preview=1';

function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function sha256Hex(text) {
  try {
    if (!globalThis.crypto?.subtle) return null;
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function shortHash(hex) {
  return hex ? `${hex.slice(0, 8)}…${hex.slice(-6)}` : 'unavailable';
}

/* ------------------------------------------------------------------
   Header menu (small screens)
   ------------------------------------------------------------------ */
const navMenu = document.getElementById('nav-menu');
navMenu?.addEventListener('click', (e) => {
  if (e.target.closest('a')) navMenu.removeAttribute('open');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && navMenu?.open) navMenu.removeAttribute('open');
});
document.addEventListener('click', (e) => {
  if (navMenu?.open && !navMenu.contains(e.target)) navMenu.removeAttribute('open');

  const anchor = e.target.closest('a[href^="/#"]');
  if (!anchor || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return;
  const hash = anchor.getAttribute('href').slice(1);
  if (!hash || hash.length < 2) return;
  const target = document.getElementById(hash.slice(1));
  if (!target) return;
  e.preventDefault();
  if (navMenu?.open) navMenu.removeAttribute('open');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  if (window.location.hash !== hash) {
    history.pushState(null, '', `/${hash}`);
  }
});

/* ------------------------------------------------------------------
   Film facade — poster until the visitor presses play
   ------------------------------------------------------------------ */
const filmEl = document.getElementById('film');
const filmFrame = document.getElementById('film-frame');
const filmPlay = document.getElementById('film-play');
const heroWatch = document.getElementById('hero-watch');

function playFilm() {
  if (!filmEl || filmEl.dataset.state === 'playing') return;
  const iframe = document.createElement('iframe');
  iframe.className = 'film-embed';
  iframe.src = YT_EMBED;
  iframe.title = 'Memoed — #BuildHybridAI 2026 demo film (2:50, 4K)';
  iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  iframe.setAttribute('data-testid', 'film-embed');
  filmFrame.replaceChildren(iframe);
  filmEl.dataset.state = 'playing';
  iframe.focus({ preventScroll: true });
}

filmPlay?.addEventListener('click', playFilm);
heroWatch?.addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
  e.preventDefault();
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  filmEl.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
  playFilm();
});

/* ------------------------------------------------------------------
   01 Capture — Carmel Beach Guide highlighter
   ------------------------------------------------------------------ */
const OTHER_MODALITIES = {
  voice: {
    img: '/assets/images/voice-coast.webp',
    alt: 'A traveller recording a short voice note beside a window over the sea',
    crop: '78% 30%',
    kicker: 'Voice note · Oct 25, 2026 · 0:02–0:14',
    tag: 'Your record',
    quote: '“Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.”',
    note: 'The audio is the original. The transcript is an interpretation you can correct.',
    href: `${WS}&view=memories&open=src-cb-dawn`,
    cta: 'View original →',
  },
  photo: {
    img: '/assets/images/carmel-lagoon-lookout.webp',
    alt: 'A weathered wooden lookout over the Carmel River lagoon, with dune grass and a misty coastline beyond',
    crop: 'center 55%',
    kicker: 'Photo · Aug 17, 2025 · Carmel River State Beach',
    tag: 'Your record · Confirmed visit',
    quote: '“I went to Carmel River State Beach on August 17.”',
    note: 'A visit only counts once you confirm it in your own words.',
    href: `${WS}&view=memories&open=src-cr-photo`,
    cta: 'View original →',
  },
  note: {
    img: '/assets/images/field-notes.webp',
    alt: 'A hand packing a worn blue notebook into a canvas tote bag',
    crop: 'center 50%',
    kicker: 'Note · Nov 9, 2026',
    tag: 'Your record',
    quote: '“Try the south end after the point, past the tide pools.”',
    note: 'Typed notes keep their timestamp and never mix with saved web reading.',
    href: `${WS}&view=memories&open=src-cb-tidepools`,
    cta: 'View original →',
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

let clips = [];
let clipSeq = 1;
const initialSentence = tapSentenceEls.find((el) => el.classList.contains('is-selected')) || tapSentenceEls[0];
let activeCandidate = {
  text: initialSentence?.textContent.replace(/\s+/g, ' ').trim() || '',
  para: initialSentence?.dataset.para || '¶2',
  isCustomDrag: false,
};

// The full sentence is written out; CSS (white-space: nowrap + text-overflow: ellipsis)
// trims it to the available width instead of cutting mid-word in script.
function updateSelectionPreview() {
  const state = activeCandidate.isCustomDrag ? 'selected' : 'ready';
  const text = `${activeCandidate.para} ${state} — “${activeCandidate.text}”`;
  clipPreviewEl.textContent = text;
  clipPreviewEl.title = text;
}

function renderClipPanel() {
  clipPanelEl.dataset.hasClips = String(clips.length > 0);
  clipCountEl.textContent = `${clips.length} saved`;
  if (clips.length === 0) {
    clipListEl.innerHTML = `
      <div class="clip-empty" data-testid="clip-empty-state">
        <strong>Nothing clipped yet</strong>
        <span>Select any sentence or drag a phrase, then press Save to Memoed.</span>
      </div>`;
    return;
  }
  clipListEl.innerHTML = clips
    .map(
      (c) => `
      <div class="clip-item" data-clip-uid="${c.uid}" data-testid="saved-clip-item">
        <div class="clip-item-top">
          <span class="tag tag-reading">Saved reading</span>
          <span class="clip-src">Carmel Beach Guide · ${esc(c.para)}</span>
          <button type="button" class="clip-remove-btn" data-remove-uid="${c.uid}" aria-label="Remove clip">Remove</button>
        </div>
        <blockquote>“${esc(c.text)}”</blockquote>
        <div class="clip-item-foot">Reference only · not a confirmed visit</div>
      </div>`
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
  if (!anchorEl || !focusEl || !articleBodyEl.contains(anchorEl) || !articleBodyEl.contains(focusEl)) return false;
  if (anchorEl.closest('.clip-toolbar') || focusEl.closest('.clip-toolbar')) return false;
  const paraHost = anchorEl.closest('[data-para]');
  activeCandidate = { text, para: paraHost?.dataset.para || '¶1', isCustomDrag: true };
  updateSelectionPreview();
  return true;
}

function selectTapSentence(el) {
  tapSentenceEls.forEach((s) => {
    const on = s === el;
    s.classList.toggle('is-selected', on);
    s.setAttribute('aria-pressed', String(on));
  });
  activeCandidate = { text: el.textContent.replace(/\s+/g, ' ').trim(), para: el.dataset.para || '¶1', isCustomDrag: false };
  updateSelectionPreview();
}

tapSentenceEls.forEach((el) => {
  el.addEventListener('click', () => {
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

// Keep the live text selection when the Save button is pressed.
clipSaveBtn.addEventListener('mousedown', (e) => {
  captureDraggedSelection();
  e.preventDefault();
});

clipSaveBtn.addEventListener('click', () => {
  captureDraggedSelection();
  const text = activeCandidate.text.trim();
  if (!text) return;
  clips = [{ uid: clipSeq++, text, para: activeCandidate.para }, ...clips];
  renderClipPanel();
  clipPreviewEl.textContent = `Saved to Memoed as Saved reading (${activeCandidate.para}).`;
  clipPreviewEl.title = '';
  clipPanelEl.classList.remove('is-pulse');
  void clipPanelEl.offsetWidth;
  clipPanelEl.classList.add('is-pulse');
});

clipListEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-uid]');
  if (!btn) return;
  const uid = Number(btn.dataset.removeUid);
  clips = clips.filter((c) => c.uid !== uid);
  renderClipPanel();
});

/* Real-extension captures — native <dialog> zoom viewer */
const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxCaption = document.getElementById('lightbox-caption');
const lightboxClose = document.getElementById('lightbox-close');
let lightboxOpener = null;

function openLightbox(btn) {
  if (!lightboxEl || typeof lightboxEl.showModal !== 'function') {
    window.open(btn.dataset.full, '_blank', 'noopener');
    return;
  }
  const thumb = btn.querySelector('img');
  lightboxImg.src = btn.dataset.full;
  lightboxImg.alt = thumb?.alt || '';
  lightboxCaption.textContent = btn.dataset.caption || 'Real Chrome extension capture';
  lightboxOpener = btn;
  lightboxEl.showModal();
  lightboxClose.focus({ preventScroll: true });
}

function closeLightbox() {
  if (lightboxEl?.open) lightboxEl.close();
}

document.querySelectorAll('.real-shot').forEach((shot) => {
  const btn = shot.querySelector('.real-shot-btn');
  if (!btn) return;
  shot.addEventListener('click', () => openLightbox(btn));
});
lightboxClose?.addEventListener('click', closeLightbox);
lightboxEl?.addEventListener('click', (e) => {
  // A click on the backdrop lands on the <dialog> element itself.
  if (e.target === lightboxEl) closeLightbox();
});
lightboxEl?.addEventListener('close', () => {
  lightboxOpener?.focus({ preventScroll: true });
  lightboxOpener = null;
});

const modTabs = [...document.querySelectorAll('.mod-tab')];
function activateTab(tab) {
  const key = tab.dataset.modality;
  modTabs.forEach((t) => {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
  if (key === 'chrome') {
    chromePanelEl.hidden = false;
    otherPanelEl.hidden = true;
    return;
  }
  const item = OTHER_MODALITIES[key];
  if (!item) return;
  chromePanelEl.hidden = true;
  otherPanelEl.hidden = false;
  otherPanelEl.setAttribute('aria-labelledby', tab.id);
  otherPanelEl.innerHTML = `
    <div class="mod-media">
      <img src="${esc(item.img)}" alt="${esc(item.alt)}" style="object-position: ${esc(item.crop)};" />
    </div>
    <div class="mod-body">
      <p class="mod-kicker">${esc(item.kicker)}</p>
      <span class="tag tag-lived">${esc(item.tag)}</span>
      <blockquote class="mod-quote">${esc(item.quote)}</blockquote>
      <p class="mod-note">${esc(item.note)}</p>
      <a class="text-link" href="${esc(item.href)}">${esc(item.cta)}</a>
    </div>`;
}
modTabs.forEach((tab, i) => {
  tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1;
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = modTabs[(i + (e.key === 'ArrowRight' ? 1 : modTabs.length - 1)) % modTabs.length];
    next.focus();
    activateTab(next);
  });
});

renderClipPanel();
updateSelectionPreview();

/* ------------------------------------------------------------------
   02 Memory — four scripted questions over the synthetic Carmel records
   ------------------------------------------------------------------ */
const DAWN_TEXT = 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.';
const INN_TEXT = 'The inn’s parking was a nightmare. Next time, somewhere with real parking.';

const SCENARIOS = {
  beach: {
    q: 'Which beach did I say to come back to?',
    headline: 'Carmel Beach — the south end, at dawn.',
    summary: 'Answered from your own voice note. The saved guide is shown as reference only, and an imported sign is excluded.',
    render: () => `
      <div class="ans-grid">
        <article class="ans-card ans-lived" data-testid="ans-your-record">
          <div class="ans-top"><span class="tag tag-lived">Your record</span><span>Voice note · Oct 25, 2026 · 0:02–0:14</span></div>
          <blockquote>“${esc(DAWN_TEXT)}”</blockquote>
          <p class="ans-hash">Original · SHA-256 <code class="tnum" data-hash-of="dawn">computing…</code></p>
          <a class="text-link" href="${WS}&view=memories&open=src-cb-dawn" data-testid="ans-view-original">View original →</a>
        </article>
        <article class="ans-card ans-reading" data-testid="ans-saved-reading">
          <div class="ans-top"><span class="tag tag-reading">Saved reading</span><span>Carmel Beach Guide</span></div>
          <blockquote>“Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.”</blockquote>
          <p class="ans-flag">Reference only · not a confirmed visit</p>
          <a class="text-link" href="${WS}&view=memories&open=src-w-carmel-guide">Open article →</a>
        </article>
        <article class="ans-card ans-excluded" data-testid="ans-excluded">
          <img src="/assets/images/pfeiffer-beach-sign.webp" alt="A weathered wooden Pfeiffer Beach sign on a foggy coastal bluff above a cove" width="1376" height="768" />
          <div class="ans-top"><span class="tag tag-muted">Excluded · Mention only</span><span>Imported photo</span></div>
          <p class="ans-excluded-title">Pfeiffer Beach sign</p>
          <p class="ans-flag">A place name on a sign is a mention, not a confirmed visit.</p>
          <a class="text-link" href="${WS}&view=memories&open=src-pf-photo">View original →</a>
        </article>
      </div>`,
  },
  parking: {
    q: 'Where was that parking headache?',
    headline: 'The inn on your August trip.',
    summary: 'Found in a voice note you recorded that night. It already shapes this weekend’s booking.',
    render: () => `
      <div class="ans-grid ans-grid-2">
        <article class="ans-card ans-lived" data-testid="ans-your-record">
          <div class="ans-top"><span class="tag tag-lived">Your record</span><span>Voice note · Aug 16, 2025 · 0:00–0:09</span></div>
          <blockquote>“${esc(INN_TEXT)}”</blockquote>
          <p class="ans-hash">Original · SHA-256 <code class="tnum" data-hash-of="inn">computing…</code></p>
          <a class="text-link" href="${WS}&view=memories&open=src-inn-voice" data-testid="ans-view-original">View original →</a>
        </article>
        <article class="ans-card ans-plan">
          <div class="ans-top"><span class="tag tag-plan">Used in Preparation</span><span>Carmel this weekend</span></div>
          <p class="ans-plan-title">Book somewhere with real parking</p>
          <p class="ans-flag">Anchored line by line to the original above.</p>
          <a class="text-link" href="${WS}&view=preparation&open=src-inn-voice">Open in Preparation →</a>
        </article>
      </div>`,
  },
  gate: {
    q: 'What’s the Airbnb gate code?',
    headline: 'Found offline, on this device.',
    summary: '4% battery, no signal, and the code is buried in thousands of screenshots. Memoed searches locally.',
    label: 'Illustrative offline scenario',
    render: () => `
      <div class="ans-grid ans-grid-2">
        <article class="offline-panel" data-testid="ans-offline">
          <div class="offline-status" aria-label="Device status"><span class="tnum">4% battery</span><span>No signal</span><span>Offline</span></div>
          <p class="offline-code tnum">#4829*</p>
          <p class="offline-hint">keypad on left post</p>
          <div class="offline-chips"><span>On-device search</span><span>Zero network egress</span><span class="tnum">cloudRequests: 0</span></div>
        </article>
        <article class="ans-card ans-lived" data-testid="ans-your-record">
          <div class="ans-top"><span class="tag tag-lived">Your record</span><span>2 local originals matched</span></div>
          <ul class="ans-sources">
            <li><strong>Host message screenshot</strong><span>Nov 13 · “Gate code #4829*, keypad on the left post.”</span></li>
            <li><strong>Voice note from the drive</strong><span>0:06 · “Gate keypad is on the left post.”</span></li>
          </ul>
          <p class="ans-flag">Searched locally across your originals with zero network requests.</p>
        </article>
      </div>`,
  },
  milo: {
    q: 'What was Milo’s October vet dosage?',
    headline: '12.5 mg, twice daily.',
    summary: 'High stakes need the original, not a plausible guess.',
    label: 'Illustrative scenario · not veterinary advice',
    render: () => `
      <div class="ans-grid ans-grid-2">
        <article class="ans-card ans-lived" data-testid="ans-your-record">
          <div class="ans-top"><span class="tag tag-lived">Your record</span><span>Vet receipt photo · Oct 14</span></div>
          <p class="ans-dose tnum">12.5 mg <span>twice daily</span></p>
          <p class="ans-flag">Cross-checked with your parking-lot voice note · 0:14</p>
        </article>
        <article class="ans-card ans-guess" data-testid="ans-generic-guess">
          <div class="ans-top"><span class="tag tag-muted">Generic AI · Rejected</span><span>No source</span></div>
          <p class="ans-guess-text"><s>“A typical dose is around 10 mg once a day.”</s></p>
          <p class="ans-flag">A plausible guess with no original behind it—so Memoed won’t use it.</p>
        </article>
      </div>`,
  },
};

const askFormEl = document.getElementById('mem-ask-form');
const askInputEl = document.getElementById('mem-ask-input');
const answerEl = document.getElementById('mem-answer');
const chipEls = [...document.querySelectorAll('.chip[data-q]')];
const HASH_SOURCES = { dawn: DAWN_TEXT, inn: INN_TEXT };

function fillHashes(root) {
  root.querySelectorAll('[data-hash-of]').forEach(async (el) => {
    const hex = await sha256Hex(HASH_SOURCES[el.dataset.hashOf] || '');
    el.textContent = shortHash(hex);
    if (hex) el.title = hex;
  });
}

function renderScenario(key, { fromInput = false } = {}) {
  const sc = SCENARIOS[key];
  if (!sc) return;
  chipEls.forEach((c) => {
    const on = c.dataset.q === key;
    c.classList.toggle('is-active', on);
    c.setAttribute('aria-pressed', String(on));
  });
  if (!fromInput) askInputEl.value = sc.q;
  answerEl.dataset.scenario = key;
  answerEl.innerHTML = `
    <div class="answer-head">
      <div>
        ${sc.label ? `<p class="answer-label" data-testid="answer-illustrative">${esc(sc.label)}</p>` : ''}
        <h3 class="answer-title">${esc(sc.headline)}</h3>
        <p class="answer-summary">${esc(sc.summary)}</p>
      </div>
    </div>
    ${sc.render()}`;
  fillHashes(answerEl);
}

function resolveQuestion(raw) {
  const q = raw.toLowerCase();
  if (/gate|code|airbnb|keypad|door/.test(q)) return 'gate';
  if (/milo|vet|dose|dosage|mg|dog|fever/.test(q)) return 'milo';
  if (/park|inn|hotel|lodg|headache/.test(q)) return 'parking';
  if (/beach|carmel|come back|visit|dawn|south|north/.test(q)) return 'beach';
  return null;
}

chipEls.forEach((c) => c.addEventListener('click', () => renderScenario(c.dataset.q)));
askFormEl.addEventListener('submit', (e) => {
  e.preventDefault();
  const key = resolveQuestion(askInputEl.value);
  if (key) {
    renderScenario(key, { fromInput: true });
    return;
  }
  chipEls.forEach((c) => {
    c.classList.remove('is-active');
    c.setAttribute('aria-pressed', 'false');
  });
  answerEl.dataset.scenario = 'none';
  answerEl.innerHTML = `
    <div class="answer-head">
      <div>
        <h3 class="answer-title">This page answers four sample questions.</h3>
        <p class="answer-summary">Pick one above, or open the Workspace to search every sample record.</p>
        <a class="text-link" href="${WS}&view=memories">Open Memories in Workspace →</a>
      </div>
    </div>`;
});

renderScenario('beach');

/* ------------------------------------------------------------------
   03 Preparation — non-destructive correction (caramel → Carmel)
   ------------------------------------------------------------------ */
const RAW_ORIGINAL = 'The water’s so clear. This is caramel Beach. I really love it here—let’s come back.';
const fixEl = document.getElementById('prep-fix');
const fixApplyBtn = document.getElementById('fix-apply');
const fixUndoBtn = document.getElementById('fix-undo');
const fixHashEl = document.getElementById('fix-hash');
const fixEntryEl = document.getElementById('fix-entry');
const fixEmptyEl = document.getElementById('fix-empty');
const fixLayerMeta = document.getElementById('fix-layer-meta');
const dawnCard = document.getElementById('prep-card-dawn');
const dawnStatus = document.getElementById('prep-dawn-status');
const dawnReview = document.getElementById('prep-dawn-review');
const parkingCard = document.getElementById('prep-card-parking');
const parkingStatus = document.getElementById('prep-parking-status');
const impactDawn = document.getElementById('impact-dawn');
const impactParking = document.getElementById('impact-parking');

let rawHash = null;
sha256Hex(RAW_ORIGINAL).then((hex) => {
  rawHash = hex;
  fixHashEl.textContent = shortHash(hex);
  if (hex) fixHashEl.title = hex;
});

function setCorrection(applied) {
  fixEl.dataset.applied = String(applied);
  fixApplyBtn.setAttribute('aria-pressed', String(applied));
  fixApplyBtn.disabled = applied;
  fixApplyBtn.textContent = applied ? 'Correction applied' : 'Apply correction: caramel → Carmel';
  fixUndoBtn.hidden = !applied;
  fixEntryEl.hidden = !applied;
  fixEmptyEl.hidden = applied;
  fixLayerMeta.textContent = applied ? '1 correction · just now' : 'No corrections yet';

  dawnCard.dataset.status = applied ? 'review' : 'ok';
  dawnStatus.textContent = applied ? 'Needs review' : 'Your record leads';
  dawnReview.hidden = !applied;
  impactDawn.textContent = applied ? 'Needs review' : 'Linked';

  // The parking item has no link to the corrected original, so it never changes.
  parkingCard.dataset.status = applied ? 'untouched' : 'ok';
  parkingStatus.textContent = applied ? 'Untouched' : 'From your record';
  impactParking.textContent = applied ? 'Untouched' : 'Not linked';

  // The protected original's hash is recomputed to show it did not change.
  sha256Hex(RAW_ORIGINAL).then((hex) => {
    fixHashEl.textContent = `${shortHash(hex)}${applied && hex === rawHash ? ' · unchanged' : ''}`;
  });
}

fixApplyBtn.addEventListener('click', () => {
  setCorrection(true);
  fixUndoBtn.focus();
});
fixUndoBtn.addEventListener('click', () => {
  setCorrection(false);
  fixApplyBtn.focus();
});
