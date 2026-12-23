/**
 * Main-market / slot bidding windows.
 * All cutoffs use the API server clock converted to Asia/Kolkata,
 * never the player's device timezone.
 *
 * Open session: accepted only while IST time is strictly before open time.
 * At open time (and every second after) open bids are rejected.
 */

const { query } = require('../config/db');
const { MARKET_RESET_MINUTES } = require('../utils/istDate');
const { nowSecondsIST } = require('../utils/istTime');

const OPEN_ONLY_GAMES = new Set([
  'jodi',
  'full-sangam',
  'half-sangam-a',
  'half-sangam-b',
]);

function bidError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function isSlotMarketId(marketId) {
  const id = String(marketId || '');
  return id.startsWith('starline-') || id.startsWith('jackpot-');
}

function isOpenOnlyGame(marketId, gameId) {
  if (isSlotMarketId(marketId)) return false;
  return OPEN_ONLY_GAMES.has(String(gameId || ''));
}

/** TIME / "HH:MM[:SS]" / Date → seconds from IST midnight. */
function sqlTimeToSeconds(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const hh = String(value.getUTCHours()).padStart(2, '0');
    const mm = String(value.getUTCMinutes()).padStart(2, '0');
    const ss = String(value.getUTCSeconds()).padStart(2, '0');
    return sqlTimeToSeconds(`${hh}:${mm}:${ss}`);
  }
  const raw = String(value).trim();
  const m = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3] || 0);
  if (h > 23 || min > 59 || sec > 59) return null;
  return h * 3600 + min * 60 + sec;
}

function marketPhase({ openSec, closeSec, nowSec }) {
  const resetSec = MARKET_RESET_MINUTES * 60;
  const overnight = closeSec <= openSec;

  if (!overnight) {
    if (nowSec < resetSec) return 'after-close';
    if (nowSec < openSec) return 'pre-open';
    if (nowSec < closeSec) return 'between';
    return 'after-close';
  }

  if (nowSec < resetSec && nowSec >= closeSec) return 'after-close';
  if (nowSec >= closeSec && nowSec < openSec) return 'pre-open';
  return 'between';
}

function sessionAllowed(phase, session) {
  if (phase === 'pre-open') return session === 'open' || session === 'close';
  if (phase === 'between') return session === 'close';
  return false;
}

function evaluateMainMarketWindow({
  openTime,
  closeTime,
  gameId,
  marketId,
  bids,
  nowSec = nowSecondsIST(),
}) {
  const openSec = sqlTimeToSeconds(openTime);
  const closeSec = sqlTimeToSeconds(closeTime);
  if (openSec == null || closeSec == null) {
    return {
      ok: false,
      code: 'MARKET_TIME_MISSING',
      message: 'Market open/close time is not set',
    };
  }

  const phase = marketPhase({ openSec, closeSec, nowSec });
  const openOnly = isOpenOnlyGame(marketId, gameId);

  if (phase === 'after-close') {
    return {
      ok: false,
      code: 'MARKET_CLOSED',
      message: 'Bidding is closed for this market',
      phase,
    };
  }

  if (openOnly && phase !== 'pre-open') {
    return {
      ok: false,
      code: 'OPEN_ONLY_CLOSED',
      message:
        'Jodi and Sangam bids close at market open time and cannot be placed after that',
      phase,
    };
  }

  for (const bid of bids || []) {
    if (openOnly) {
      if (bid.session && bid.session !== 'open') {
        return {
          ok: false,
          code: 'OPEN_ONLY_GAME',
          message: 'This game can be played in Open session only',
          phase,
        };
      }
      continue;
    }

    const session = bid.session === 'close' ? 'close' : 'open';
    if (!sessionAllowed(phase, session)) {
      return {
        ok: false,
        code: session === 'open' ? 'OPEN_SESSION_CLOSED' : 'CLOSE_SESSION_CLOSED',
        message:
          session === 'open'
            ? 'Open session closed at market open time'
            : 'Close session is closed',
        phase,
      };
    }
  }

  return { ok: true, phase };
}

function evaluateSlotWindow({ closeMinutes, nowSec = nowSecondsIST() }) {
  const closeSec = Number(closeMinutes) * 60;
  if (!Number.isFinite(closeSec)) {
    return {
      ok: false,
      code: 'SLOT_TIME_MISSING',
      message: 'Slot close time is not set',
    };
  }
  if (nowSec >= closeSec) {
    return {
      ok: false,
      code: 'SLOT_CLOSED',
      message: 'This slot is closed',
    };
  }
  return { ok: true };
}

async function assertBidWindow({ marketId, gameId, bids }) {
  const nowSec = nowSecondsIST();
  const id = String(marketId || '');

  if (id.startsWith('starline-') || id.startsWith('jackpot-')) {
    const table = id.startsWith('starline-') ? 'starline_slots' : 'jackpot_slots';
    const rows = await query(
      `SELECT close_minutes AS closeMinutes, is_active AS isActive
       FROM ${table} WHERE id = :id LIMIT 1`,
      { id }
    );
    if (!rows[0] || !rows[0].isActive) {
      throw bidError(
        403,
        id.startsWith('starline-') ? 'STARLINE_OFF' : 'JACKPOT_OFF',
        'This game is currently disabled'
      );
    }
    for (const b of bids) {
      if (b.session && b.session !== 'open') {
        throw bidError(
          400,
          id.startsWith('starline-') ? 'STARLINE_OPEN_ONLY' : 'JACKPOT_OPEN_ONLY',
          'This line accepts Open session only'
        );
      }
      b.session = 'open';
    }
    const slot = evaluateSlotWindow({
      closeMinutes: rows[0].closeMinutes,
      nowSec,
    });
    if (!slot.ok) {
      throw bidError(
        400,
        id.startsWith('starline-') ? 'STARLINE_CLOSED' : 'JACKPOT_CLOSED',
        slot.message
      );
    }
    return;
  }

  const rows = await query(
    `SELECT id, open_time AS openTime, close_time AS closeTime, is_active AS isActive
     FROM markets WHERE id = :id LIMIT 1`,
    { id }
  );
  if (!rows[0] || !rows[0].isActive) {
    throw bidError(403, 'MARKET_OFF', 'This market is currently disabled');
  }

  const verdict = evaluateMainMarketWindow({
    openTime: rows[0].openTime,
    closeTime: rows[0].closeTime,
    gameId,
    marketId: id,
    bids,
    nowSec,
  });
  if (!verdict.ok) {
    throw bidError(400, verdict.code, verdict.message);
  }

  if (isOpenOnlyGame(id, gameId)) {
    for (const b of bids) b.session = undefined;
  }
}

module.exports = {
  OPEN_ONLY_GAMES,
  isOpenOnlyGame,
  isSlotMarketId,
  sqlTimeToSeconds,
  marketPhase,
  evaluateMainMarketWindow,
  evaluateSlotWindow,
  assertBidWindow,
};
