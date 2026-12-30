/**
 * Market scraper job — https://dpbossss.com/
 *
 * - Full market sync runs once a day (see dailyMarketSync.js)
 * - Every 2 minutes a light check looks only for new results
 * - Updates results only for markets admin/seed already added
 * - Matches scraped names to those markets; unmatched website rows are skipped
 * - Does not insert new markets from the scrape site
 * - First scrape of a game day inserts market_daily; later scrapes reuse that row
 * - When a real result appears, updates the same daily row and live market result
 * - Sends a result push only when a result is newly declared or changes
 *
 * Target URL: env SCRAPE_URL (defaults to https://dpbossss.com/)
 */

const axios = require('axios');
const cheerio = require('cheerio');
const { query } = require('../config/db');
const cache = require('../config/redis');
const { config } = require('../config/env');
const {
  upsertMarketDaily,
  clearScrapeDailyResult,
  isDeclaredResult,
  normalizeResult,
  ensureDeclareColumns,
} = require('../services/marketDaily');
const {
  marketGameDateString,
  marketGameDateForMarket,
  shiftIstDate,
  toMysqlDatetime,
} = require('../utils/istDate');
const { loadCatalog } = require('../services/scrapeSyncStore');
const { parseMatkaResult } = require('../utils/matkaResult');
const { resetLiveMarketsIfDue } = require('./resetMarkets');
const { settleMarketBids } = require('../services/settleMarketBids');
const { reverseMarketResult } = require('../services/declareResult');
const { clearChartCache } = require('../services/marketCharts');
const {
  notifyResultToAllPlayersAsync,
  detectResultKind,
} = require('../services/pushNotifications');
const {
  getAppSettings,
  canAutoResultForMarket,
} = require('../services/appSettings');

const DEFAULT_SCRAPE_URL = 'https://dpbossss.com/';
const ALL_PLAY_DAYS = 'Mon,Tue,Wed,Thu,Fri,Sat,Sun';

/** Optional preferred ids for known names */
const MARKET_ID_MAP = {
  'milan morning': 'milan-morning',
  'kalyan morning': 'kalyan-morning',
  sridevi: 'sridevi',
  'madhur morning': 'madhur-morning',
  'time bazar': 'time-bazar',
  'madhur day': 'madhur-day',
  'milan day': 'milan-day',
  'rajdhani day': 'rajdhani-day',
  'supreme day': 'supreme-day',
  'supreme bazar day': 'supreme-day',
  kalyan: 'kalyan',
  'sridevi night': 'sridevi-night',
  'madhur night': 'madhur-night',
  'supreme night': 'supreme-night',
  'supreme bazar night': 'supreme-night',
  'milan night': 'milan-night',
  'kalyan night': 'kalyan-night',
  'rajdhani night': 'rajdhani-night',
  'main bazar': 'main-bazar',
  'lucknow morning': 'lucknow-morning',
  'ratan day': 'ratan-day',
  'worli mumbai night': 'worli-mumbai-night',
  'time night': 'time-night',
  'kalyan evening': 'kalyan-evening',
};

let scrapeRunning = false;
/** First successful scrape after boot stores already-live results without a push flood. */
let scrapeBootstrapped = false;
/** Website market list saved by the daily sync. */
let catalog = new Map();
let catalogLoaded = false;
/** Stale results already rejected today, so they are not re-checked. */
const ignoredStale = new Set();
/** Fast parsing is trusted only while it agrees with the full parser. */
let fastParseTrusted = false;

function scrapeTargetUrl() {
  return String(config.scrapeUrl || DEFAULT_SCRAPE_URL).trim() || DEFAULT_SCRAPE_URL;
}

