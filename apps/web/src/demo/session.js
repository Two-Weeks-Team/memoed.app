const TAB_KEY = 'memoed.demo.tab.v1';
const ACTIVITY_THROTTLE_MS = 1_000;
const POLL_MS = 2_000;
const CLOCK_MS = 200;

function countdown(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
}

export function mountDemoSession({ fetch, root, onAdmitted, onExpired }) {
  const start = root.querySelector('#start-demo');
  const end = root.querySelector('#end-demo');
  const waiting = root.querySelector('#availability');
  const warning = root.querySelector('#idle-warning');
  const remaining = root.querySelector('#remaining');
  const entry = root.querySelector('#entry');
  const active = root.querySelector('#active');
  let tabId;
  try {
    tabId = sessionStorage.getItem(TAB_KEY) || crypto.randomUUID();
    sessionStorage.setItem(TAB_KEY, tabId);
  } catch {
    waiting.textContent = 'This browser blocks the temporary storage needed for the demo.';
    return;
  }

  let state;
  let receivedAt = 0;
  let generation;
  let requestNumber = 0;
  let acceptedNumber = 0;
  let online = false;
  let releasePending = false;
  let claiming = false;
  let lastGesture;
  let lastSendAt = -Infinity;
  let gestureTimer;
  let availabilityRequest = false;
  let recentInputAt = -Infinity;
  let lastExpiredGeneration;

  const serverTime = () => (state?.serverNow ?? 0) + (performance.now() - receivedAt);
  const valid = (expected) => online && !releasePending && state?.mine &&
    expected === generation && state.generation === generation &&
    serverTime() < Math.min(state.hardEndsAt, state.idleEndsAt);
  const switchView = (admitted) => { active.hidden = !admitted; entry.hidden = admitted; };

  function expire() {
    if (generation === undefined) return;
    lastExpiredGeneration = generation;
    generation = undefined;
    clearTimeout(gestureTimer);
    gestureTimer = undefined;
    lastGesture = undefined;
    switchView(false);
    onExpired();
  }

  function render() {
    if (generation !== undefined && state?.mine) {
      const time = serverTime();
      const finishesAt = Math.min(state.hardEndsAt, state.idleEndsAt);
      if (time >= finishesAt) {
        expire();
        void refresh();
      } else {
        remaining.textContent = `${countdown(state.hardEndsAt - time)} remaining`;
        remaining.dataset.hardEndsAt = state.hardEndsAt;
        const message = !online ? 'Reconnecting. Changes are paused until the room responds.' :
          time >= state.idleWarnAt ? `Ending in ${countdown(finishesAt - time)}. Interact to keep going.` : '';
        warning.hidden = !message;
        if (warning.textContent !== message) warning.textContent = message;
        return;
      }
    }

    start.disabled = !online || claiming || releasePending || state?.state !== 'available';
    let message = 'Checking the demo room…';
    if (!online && state) message = 'The demo room is unavailable. Checking again…';
    else if (online && state?.state === 'available') message = 'Available';
    else if (online && state?.state === 'resetting') message = 'Restoring the sample collection…';
    else if (online && state?.hardEndsAt) {
      message = `Current session ends in up to ${countdown(state.hardEndsAt - serverTime())}`;
    }
    if (waiting.textContent !== message) waiting.textContent = message;
  }

  async function request(action, body) {
    const number = ++requestNumber;
    try {
      const response = await fetch(`/api/demo/${action}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Memoed-Demo-Tab': tabId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        credentials: 'same-origin', cache: 'no-store',
      });
      if (!response.ok && response.status !== 409) throw new Error('Demo endpoint unavailable');
      const next = await response.json();
      if (!Number.isFinite(next.serverNow) || typeof next.seedRevision !== 'string') throw new Error('Invalid room state');
      if (state && (next.serverNow < state.serverNow ||
        (next.serverNow === state.serverNow && number < acceptedNumber))) return;
      online = true;
      state = next;
      receivedAt = performance.now();
      acceptedNumber = Math.max(number, acceptedNumber);
      if (!next.mine) {
        if (generation === undefined) onExpired();
        else expire();
      }
      if (next.mine && !releasePending && next.generation !== lastExpiredGeneration && generation !== next.generation) {
        expire();
        generation = next.generation;
        const expected = generation;
        switchView(true);
        const stillMine = () => valid(expected);
        await onAdmitted({ ...next, canMutate: stillMine,
          async confirm() {
            await request('status');
            return stillMine();
          } });
      }
    } catch {
      if (number >= acceptedNumber) {
        online = false;
        state ??= { state: 'unavailable' };
      }
    } finally {
      render();
    }
  }

  async function refresh() {
    if (availabilityRequest || releasePending) return;
    availabilityRequest = true;
    try { await request('status'); }
    finally { availabilityRequest = false; }
  }

  async function sendGesture() {
    gestureTimer = undefined;
    const gesture = lastGesture;
    lastGesture = undefined;
    if (!gesture || !valid(gesture.generation)) return;
    lastSendAt = performance.now();
    await request('activity', { kind: gesture.kind, generation: gesture.generation,
      ageMs: Math.floor(lastSendAt - gesture.at) });
  }

  function observe(event) {
    if (!event.isTrusted || !valid(generation)) return;
    const at = performance.now();
    if (event.type === 'scroll' && at - recentInputAt > 1_000) return;
    if (event.type !== 'scroll') recentInputAt = at;
    lastGesture = { kind: event.type, at, generation };
    if (gestureTimer === undefined) {
      gestureTimer = setTimeout(sendGesture, Math.max(0, ACTIVITY_THROTTLE_MS - (at - lastSendAt)));
    }
  }
  for (const name of ['pointerdown', 'click', 'keydown', 'wheel', 'touchstart', 'scroll', 'input']) {
    active.addEventListener(name, observe, { capture: true, passive: true });
  }

  start.addEventListener('click', async () => {
    if (start.disabled) return;
    claiming = true;
    render();
    await request('claim', {});
    claiming = false;
    render();
  });
  end.addEventListener('click', async () => {
    if (generation === undefined || releasePending) return;
    const previous = generation;
    releasePending = true;
    expire();
    await request('release', { generation: previous });
    releasePending = false;
    await refresh();
  });

  setInterval(render, CLOCK_MS);
  setInterval(refresh, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  void refresh();
}
