/**
 * Market scraper job — https://dpbossss.com/
 *
 * - Inserts new markets from the website with source='scrape'
 * - Leaves admin-created markets as source='admin'
 * - Matches by name so the same market is never duplicated
 * - First scrape of a game day inserts market_daily; later scrapes reuse that row
 * - When a real result appears, updates the same daily row and live market result
 * - Sends a result push only when a result is newly declared or changes
 *
 * Target URL: env SCRAPE_URL (defaults to https://dpbossss.com/)
 */

const cron = require('node-cron');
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
} = require('../utils/istDate');
const { parseMatkaResult } = require('../utils/matkaResult');
const { resetLiveMarketsIfDue } = require('./resetMarkets');
const { settleMarketBids } = require('../services/settleMarketBids');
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

/**
 * Website sometimes still shows the last 1-2 days' result.
 * If scraped text matches those saved results, treat it as stale and keep blank.
 */
async function isStalePreviousDayResult(marketId, scrapedResult, gameDate) {
  if (!isDeclaredResult(scrapedResult)) return false;

  const prevDates = [shiftIstDate(gameDate, -1), shiftIstDate(gameDate, -2)];
  const prev = await query(
    `SELECT result FROM market_daily
     WHERE market_id = :id
       AND result_declared = 1
       AND result_date IN (:d1, :d2)`,
    { id: marketId, d1: prevDates[0], d2: prevDates[1] }
  );
  return (prev || []).some((row) => resultsLookSame(row.result, scrapedResult));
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
    `SELECT id, name, source,
            open_time AS openTime, close_time AS closeTime
     FROM markets
     WHERE id NOT LIKE 'starline-%'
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

async function applyScrapedRows(rows) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const todayIst = marketGameDateString();
  await ensureDeclareColumns();
  const appSettings = await getAppSettings();
  let dbMarkets = await loadAppMarkets();
  let byName = indexMarketsByName(dbMarkets);
  let matched = 0;
  let inserted = 0;
  let dailyUpserts = 0;
  let notified = 0;
  const seenIds = new Set();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    let market = findMarketByName(byName, row.market);

    if (!market) {
      try {
        market = await insertScrapedMarket(row, 100 + i);
        dbMarkets.push(market);
        byName.set(normalize(market.name), market);
        inserted += 1;
        console.log(`[scraper] New market saved: ${market.name} (${market.id})`);
      } catch (insertErr) {
        console.error(
          `[scraper] Insert failed for ${row.market}:`,
          insertErr.message
        );
        dbMarkets = await loadAppMarkets();
        byName = indexMarketsByName(dbMarkets);
        market = findMarketByName(byName, row.market);
        if (!market) continue;
      }
    }

    const id = market.id;
    seenIds.add(id);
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
    const todayDaily = await loadTodayDaily(id, marketDate);
    const adminDeclared =
      Number(todayDaily?.declared) === 1 &&
      String(todayDaily?.resultSource || '') === 'admin';
    const stale = allowAutoResult
      ? await isStalePreviousDayResult(id, resultVal, marketDate)
      : false;
    const effectiveResult =
      allowAutoResult && !stale && !adminDeclared ? resultVal : null;

    try {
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
      dailyUpserts += 1;

      const catchUpInsert =
        !scrapeBootstrapped && dailyOut?.action === 'insert';
      if (dailyOut?.shouldNotify && dailyOut.result && !catchUpInsert) {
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
      matched += 1;
    } catch (dbErr) {
      console.error(`[scraper] Result update failed for ${id}:`, dbErr.message);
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
  console.log(
    `[scraper] Done — matched ${matched}/${rows.length}, inserted ${inserted}, daily ${dailyUpserts}, notify ${notified} (${todayIst}) @ ${now}`
  );
  return { matched, inserted, dailyUpserts, notified };
}

async function scrapeAndStore() {
  if (scrapeRunning) {
    console.warn('[scraper] Previous run still in progress — skip');
    return;
  }
  scrapeRunning = true;
  try {
    try {
      await resetLiveMarketsIfDue();
    } catch (err) {
      console.error('[scraper] Reset check failed:', err.message);
    }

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
      return;
    }

    let rows = extractWithCheerio(html);
    if (!rows.length) rows = extractWithRegex(html);
    rows = dedupeScrapedRows(rows);

    if (!rows.length) {
      console.warn('[scraper] No market rows found in HTML');
      return;
    }

    console.log(`[scraper] Parsed ${rows.length} markets from ${url}`);
    await applyScrapedRows(rows);
    scrapeBootstrapped = true;
  } finally {
    scrapeRunning = false;
  }
}

function startScrapeJob() {
  scrapeAndStore().catch((err) =>
    console.error('[scraper] Initial run failed:', err.message)
  );

  cron.schedule('*/2 * * * *', () => {
    scrapeAndStore().catch((err) =>
      console.error('[scraper] Scheduled run failed:', err.message)
    );
  });

  console.log(
    `[scraper] Scheduled: every 2 minutes from ${scrapeTargetUrl()}`
  );
}

module.exports = {
  startScrapeJob,
  scrapeAndStore,
  applyScrapedRows,
  findMarketByName,
  normalize,
  extractWithCheerio,
  extractWithRegex,
  dedupeScrapedRows,
  parseOpenClose,
  DEFAULT_SCRAPE_URL,
};