function normalize(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanMarketName(name) {
  return String(name || '')
    .replace(/\[.*?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugify(name) {
  const s = normalize(name).replace(/\s+/g, '-').replace(/-+/g, '-');
  return (s || `m-${Date.now()}`).slice(0, 40);
}

function isJunkMarket(name, result) {
  const key = normalize(name);
  if (!key || key.length < 2) return true;
  if (/\b(add your|email us|contact us)\b/.test(key)) return true;
  const raw = String(result || '').trim().toLowerCase();
  if (raw && !/\d/.test(raw) && /(contact us|email us|wait)/.test(raw)) {
    return true;
  }
  return false;
}

function playDaysForMarket(name) {
  if (/\bsunday\b/.test(normalize(name))) return 'Sun';
  return ALL_PLAY_DAYS;
}

/** Parse "10:00 AM" / "22:30" → { h, m } */
function parseClockToken(token) {
  const t = String(token || '').trim();
  const m12 = t.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (m12) {
    let h = Number(m12[1]) % 12;
    if (/pm/i.test(m12[3])) h += 12;
    return { h, m: Number(m12[2]) };
  }
  const m24 = t.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) return { h: Number(m24[1]) % 24, m: Number(m24[2]) };
  return null;
}

function toSqlTime(clock) {
  if (!clock) return null;
  return `${String(clock.h).padStart(2, '0')}:${String(clock.m).padStart(2, '0')}:00`;
}

/**
 * Extract open/close from scrape timing text, e.g.
 * "11:59 AM  12:59 PM" or "Open : 10:00 AM Close : 11:30 AM"
 */
function parseOpenClose(timing) {
  const text = String(timing || '');
  const times = [];
  const re = /(\d{1,2}:\d{2}\s*(?:AM|PM)?)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const c = parseClockToken(m[1]);
    if (c) times.push(c);
  }
  if (times.length >= 2) {
    return {
      openTime: toSqlTime(times[0]),
      closeTime: toSqlTime(times[1]),
    };
  }
  return { openTime: null, closeTime: null };
}

function extractWithCheerio(html) {
  const $ = cheerio.load(html);
  const markets = [];

  $('.tkt-val')
    .children('div')
    .each((_, el) => {
      const $el = $(el);
      const market = cleanMarketName(
        $el.children('h4').first().text() || $el.find('h4').first().text()
      );
      const result = (
        $el.children('span').first().text() ||
        $el.find('span').first().text() ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const timing = (
        $el.children('p').first().text() ||
        $el.find('p').first().text() ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();

      if (market) {
        markets.push({ market, result, timing: timing || null });
      }
    });

  return markets;
}

function extractWithRegex(html) {
  const markets = [];
  const blockRe =
    /<h4[^>]*>([^<]+)<\/h4>\s*<span[^>]*>\s*([^<]*?)\s*<\/span>\s*(?:<p[^>]*>\s*([\s\S]*?)\s*<\/p>)?/gi;

  let m;
  while ((m = blockRe.exec(html)) !== null) {
    const market = cleanMarketName(m[1]);
    const result = m[2].replace(/\s+/g, ' ').trim();
    const timing = m[3]
      ? m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      : null;

    if (!market) continue;
    markets.push({ market, result, timing });
  }

  return markets;
}

function resultsLookSame(a, b) {
  const left = normalizeResult(a);
  const right = normalizeResult(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const pa = parseMatkaResult(a);
  const pb = parseMatkaResult(b);
  if (!pa.hasOpen || !pb.hasOpen) return false;
  if (pa.openPana !== pb.openPana || pa.openDigit !== pb.openDigit) return false;
  if (!pa.hasClose || !pb.hasClose) return true;
  return pa.closePana === pb.closePana && pa.closeDigit === pb.closeDigit;
}

function dedupeScrapedRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const market = cleanMarketName(row.market);
    if (isJunkMarket(market, row.result)) continue;
    const key = normalize(market);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      market,
      result: String(row.result || '').trim(),
      timing: row.timing || null,
    });
  }
  return out;
}

function sameFullResult(a, b) {
  const pa = parseMatkaResult(a);
  const pb = parseMatkaResult(b);
  return !!pa.closePana && !!pb.closePana && resultsLookSame(a, b);
}

/**
 * Website sometimes still shows an earlier day's result.
 * If scraped text matches those saved results, treat it as stale and keep blank.
 * Markets closed on weekends (Main Bazar) can carry a result for longer, so an
 * identical full result from the last played day is also stale.
 */
async function isStalePreviousDayResult(marketId, scrapedResult, gameDate) {
  if (!isDeclaredResult(scrapedResult)) return false;

  const recentFrom = shiftIstDate(gameDate, -2);
  const prev = await query(
    `SELECT result, DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate
     FROM market_daily
     WHERE market_id = :id
       AND result_declared = 1
       AND result_date >= :fromDate
       AND result_date < :gameDate
     ORDER BY result_date DESC`,
    { id: marketId, fromDate: shiftIstDate(gameDate, -7), gameDate }
  );
  return (prev || []).some((row, index) =>
    row.resultDate >= recentFrom
      ? resultsLookSame(row.result, scrapedResult)
      : index === 0 && sameFullResult(row.result, scrapedResult)
  );
}

async function loadTodayDaily(marketId, gameDate) {
  const rows = await query(
    `SELECT result, result_declared AS declared, result_source AS resultSource
     FROM market_daily
     WHERE market_id = :id AND result_date = :date
     LIMIT 1`,
    { id: marketId, date: gameDate }
  );
  return rows[0] || null;
}

async function loadAppMarkets() {
  return query(
    `SELECT id, name, source, result AS liveResult,
            open_time AS openTime, close_time AS closeTime
     FROM markets
     WHERE id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'
       AND source IN ('admin', 'seed')`
  );
}

/** Hide leftover auto-scraped markets so only admin/seed rows stay playable. */
async function deactivateUnlistedScrapeMarkets() {
  // Admin add used to leave website leftovers as scrape, which both apps hide.
  await query(
    `UPDATE markets
     SET source = 'seed'
     WHERE source = 'scrape'
       AND is_active = 1
       AND id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'`
  );
  await query(
    `UPDATE markets
     SET is_active = 0
     WHERE source = 'scrape'
       AND is_active = 1
       AND id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'`
  );
}

function indexMarketsByName(markets) {
  const map = new Map();
  for (const market of markets || []) {
    const key = normalize(market.name);
    if (!key) continue;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, market);
      continue;
    }
    // Prefer admin, then seed, then scrape when two rows share a name.
    const rank = { admin: 3, seed: 2, scrape: 1 };
    if ((rank[market.source] || 0) > (rank[existing.source] || 0)) {
      map.set(key, market);
    }
  }
  return map;
}

