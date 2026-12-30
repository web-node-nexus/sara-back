/**
 * In-process event feed for apps that are open. Clients long-poll and are
 * answered the moment a chat, result, call or account event happens, so the
 * foreground experience does not depend on FCM latency or polling intervals.
 */
const crypto = require('crypto');

const BOOT_ID = crypto.randomBytes(4).toString('hex');
const MAX_EVENTS = 500;
const MAX_AGE_MS = 2 * 60 * 1000;
const WAIT_MS = 25 * 1000;
const MAX_WAITERS_PER_USER = 3;

let seq = 0;
const events = [];
const waiters = new Map();

function cursorNow() {
  return `${BOOT_ID}:${seq}`;
}

function parseCursor(cursor) {
  const [boot, raw] = String(cursor || '').split(':');
  if (boot !== BOOT_ID) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= seq ? n : null;
}

function isFor(event, user) {
  if (event.audience === 'players') return user.role === 'player';
  if (event.audience === 'staff') return user.role === 'provider' || user.role === 'admin';
  return event.userIds.has(Number(user.id));
}

function eventsSince(after, user) {
  return events
    .filter((e) => e.seq > after && isFor(e, user))
    .map((e) => e.payload);
}

function prune() {
  const cutoff = Date.now() - MAX_AGE_MS;
  while (events.length && (events.length > MAX_EVENTS || events[0].at < cutoff)) {
    events.shift();
  }
}

function publish(target, payload) {
  seq += 1;
  const event = {
    seq,
    at: Date.now(),
    audience: target.audience || null,
    userIds: new Set((target.userIds || []).map(Number).filter(Boolean)),
    payload: { ...payload, sentAt: Date.now() },
  };
  events.push(event);
  prune();

  const wake = (set) => {
    for (const waiter of [...set]) {
      if (isFor(event, waiter.user)) waiter.finish([event.payload]);
    }
  };
  if (event.audience) waiters.forEach(wake);
  else event.userIds.forEach((id) => waiters.has(id) && wake(waiters.get(id)));
}

function publishToUsers(userIds, payload) {
  publish({ userIds }, payload);
}

function publishToAudience(audience, payload) {
  publish({ audience }, payload);
}

/**
 * Resolves with events newer than `cursor`, waiting up to `waitMs`.
 * `reset` tells the client it missed history and should resync.
 */
function waitForEvents(user, cursor, { waitMs = WAIT_MS, signal } = {}) {
  const after = parseCursor(cursor);
  if (after === null) {
    return Promise.resolve({ cursor: cursorNow(), events: [], reset: !!cursor });
  }
  prune();
  const missed = eventsSince(after, user);
  if (missed.length) {
    return Promise.resolve({ cursor: cursorNow(), events: missed, reset: false });
  }

  const id = Number(user.id);
  return new Promise((resolve) => {
    const set = waiters.get(id) || new Set();
    waiters.set(id, set);
    let done = false;
    const waiter = {
      user,
      finish(list) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        set.delete(waiter);
        if (!set.size && waiters.get(id) === set) waiters.delete(id);
        resolve({ cursor: cursorNow(), events: list, reset: false });
      },
    };
    const onAbort = () => waiter.finish([]);
    const timer = setTimeout(onAbort, waitMs);
    signal?.addEventListener('abort', onAbort);
    set.add(waiter);
    if (set.size > MAX_WAITERS_PER_USER) set.values().next().value.finish([]);
  });
}

module.exports = { publishToUsers, publishToAudience, waitForEvents, WAIT_MS };
