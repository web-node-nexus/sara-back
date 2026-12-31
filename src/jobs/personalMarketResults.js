/**
 * Personal (admin) main markets:
 * 5 minutes after open time, declare the open panna/digit with least or zero bets.
 * 5 minutes after close time, first pick the jodi with least or zero bets,
 * then open the close panna of that close digit with least or zero bets.
 */
const { query } = require('../config/db');
const {
  getAppSettings,
  canAutoResultForMarket,
} = require('../services/appSettings');
const { declareMarketResult } = require('../services/declareResult');
const { loadCatalog } = require('../services/scrapeSyncStore');
const { normalizeMarketName } = require('../utils/listedMarkets');
const { parseMatkaResult } = require('../utils/matkaResult');
const {
  marketGameDateForMarket,
  marketBidBounds,
  toMysqlDatetime,
  istWeekdayKey,
  shiftIstDate,
  timeToMinutes,
  isOvernightMarket,
} = require('../utils/istDate');
const { pickTiedLeast } = require('../utils/slotTime');
const { panasForAnk, panaAnk } = require('../data/starlinePanas');

const DELAY_MINUTES = 5;

const JODI_GAMES = new Set([
  'jodi',
  'jodi-bulk',
  'jodi-family',
  'red-jodi',
  'cycle-jodi',
  'digit-based-jodi',
  'double-digit',
]);

const SANGAM_GAMES = new Set(['full-sangam', 'half-sangam-a', 'half-sangam-b']);

let jobRunning = false;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function istStamp(dateStr, minutes) {
  let mins = Math.max(0, Number(minutes) || 0);
  let day = String(dateStr || '').slice(0, 10);
  while (mins >= 24 * 60) {
    mins -= 24 * 60;
    day = shiftIstDate(day, 1);
  }
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return new Date(`${day}T${pad2(h)}:${pad2(m)}:00+05:30`);
}

function isDue(dateStr, timeValue, now = new Date()) {
  const due = istStamp(dateStr, timeToMinutes(timeValue) + DELAY_MINUTES);
  return now.getTime() >= due.getTime();
}

function closeDateFor(market, dateStr) {
  return isOvernightMarket(market.openTime, market.closeTime)
    ? shiftIstDate(dateStr, 1)
    : dateStr;
}

function playsOn(playDays, dateStr) {
  const raw = String(playDays || '').trim();
  if (!raw) return true;
  const day = istWeekdayKey(dateStr);
  return raw
    .split(/[,|]/)
    .map((d) => {
      const t = d.trim();
      if (!t) return '';
      return t.slice(0, 1).toUpperCase() + t.slice(1, 3).toLowerCase();
    })
    .includes(day);
}

function addAmount(map, key, amount) {
  if (key == null || key === '') return;
  map[key] = (map[key] || 0) + (Number(amount) || 0);
}

async function loadBids(marketId, dateStr, openTime, closeTime) {
  const bounds = marketBidBounds(dateStr, openTime, closeTime);
  return query(
    `SELECT game_id AS gameId, number_value AS number, points, session
     FROM bids
     WHERE market_id = :marketId
       AND status <> 'cancelled'
       AND created_at >= :start AND created_at < :end`,
    {
      marketId,
      start: toMysqlDatetime(bounds.start),
      end: toMysqlDatetime(bounds.end),
    }
  );
}