function findMarketByName(markets, scrapedName) {
  const key = normalize(scrapedName);
  if (!key) return null;
  if (markets instanceof Map) return markets.get(key) || null;
  return (markets || []).find((m) => normalize(m.name) === key) || null;
}

function isWebsiteMarket(name) {
  const key = normalize(name);
  if (!key) return false;
  if (catalog.has(key)) return true;
  return !!MARKET_ID_MAP[key];
}

async function restoreWebsiteMarketSource(market) {
  if (!market || market.source !== 'admin' || !isWebsiteMarket(market.name)) {
    return market;
  }
  await query(`UPDATE markets SET source = 'seed' WHERE id = :id AND source = 'admin'`, {
    id: market.id,
  });
  market.source = 'seed';
  return market;
}

/** Undo a personal/admin result so the website result can settle cleanly. */
async function unlockWebsiteResult(market, marketDate, currentResult) {
  const parsed = parseMatkaResult(currentResult || '');
  if (parsed.hasClose) {
    await reverseMarketResult({
      marketId: market.id,
      session: 'close',
      resultDate: marketDate,
    });
  }
  const afterClose = await loadTodayDaily(market.id, marketDate);
  const openParsed = parseMatkaResult(afterClose?.result || currentResult || '');
  if (openParsed.hasOpen) {
    await reverseMarketResult({
      marketId: market.id,
      session: 'open',
      resultDate: marketDate,
    });
  }
}

async function marketIdTaken(id) {
  const rows = await query(`SELECT id FROM markets WHERE id = :id LIMIT 1`, {
    id,
  });
  return !!rows[0];
}

