/**
 * Market scraper job
 *
 * - Matches website rows to markets already in the app by name
 * - Writes only the result (and daily history) for a name match
 * - Never inserts a new market from the website
 * - Never overwrites admin play ON/OFF or open/close times
 *
 * Target URL: env SCRAPE_URL
 */

const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const { query } = require('../config/db');
const cache = require('../config/redis');
const { config } = require('../config/env');
const { upsertMarketDaily, isDeclaredResult } = require('../services/marketDaily');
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
  'ratan khatri': 'ratan-day',
  ratan: 'ratan-day',
  'worli mumbai night': 'worli-mumbai-night',
  'time night': 'time-night',
  'night time bazar': 'time-night',
  'time bazar night': 'time-night',
  'kalyan evening': 'kalyan-evening',
  'rajdhani morning': 'rajdhani-day',
  'rajdhani morning main': 'rajdhani-day',
};

function normalize(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugify(name) {
  const s = normalize(name).replace(/\s+/g, '-').replace(/-+/g, '-');
  return (s || `m-${Date.now()}`).slice(0, 40);
}

function resolveMarketId(scrapedName) {
  const key = normalize(scrapedName);
  return MARKET_ID_MAP[key] || slugify(scrapedName);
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
 * "Open : 10:00 AM Close : 11:30 AM"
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
      const market =
        $el.children('h4').first().text().trim() ||
        $el.find('h4').first().text().trim();
      const result =
        $el.children('span').first().text().trim() ||
        $el.find('span').first().text().trim();
      const timing = (
        $el.children('p').first().text() ||
        $el.find('p').first().text() ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();

      if (market && result) {
        markets.push({ market, result, timing: timing || null });
      }
    });

  return markets;
}

function extractWithRegex(html) {
  const markets = [];
  const blockRe =
    /<h4[^>]*>([^<]+)<\/h4>\s*<span[^>]*>\s*([^<]+?)\s*<\/span>\s*(?:<p[^>]*>\s*([\s\S]*?)\s*<\/p>)?/gi;

  let m;
  while ((m = blockRe.exec(html)) !== null) {
    const market = m[1].replace(/\s+/g, ' ').trim();
    const result = m[2].replace(/\s+/g, ' ').trim();
    const timing = m[3]
      ? m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      : null;

    if (!market || !result) continue;
    if (/^\d/.test(result) || /loading/i.test(result) || /\*/.test(result)) {
      markets.push({ market, result, timing });
    }
  }

  return markets;
}

function normalizeResult(result) {
  return String(result || '')
    .replace(/\s+/g, '')
    .replace(/–/g, '-')
    .toLowerCase();
}

/** Yesterday's full result still on the scrape site after midnight reset. */
async function isStalePreviousDayResult(marketId, scrapedResult, gameDate) {
  if (!isDeclaredResult(scrapedResult)) return false;
  const parsed = parseMatkaResult(scrapedResult);
  if (!parsed.hasClose) return false;

  const today = await query(
    `SELECT result, result_declared AS declared
     FROM market_daily
     WHERE market_id = :id AND result_date = :date
     LIMIT 1`,
    { id: marketId, date: gameDate }
  );
  if (Number(today[0]?.declared) === 1) return false;

  const prevDate = shiftIstDate(gameDate, -1);
  const prev = await query(
    `SELECT result FROM market_daily
     WHERE market_id = :id AND result_date = :date AND result_declared = 1
     LIMIT 1`,
    { id: marketId, date: prevDate }
  );
  if (!prev[0]?.result) return false;
  return normalizeResult(prev[0].result) === normalizeResult(scrapedResult);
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

function findMarketByName(markets, scrapedName) {
  const key = normalize(scrapedName);
  if (!key) return null;
  return (markets || []).find((m) => normalize(m.name) === key) || null;
}

async function applyScrapedRows(rows) {
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const todayIst = marketGameDateString();
  const appSettings = await getAppSettings();
  const dbMarkets = await loadAppMarkets();
  let matched = 0;
  let skipped = 0;
  let dailyUpserts = 0;

  for (const row of rows) {
    const market = findMarketByName(dbMarkets, row.market);
    if (!market) {
      skipped += 1;
      continue;
    }

    const id = market.id;
    const resultVal = (row.result || '').trim() || null;
    const allowAutoResult = canAutoResultForMarket(appSettings, market.name, id);
    const openSql = market.openTime || '10:00:00';
    const closeSql = market.closeTime || '23:00:00';
    const marketDate = marketGameDateForMarket(openSql, closeSql);
    const stale = allowAutoResult
      ? await isStalePreviousDayResult(id, resultVal, marketDate)
      : false;
    const effectiveResult = allowAutoResult && !stale ? resultVal : null;

    try {
      const dailyOut = await upsertMarketDaily({
        marketId: id,
        marketName: market.name,
        openTime: market.openTime || null,
        closeTime: market.closeTime || null,
        scrapeTiming: row.timing || null,
        result: effectiveResult,
        resultDate: marketDate,
      });
      dailyUpserts += 1;

      if (dailyOut?.shouldNotify && dailyOut.result) {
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

      if (effectiveResult || row.timing || stale) {
        await query(
          `UPDATE markets
           SET result = IF(:stale = 1, NULL, COALESCE(:result, result)),
               scrape_timing = COALESCE(:timing, scrape_timing),
               result_updated_at = IF(:result IS NOT NULL, :now, IF(:stale = 1, NULL, result_updated_at))
           WHERE id = :id`,
          {
            id,
            result: effectiveResult,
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

  await cache.del('markets:v3');
  console.log(
    `[scraper] Done — matched ${matched}/${rows.length}, skipped ${skipped} unmatched, daily ${dailyUpserts} (${todayIst}) @ ${now}`
  );
  return { matched, skipped, dailyUpserts };
}

async function scrapeAndStore() {
  try {
    await resetLiveMarketsIfDue();
  } catch (err) {
    console.error('[scraper] Reset check failed:', err.message);
  }

  const url = config.scrapeUrl;
  if (!url) {
    console.warn('[scraper] SCRAPE_URL not set — skipping run');
    return;
  }

  let html;
  try {
    const { data, status } = await axios.get(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      },
      timeout: 20000,
      maxRedirects: 5,
      responseType: 'text',
      transformResponse: [(d) => d],
    });

    if (typeof data !== 'string' || data.length < 500) {
      throw new Error(`Unexpected response (status ${status}, len ${data?.length})`);
    }

    if (/just a moment|cf-browser-verification|attention required/i.test(data)) {
      throw new Error('Blocked by Cloudflare — try puppeteer fallback or different URL');
    }

    html = data;
  } catch (err) {
    console.error('[scraper] Fetch failed:', err.message);
    return;
  }

  let rows = extractWithCheerio(html);
  if (!rows.length) rows = extractWithRegex(html);

  const seen = new Set();
  rows = rows.filter((r) => {
    const k = normalize(r.market);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  if (!rows.length) {
    console.warn('[scraper] No market rows found in HTML');
    return;
  }

  await applyScrapedRows(rows);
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

  console.log('[scraper] Scheduled: every 2 minutes (markets from scrape)');
}

module.exports = {
  startScrapeJob,
  scrapeAndStore,
  applyScrapedRows,
  findMarketByName,
  normalize,
};