function sessionOf(bid) {
  return bid.session === 'close' ? 'close' : 'open';
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function countOpenBid(bid, ankTotals, panaTotals) {
  const pts = Number(bid.points) || 0;
  const raw = String(bid.number || '').trim();
  const n = digitsOnly(raw);

  if (JODI_GAMES.has(bid.gameId)) return;
  if (bid.gameId === 'full-sangam') {
    const m = raw.match(/^(\d{3})-(\d{3})$/);
    if (m) {
      addAmount(panaTotals, m[1], pts);
      const ank = panaAnk(m[1]);
      if (ank != null) addAmount(ankTotals, ank, pts);
    }
    return;
  }
  if (bid.gameId === 'half-sangam-b') {
    const m = raw.match(/^(\d{3})-([0-9])$/);
    if (m) {
      addAmount(panaTotals, m[1], pts);
      const ank = panaAnk(m[1]);
      if (ank != null) addAmount(ankTotals, ank, pts);
    }
    return;
  }
  if (bid.gameId === 'half-sangam-a') return;
  if (sessionOf(bid) === 'close') return;

  if (/^\d$/.test(n) || /^\d$/.test(raw)) {
    addAmount(ankTotals, Number(n || raw), pts);
    return;
  }
  if (bid.gameId === 'odd-even') {
    const odd = raw.toLowerCase() === 'odd';
    const even = raw.toLowerCase() === 'even';
    for (let d = 0; d <= 9; d += 1) {
      if ((odd && d % 2 === 1) || (even && d % 2 === 0)) {
        addAmount(ankTotals, d, pts);
      }
    }
    return;
  }
  if (/^\d{3}$/.test(raw)) {
    addAmount(panaTotals, raw, pts);
    const ank = panaAnk(raw);
    if (ank != null) addAmount(ankTotals, ank, pts);
  }
}

function pickOpenOutcome(bids) {
  const ankTotals = Array.from({ length: 10 }, () => 0);
  const panaTotals = {};
  for (const bid of bids) countOpenBid(bid, ankTotals, panaTotals);

  const ank = pickTiedLeast(ankTotals.map((amount, value) => ({ value, amount })));
  const panas = panasForAnk(ank);
  const pana = pickTiedLeast(
    panas.map((value) => ({ value, amount: panaTotals[value] || 0 }))
  );
  if (ank == null || !pana) return null;
  return { pana, ank: String(ank), text: `${pana}-${ank}` };
}

function pickCloseOutcome(bids, openDigit, openPana) {
  const jodiTotals = Array.from({ length: 10 }, () => 0);
  const panaTotals = {};
  const open = String(openDigit || '');

  for (const bid of bids) {
    const pts = Number(bid.points) || 0;
    const raw = String(bid.number || '').trim();
    const n = digitsOnly(raw);

    if (JODI_GAMES.has(bid.gameId) && /^\d{2}$/.test(n) && n[0] === open) {
      addAmount(jodiTotals, Number(n[1]), pts);
    }

    if (bid.gameId === 'full-sangam') {
      const m = raw.match(/^(\d{3})-(\d{3})$/);
      if (m && (!openPana || m[1] === openPana)) addAmount(panaTotals, m[2], pts);
      continue;
    }
    if (bid.gameId === 'half-sangam-a') {
      const m = raw.match(/^([0-9])-(\d{3})$/);
      if (m && m[1] === open) addAmount(panaTotals, m[2], pts);
      continue;
    }
    if (SANGAM_GAMES.has(bid.gameId)) continue;
    if (sessionOf(bid) !== 'close') continue;
    if (/^\d{3}$/.test(raw)) addAmount(panaTotals, raw, pts);
  }

  const closeDigit = pickTiedLeast(
    jodiTotals.map((amount, value) => ({ value, amount }))
  );
  const panas = panasForAnk(closeDigit);
  const closePana = pickTiedLeast(
    panas.map((value) => ({ value, amount: panaTotals[value] || 0 }))
  );
  if (closeDigit == null || !closePana) return null;
  return {
    closeDigit: String(closeDigit),
    closePana,
    text: `${closePana}-${closeDigit}`,
  };
}

async function currentResult(marketId, dateStr) {
  const rows = await query(
    `SELECT result FROM market_daily
     WHERE market_id = :marketId AND result_date = :date
     LIMIT 1`,
    { marketId, date: dateStr }
  );
  return parseMatkaResult(rows[0]?.result || '');
}

async function declareDueMarket(market, dateStr, now = new Date(), { catchUp = false } = {}) {
  if (!playsOn(market.playDays, dateStr)) return;
  let parsed = await currentResult(market.id, dateStr);
  const bids = await loadBids(
    market.id,
    dateStr,
    market.openTime,
    market.closeTime
  );
  // Do not invent yesterday results for idle markets on first deploy.
  if (catchUp && !parsed.hasOpen && !parsed.hasClose && !bids.length) return;

  if (!parsed.hasOpen && isDue(dateStr, market.openTime, now)) {
    const open = pickOpenOutcome(bids);
    if (open) {
      await declareMarketResult({
        marketId: market.id,
        marketName: market.name,
        result: open.text,
        openTime: market.openTime,
        closeTime: market.closeTime,
        source: 'admin',
        session: 'open',
        resultDate: dateStr,
      });
      parsed = await currentResult(market.id, dateStr);
    }
  }

  if (
    parsed.hasOpen &&
    !parsed.hasClose &&
    isDue(closeDateFor(market, dateStr), market.closeTime, now)
  ) {
    const close = pickCloseOutcome(bids, parsed.openDigit, parsed.openPana);
    if (close) {
      await declareMarketResult({
        marketId: market.id,
        marketName: market.name,
        result: close.text,
        openTime: market.openTime,
        closeTime: market.closeTime,
        source: 'admin',
        session: 'close',
        resultDate: dateStr,
      });
    }
  }
}

async function runPersonalMarketResultsOnce() {
  if (jobRunning) return { skipped: true, reason: 'running' };
  jobRunning = true;
  try {
    const settings = await getAppSettings();
    if (!settings.autoResult || settings.personalAutoResult === false) {
      return { skipped: true };
    }

    const markets = await query(
      `SELECT id, name, open_time AS openTime, close_time AS closeTime,
              play_days AS playDays
       FROM markets
       WHERE source = 'admin'
         AND is_active = 1
         AND id NOT LIKE 'starline-%'
         AND id NOT LIKE 'jackpot-%'`
    );

    const catalog = await loadCatalog().catch(() => new Map());
    const scrapeRows = await query(
      `SELECT name FROM markets
       WHERE source = 'scrape'
         AND id NOT LIKE 'starline-%'
         AND id NOT LIKE 'jackpot-%'`
    ).catch(() => []);
    const websiteNames = new Set([
      ...catalog.keys(),
      ...(scrapeRows || []).map((row) => normalizeMarketName(row.name)),
    ]);
    const now = new Date();
    let checked = 0;
    for (const market of markets) {
      if (!canAutoResultForMarket(settings, market.name, market.id, 'personal')) {
        continue;
      }
      // Website-named markets wait for scrape. Personal auto-result must not
      // declare first, or scrape would be blocked by the admin lock.
      if (websiteNames.has(normalizeMarketName(market.name))) continue;
      const today = marketGameDateForMarket(market.openTime, market.closeTime);
      const yesterday = shiftIstDate(today, -1);
      try {
        await declareDueMarket(market, yesterday, now, { catchUp: true });
        await declareDueMarket(market, today, now);
        checked += 1;
      } catch (err) {
        console.error(
          `[personal-result] ${market.id} ${today}:`,
          err.message || err
        );
      }
    }
    return { checked, markets: markets.length };
  } finally {
    jobRunning = false;
  }
}

function startPersonalMarketResultJob() {
  const tick = () => {
    void runPersonalMarketResultsOnce().catch((err) =>
      console.error('[personal-result] job error:', err.message)
    );
  };
  tick();
  setInterval(tick, 15_000);
  console.log(
    '[personal-result] Auto-result every 15s (+5 min after open/close)'
  );
}

module.exports = {
  DELAY_MINUTES,
  pickOpenOutcome,
  pickCloseOutcome,
  runPersonalMarketResultsOnce,
  startPersonalMarketResultJob,
};
