// In-process limits for one service instance. They reset on restart; nginx and
// Cloudflare rate limits sit in front of them.

function rateLimited() {
  return Object.assign(new Error('rate_limited'), { code: 'rate_limited' });
}

// Per-key sliding window (max per windowMs) plus a rolling 24 h cap (dailyMax).
export function createRateLimiter({ max, windowMs, dailyMax, clock = Date.now, maxKeys = 100_000 }) {
  if (![max, windowMs, dailyMax].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError('invalid_rate_limit');
  }
  const day = 86_400_000;
  const history = new Map();
  return {
    take(key) {
      const now = clock();
      const kept = (history.get(key) ?? []).filter((time) => time > now - day);
      if (kept.length >= dailyMax || kept.filter((time) => time > now - windowMs).length >= max) {
        history.set(key, kept);
        throw rateLimited();
      }
      kept.push(now);
      history.delete(key);
      history.set(key, kept);
      // Bound memory: drop the least recently used keys.
      while (history.size > maxKeys) history.delete(history.keys().next().value);
    },
  };
}

// Wraps an owner-only route so each owner is rate limited before the route runs.
// Any further arguments (the request's App Check token) reach the route unchanged.
export function limitOwnerRoute(limiter, execute) {
  return async (actor, command, ...rest) => {
    limiter.take(actor.ownerId);
    return execute(actor, command, ...rest);
  };
}

// Non-queuing semaphore: try() returns a release function or throws rate_limited.
export function createConcurrencyLimit(max) {
  if (!Number.isSafeInteger(max) || max <= 0) throw new TypeError('invalid_concurrency_limit');
  let active = 0;
  return {
    try() {
      if (active >= max) throw rateLimited();
      active++;
      let released = false;
      return () => { if (!released) { released = true; active--; } };
    },
  };
}

// Serializes async work per key (quota checks for one account).
export function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, work) {
    const previous = tails.get(key) ?? Promise.resolve();
    let unlock;
    const current = new Promise((resolve) => { unlock = resolve; });
    const tail = previous.then(() => current);
    tails.set(key, tail);
    await previous;
    try { return await work(); }
    finally {
      unlock();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
