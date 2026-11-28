const MAX_SESSION_MS = 600_000;
const IDLE_WARN_MS = 60_000;
const IDLE_END_MS = 70_000;
const RESET_RETRY_MS = 1_000;
const MAX_ACTIVITY_AGE_MS = 3_000;
const ACTIVITY = new Set(['pointerdown', 'click', 'keydown', 'wheel', 'touchstart', 'scroll', 'input']);

function deadlines(lease) {
  return {
    hardEndsAt: lease.startedAt + MAX_SESSION_MS,
    idleWarnAt: lease.lastActiveAt + IDLE_WARN_MS,
    idleEndsAt: lease.lastActiveAt + IDLE_END_MS,
  };
}

function matches(room, { token, tabId, generation } = {}, requireGeneration = false) {
  return Boolean(room.lease && !room.resetting && token && tabId &&
    token === room.lease.token && tabId === room.lease.tabId &&
    (!requireGeneration || generation === room.generation));
}

export function createDemoRoomPolicy({ now = Date.now, randomToken, store, seedRevision }) {
  const read = () => store.read() ?? { generation: 1, resetting: false, lease: null };

  function finishReset(room, at) {
    const clean = { generation: room.generation + 1, resetting: false, lease: null };
    try {
      store.write(clean);
      return clean;
    } catch {
      // The persisted revoked state refuses new admission until a reset can finish.
      const retry = { ...room, retryAt: at + RESET_RETRY_MS };
      store.write(retry);
      return retry;
    }
  }

  function reset(room, at) {
    const resetting = { generation: room.generation, resetting: true, lease: null, retryAt: at + RESET_RETRY_MS };
    store.write(resetting);
    return finishReset(resetting, at);
  }

  function settle(at) {
    const room = read();
    if (room.resetting) return at >= room.retryAt ? finishReset(room, at) : room;
    if (!room.lease) return room;
    const { hardEndsAt, idleEndsAt } = deadlines(room.lease);
    return at >= Math.min(hardEndsAt, idleEndsAt) ? reset(room, at) : room;
  }

  function snapshot(room, at, identity) {
    const timing = room.lease ? deadlines(room.lease) : null;
    const mine = matches(room, identity);
    let state = 'available';
    if (room.resetting) state = 'resetting';
    else if (timing) state = at >= timing.idleWarnAt ? 'warning' : 'active';
    return {
      state, serverNow: at, seedRevision, mine, hardEndsAt: timing?.hardEndsAt ?? null,
      ...(mine ? {
        generation: room.generation, startedAt: room.lease.startedAt,
        idleWarnAt: timing.idleWarnAt, idleEndsAt: timing.idleEndsAt,
      } : {}),
    };
  }

  return {
    status(identity) {
      const at = now();
      return snapshot(settle(at), at, identity);
    },
    claim(identity) {
      const at = now();
      const room = settle(at);
      if (room.lease || room.resetting) return { snapshot: snapshot(room, at, identity) };
      const token = randomToken();
      const claimed = { ...room, lease: { token, tabId: identity.tabId, startedAt: at, lastActiveAt: at } };
      store.write(claimed);
      return { token, snapshot: snapshot(claimed, at, { ...identity, token }) };
    },
    activity(identity, gesture) {
      const at = now();
      const room = settle(at);
      if (
        !matches(room, identity, true) || !ACTIVITY.has(gesture?.kind) ||
        !Number.isSafeInteger(gesture.ageMs) || gesture.ageMs < 0 || gesture.ageMs > MAX_ACTIVITY_AGE_MS
      ) {
        return { ...snapshot(room, at, identity), accepted: false };
      }
      const lastActiveAt = Math.max(room.lease.lastActiveAt, at - gesture.ageMs);
      const active = { ...room, lease: { ...room.lease, lastActiveAt } };
      if (lastActiveAt !== room.lease.lastActiveAt) store.write(active);
      return { ...snapshot(active, at, identity), accepted: true };
    },
    release(identity) {
      const at = now();
      const room = settle(at);
      const accepted = matches(room, identity, true);
      return { ...snapshot(accepted ? reset(room, at) : room, at, identity), accepted };
    },
    nextAlarm() {
      const room = read();
      if (room.resetting) return room.retryAt;
      if (!room.lease) return null;
      const at = now();
      const { hardEndsAt, idleWarnAt, idleEndsAt } = deadlines(room.lease);
      return Math.min(hardEndsAt, at < idleWarnAt ? idleWarnAt : idleEndsAt);
    },
  };
}