async function allocateScrapeId(name) {
  const preferred = MARKET_ID_MAP[normalize(name)];
  const base = (preferred || slugify(name)).slice(0, 40);
  if (!(await marketIdTaken(base))) return base;

  for (let i = 2; i < 80; i += 1) {
    const suffix = `-${i}`;
    const id = `${base.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
    if (!(await marketIdTaken(id))) return id;
  }
  return `s-${Date.now()}`.slice(0, 40);
}

async function insertScrapedMarket(row, sortOrder) {
  const name = cleanMarketName(row.market).toUpperCase();
  const { openTime, closeTime } = parseOpenClose(row.timing);
  const id = await allocateScrapeId(name);
  const openSql = openTime || '10:00:00';
  const closeSql = closeTime || '23:00:00';

  await query(
    `INSERT INTO markets
      (id, name, open_time, close_time, is_active, source, sort_order, play_days)
     VALUES
      (:id, :name, :openTime, :closeTime, 1, 'scrape', :sort, :playDays)`,
    {
      id,
      name,
      openTime: openSql,
      closeTime: closeSql,
      sort: sortOrder,
      playDays: playDaysForMarket(name),
    }
  );

  return {
    id,
    name,
    source: 'scrape',
    openTime: openSql,
    closeTime: closeSql,
  };
}

async function ensureDailyHistoryForMarket(market) {
  const openSql = market.openTime || '10:00:00';
  const closeSql = market.closeTime || '23:00:00';
  const marketDate = marketGameDateForMarket(openSql, closeSql);
  return upsertMarketDaily({
    marketId: market.id,
    marketName: market.name,
    openTime: market.openTime || null,
    closeTime: market.closeTime || null,
    scrapeTiming: null,
    result: null,
    resultDate: marketDate,
    resultSource: 'scrape',
  });
}

/** Apply one scraped row. Returns 1 when a push was sent. */
async function applyScrapedRow(row, market, appSettings, { now }) {
  const id = market.id;
  const resultVal = (row.result || '').trim() || null;
  const allowAutoResult = canAutoResultForMarket(appSettings, market.name, id);
  const scrapedTimes = parseOpenClose(row.timing);
  const openSql =
    market.source === 'scrape'
      ? scrapedTimes.openTime || market.openTime || '10:00:00'
      : market.openTime || scrapedTimes.openTime || '10:00:00';
  const closeSql =
    market.source === 'scrape'
      ? scrapedTimes.closeTime || market.closeTime || '23:00:00'
      : market.closeTime || scrapedTimes.closeTime || '23:00:00';
  const marketDate = marketGameDateForMarket(openSql, closeSql);
  await restoreWebsiteMarketSource(market);
  let todayDaily = await loadTodayDaily(id, marketDate);
  let adminDeclared =
    Number(todayDaily?.declared) === 1 &&
    String(todayDaily?.resultSource || '') === 'admin';
  const websiteMarket = isWebsiteMarket(market.name);
  if (
    websiteMarket &&
    adminDeclared &&
    isDeclaredResult(resultVal) &&
    normalizeResult(todayDaily?.result) !== normalizeResult(resultVal)
  ) {
    console.log(
      `[scraper] Replacing personal result for website market ${market.name}: ${todayDaily?.result} → ${resultVal}`
    );
    await unlockWebsiteResult(market, marketDate, todayDaily?.result);
    todayDaily = await loadTodayDaily(id, marketDate);
    adminDeclared = false;
  }
  const stale = allowAutoResult
    ? await isStalePreviousDayResult(id, resultVal, marketDate)
    : false;
  const effectiveResult =
    allowAutoResult && !stale && !adminDeclared ? resultVal : null;

  let notified = 0;
  {
    if (stale && !adminDeclared) {
      await clearScrapeDailyResult({ marketId: id, resultDate: marketDate });
      console.log(
        `[scraper] Stale previous result ignored for ${market.name}: ${resultVal}`
      );
    }

    const dailyOut = await upsertMarketDaily({
      marketId: id,
      marketName: market.name,
      openTime: openSql,
      closeTime: closeSql,
      scrapeTiming: row.timing || null,
      result: effectiveResult,
      resultDate: marketDate,
      resultSource: 'scrape',
    });

    const catchUpInsert =
      !scrapeBootstrapped && dailyOut?.action === 'insert';
    if (
      dailyOut?.shouldNotify &&
      dailyOut.result &&
      !catchUpInsert &&
      (market.source === 'admin' || market.source === 'seed')
    ) {
      notified += 1;
      notifyResultToAllPlayersAsync({
        kind: detectResultKind({
          marketId: id,
          marketName: market.name,
        }),
        marketId: id,
        marketName: market.name,
        result: dailyOut.result,
        resultDate: dailyOut.resultDate || marketDate,
      });
    } else if (catchUpInsert && dailyOut?.shouldNotify) {
      console.log(
        `[scraper] Catch-up save ${market.name}=${dailyOut.result} — push skipped on first run`
      );
    }

    if (dailyOut?.declared && dailyOut.result) {
      try {
        await settleMarketBids({
          marketId: id,
          marketName: market.name,
          result: dailyOut.result,
          resultDate: dailyOut.resultDate || marketDate,
        });
      } catch (settleErr) {
        console.error(`[scraper] Settle failed for ${id}:`, settleErr.message);
      }
    }

    if (dailyOut?.adminLocked || adminDeclared) {
      await query(
        `UPDATE markets
         SET result = COALESCE(:result, result),
             scrape_timing = COALESCE(:timing, scrape_timing)
         WHERE id = :id`,
        {
          id,
          result: dailyOut?.result || todayDaily?.result || null,
          timing: row.timing || null,
        }
      );
    } else if (effectiveResult || row.timing || stale) {
      await query(
        `UPDATE markets
         SET result = IF(:stale = 1, NULL, COALESCE(:result, result)),
             scrape_timing = COALESCE(:timing, scrape_timing),
             result_updated_at = IF(:result IS NOT NULL, :now, IF(:stale = 1, NULL, result_updated_at))
         WHERE id = :id`,
        {
          id,
          result: dailyOut?.result || effectiveResult,
          timing: row.timing || null,
          now,
          stale: stale ? 1 : 0,
        }
      );
    }
  }
  return notified;
}

async function applyScrapedRows(rows) {
  const now = toMysqlDatetime(new Date());
  const todayIst = marketGameDateString();
  await ensureDeclareColumns();
  if (!catalogLoaded) await refreshCatalog();
  const appSettings = await getAppSettings();
  await deactivateUnlistedScrapeMarkets();
  ignoredStale.clear();
  const dbMarkets = await loadAppMarkets();
  const byName = indexMarketsByName(dbMarkets);
  let matched = 0;
  let skipped = 0;
  let dailyUpserts = 0;
  let notified = 0;
  const seenIds = new Set();

  for (const row of rows) {
    const market = findMarketByName(byName, row.market);
    if (!market) {
      skipped += 1;
      continue;
    }
    seenIds.add(market.id);
    try {
      notified += await applyScrapedRow(row, market, appSettings, { now });
      dailyUpserts += 1;
      matched += 1;
    } catch (dbErr) {
      console.error(`[scraper] Result update failed for ${market.id}:`, dbErr.message);
    }
  }

  // Admin / seed markets that are not on the scrape site still get today's history row.
  const latestMarkets = await loadAppMarkets();
  for (const market of latestMarkets) {
    if (seenIds.has(market.id)) continue;
    try {
      await ensureDailyHistoryForMarket(market);
      dailyUpserts += 1;
    } catch (err) {
      console.error(
        `[scraper] Daily history failed for ${market.id}:`,
        err.message
      );
    }
  }

  await cache.del('markets:v3');
  clearChartCache();
  console.log(
    `[scraper] Done — matched ${matched}/${rows.length}, skipped ${skipped}, daily ${dailyUpserts}, notify ${notified} (${todayIst}) @ ${now}`
  );
  return { matched, skipped, dailyUpserts, notified };
}

/** Today's (and, before 2 AM, yesterday's) daily rows for all markets in one query. */
async function loadRecentDaily() {
  const rows = await query(
    `SELECT market_id AS marketId, DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate,
            result, result_declared AS declared, result_source AS resultSource
     FROM market_daily
     WHERE result_date >= :fromDate
       AND market_id NOT LIKE 'starline-%'
       AND market_id NOT LIKE 'jackpot-%'`,
    { fromDate: shiftIstDate(marketGameDateString(), -1) }
  );
  return new Map((rows || []).map((r) => [`${r.marketId}|${r.resultDate}`, r]));
}

function marketTimes(market, timing) {
  const scraped = parseOpenClose(timing);
  return {
    openSql: market.openTime || scraped.openTime || '10:00:00',
    closeSql: market.closeTime || scraped.closeTime || '23:00:00',
  };
}

/**
 * True when applying this scraped row would change nothing. The website
 * repeats the same result all day, so most checks stop here.
 */
function isResultUnchanged(market, daily, resultVal, staleKey) {
  if (!daily) return false;
  const declared = Number(daily.declared) === 1;
  if (declared) {
    if (String(daily.resultSource || '') === 'admin') {
      if (
        isWebsiteMarket(market.name) &&
        isDeclaredResult(resultVal) &&
        normalizeResult(daily.result) !== normalizeResult(resultVal)
      ) {
        return false;
      }
      return !daily.result || market.liveResult === daily.result;
    }
    if (!isDeclaredResult(resultVal)) {
      return !market.liveResult || market.liveResult === daily.result;
    }
    return (
      normalizeResult(daily.result) === normalizeResult(resultVal) &&
      market.liveResult === daily.result
    );
  }
  if (!isDeclaredResult(resultVal)) return true;
  return ignoredStale.has(staleKey) && !market.liveResult;
}

/**
 * Frequent check: only looks for new results. Market setup, timings and
 * chart history are handled by the once-a-day sync.
 */
async function applyResultUpdates(rows) {
  await ensureDeclareColumns();
  if (!catalogLoaded) await refreshCatalog();
  const appSettings = await getAppSettings();
  if (!appSettings.autoResult) return { checked: 0, updated: 0 };

  const [dbMarkets, dailyByKey] = await Promise.all([loadAppMarkets(), loadRecentDaily()]);
  const byName = indexMarketsByName(dbMarkets);
  const seenIds = new Set();
  const pending = [];
  let checked = 0;

  for (const row of rows) {
    const key = normalize(row.market);
    const market = byName.get(key);
    if (!market) continue;
    seenIds.add(market.id);
    checked += 1;
    if (!canAutoResultForMarket(appSettings, market.name, market.id)) continue;

    const timing = catalog.get(key)?.timing || row.timing || null;
    const { openSql, closeSql } = marketTimes(market, timing);
    const date = marketGameDateForMarket(openSql, closeSql);
    const resultVal = (row.result || '').trim() || null;
    const staleKey = `${market.id}|${date}|${normalizeResult(resultVal)}`;
    const daily = dailyByKey.get(`${market.id}|${date}`);
    if (isResultUnchanged(market, daily, resultVal, staleKey)) continue;
    pending.push({ row: { ...row, timing }, market, date, resultVal, staleKey });
  }

  if (ignoredStale.size > 500) ignoredStale.clear();
  for (const item of pending) {
    try {
      await applyScrapedRow(item.row, item.market, appSettings, {
        now: toMysqlDatetime(new Date()),
      });
      if (!isDeclaredResult(item.resultVal)) continue;
      const saved = await loadTodayDaily(item.market.id, item.date);
      if (Number(saved?.declared) !== 1) ignoredStale.add(item.staleKey);
    } catch (err) {
      console.error(`[scraper] Result update failed for ${item.market.id}:`, err.message);
    }
  }

  // Markets added after the daily sync still get today's row.
  for (const market of dbMarkets) {
    if (seenIds.has(market.id)) continue;
    const date = marketGameDateForMarket(
      market.openTime || '10:00:00',
      market.closeTime || '23:00:00'
    );
    if (dailyByKey.has(`${market.id}|${date}`)) continue;
    try {
      await ensureDailyHistoryForMarket(market);
    } catch (err) {
      console.error(`[scraper] Daily history failed for ${market.id}:`, err.message);
    }
  }

  if (pending.length) {
    await cache.del('markets:v3');
    clearChartCache();
    console.log(`[scraper] Results updated for ${pending.length}/${checked} markets`);
  }
  return { checked, updated: pending.length };
}

async function fetchHomepage() {
  const url = scrapeTargetUrl();
  let html;
  try {
    const { data, status } = await axios.get(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      },
      timeout: 20000,
      maxRedirects: 5,
      responseType: 'text',
      transformResponse: [(d) => d],
    });

    if (typeof data !== 'string' || data.length < 500) {
      throw new Error(
        `Unexpected response (status ${status}, len ${data?.length})`
      );
    }

    if (/just a moment|cf-browser-verification|attention required/i.test(data)) {
      throw new Error(
        'Blocked by Cloudflare — try puppeteer fallback or different URL'
      );
    }

    html = data;
  } catch (err) {
    console.error('[scraper] Fetch failed:', err.message);
    return null;
  }
  return html;
}

function parseFull(html) {
  let rows = extractWithCheerio(html);
  if (!rows.length) rows = extractWithRegex(html);
  return dedupeScrapedRows(rows);
}

/** Regex parse of the result blocks only; far cheaper than a full DOM parse. */
function parseFast(html) {
  const start = html.search(/class=["']tkt-val/);
  if (start < 0) return [];
  return dedupeScrapedRows(extractWithRegex(html.slice(start)));
}

function sameParse(a, b) {
  return (
    a.length > 0 &&
    a.length === b.length &&
    a.every((row, i) => row.market === b[i].market && row.result === b[i].result)
  );
}

function parseResults(html) {
  if (fastParseTrusted) {
    const fast = parseFast(html);
    if (fast.length) return fast;
  }
  const full = parseFull(html);
  fastParseTrusted = sameParse(full, parseFast(html));
  return full;
}

async function refreshCatalog() {
  try {
    catalog = await loadCatalog();
    catalogLoaded = true;
  } catch (err) {
    console.error('[scraper] Catalog load failed:', err.message);
  }
}

async function withScrapeLock(fn) {
  if (scrapeRunning) {
    console.warn('[scraper] Previous run still in progress — skip');
    return null;
  }
  scrapeRunning = true;
  try {
    try {
      await resetLiveMarketsIfDue();
    } catch (err) {
      console.error('[scraper] Reset check failed:', err.message);
    }
    return await fn();
  } finally {
    scrapeRunning = false;
  }
}

/** Light result check, run on a short interval. */
async function scrapeAndStore() {
  return withScrapeLock(async () => {
    const appSettings = await getAppSettings();
    if (!appSettings.autoResult) return null;
    if (!catalogLoaded) await refreshCatalog();
    const html = await fetchHomepage();
    if (!html) return null;
    const rows = parseResults(html);
    if (!rows.length) {
      console.warn('[scraper] No market rows found in HTML');
      return null;
    }
    const out = await applyResultUpdates(rows);
    scrapeBootstrapped = true;
    return out;
  });
}

/** Create the new day's rows from saved data, without fetching the website. */
async function prepareDailyRows() {
  await ensureDeclareColumns();
  await refreshCatalog();
  const [markets, dailyByKey] = await Promise.all([loadAppMarkets(), loadRecentDaily()]);
  for (const market of markets) {
    const timing = catalog.get(normalize(market.name))?.timing || null;
    const { openSql, closeSql } = marketTimes(market, timing);
    const date = marketGameDateForMarket(openSql, closeSql);
    if (dailyByKey.has(`${market.id}|${date}`)) continue;
    try {
      await upsertMarketDaily({
        marketId: market.id,
        marketName: market.name,
        openTime: openSql,
        closeTime: closeSql,
        scrapeTiming: timing,
        result: null,
        resultDate: date,
        resultSource: 'scrape',
      });
    } catch (err) {
      console.error(`[scraper] Daily history failed for ${market.id}:`, err.message);
    }
  }
}

/** Full pass for the daily sync. Returns the homepage so it is fetched once. */
async function scrapeMarketsFull() {
  for (let i = 0; scrapeRunning && i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return withScrapeLock(async () => {
    const html = await fetchHomepage();
    if (!html) return null;
    const rows = parseFull(html);
    if (!rows.length) {
      console.warn('[scraper] No market rows found in HTML');
      return null;
    }
    fastParseTrusted = sameParse(rows, parseFast(html));
    console.log(`[scraper] Parsed ${rows.length} markets from ${scrapeTargetUrl()}`);
    await applyScrapedRows(rows);
    scrapeBootstrapped = true;
    return { html, rows };
  });
}

const RESULT_CHECK_MS =
  Math.max(10, Number(process.env.SCRAPE_INTERVAL_SEC) || 20) * 1000;
const MAX_BACKOFF_MS = 2 * 60 * 1000;

/** Delay before the next check; backs off while the source site is failing. */
function nextCheckDelay(failures) {
  if (!failures) return RESULT_CHECK_MS;
  return Math.min(RESULT_CHECK_MS * 2 ** failures, Math.max(MAX_BACKOFF_MS, RESULT_CHECK_MS));
}

function startScrapeJob() {
  let failures = 0;
  const tick = async () => {
    const started = Date.now();
    try {
      if (!scrapeRunning) {
        const out = await scrapeAndStore();
        const enabled = out || (await getAppSettings()).autoResult;
        failures = enabled && !out ? failures + 1 : 0;
      }
    } catch (err) {
      failures += 1;
      console.error('[scraper] Scheduled run failed:', err.message);
    }
    const wait = Math.max(5000, nextCheckDelay(failures) - (Date.now() - started));
    setTimeout(tick, wait);
  };
  void tick();

  console.log(
    `[scraper] Result check every ${RESULT_CHECK_MS / 1000}s from ${scrapeTargetUrl()}`
  );
}

module.exports = {
  startScrapeJob,
  nextCheckDelay,
  scrapeAndStore,
  scrapeMarketsFull,
  prepareDailyRows,
  refreshCatalog,
  applyScrapedRows,
  applyResultUpdates,
  findMarketByName,
  normalize,
  extractWithCheerio,
  extractWithRegex,
  dedupeScrapedRows,
  parseOpenClose,
  DEFAULT_SCRAPE_URL,
};
