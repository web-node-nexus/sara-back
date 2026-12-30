/**
 * Backfill jodi/panel chart history from dpbossss.com panel charts.
 * Daily homepage scrape only stores recent results; charts need old records.
 * Writes market_daily only. Does not notify or settle bids.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const { query } = require('../config/db');
const { config } = require('../config/env');
const { ensureDeclareColumns } = require('../services/marketDaily');
const { normalizeMarketName } = require('../utils/listedMarkets');
const { clearChartCache } = require('../services/marketCharts');

const DEFAULT_SCRAPE_URL = 'https://dpbossss.com/';
const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
};

let chartRunning = false;

function scrapeOrigin() {
  const raw = String(config.scrapeUrl || DEFAULT_SCRAPE_URL).trim() || DEFAULT_SCRAPE_URL;
  try {
    return new URL(raw).origin;
  } catch {
    return 'https://dpbossss.com';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function slugifyMarketName(name) {
  return normalizeMarketName(name).replace(/\s+/g, '-');
}

function parseChartDate(raw) {
  const match = String(raw || '').match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
  if (!match) return null;
  const day = String(match[1]).padStart(2, '0');
  const month = String(match[2]).padStart(2, '0');
  return `${match[3]}-${month}-${day}`;
}

function addDays(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function digitsOnly(value) {
  return String(value || '').replace(/\D+/g, '');
}

function panelResult(openPana, jodi, closePana) {
  if (openPana.length !== 3 || jodi.length !== 2 || closePana.length !== 3) {
    return null;
  }
  return `${openPana}-${jodi}-${closePana}`;
}

function parsePanelChartHtml(html) {
  const $ = cheerio.load(html);
  const table = $('table.p-tbl').first();
  if (!table.length) return [];

  const dayCount = table.hasClass('days-6') ? 6 : 7;
  const out = [];

  table.find('tbody tr').each((_, tr) => {
    const cells = $(tr).children('td');
    if (cells.length < 1 + dayCount * 3) return;
    const start = parseChartDate($(cells[0]).text());
    if (!start) return;

    for (let day = 0; day < dayCount; day += 1) {
      const base = 1 + day * 3;
      const openPana = digitsOnly($(cells[base]).text());
      const jodi = digitsOnly($(cells[base + 1]).text());
      const closePana = digitsOnly($(cells[base + 2]).text());
      const result = panelResult(openPana, jodi, closePana);
      if (!result) continue;
      out.push({ date: addDays(start, day), result });
    }
  });

  return out;
}

/** Same output as parsePanelChartHtml, but yields between slices so requests keep flowing. */
async function parsePanelChartInSlices(html) {
  const open = String(html).match(/<table[^>]*class=["'][^"']*p-tbl[^"']*["'][^>]*>/i);
  if (!open) return parsePanelChartHtml(html);
  const rest = html.slice(open.index);
  const close = rest.search(/<\/table>/i);
  const body = (close < 0 ? rest : rest.slice(0, close)).match(/<tbody[^>]*>([\s\S]*?)(?:<\/tbody>|$)/i);
  if (!body) return parsePanelChartHtml(html);

  const trs = body[1].split(/(?=<tr[\s>])/i);
  const out = [];
  for (let i = 0; i < trs.length; i += 60) {
    const slice = `${open[0]}<tbody>${trs.slice(i, i + 60).join('')}</tbody></table>`;
    out.push(...parsePanelChartHtml(slice));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return out;
}

function extractChartSlugMap(html) {
  const $ = cheerio.load(html);
  const map = new Map();
  $('h4').each((_, el) => {
    const name = normalizeMarketName($(el).text());
    if (!name) return;
    const href =
      $(el).parent().find('a[href*="panel-chart-record/"]').attr('href') ||
      $(el).nextAll('a[href*="panel-chart-record/"]').first().attr('href') ||
      '';
    const slug = String(href).split('panel-chart-record/')[1] || '';
    if (slug) map.set(name, slug.replace(/^\.\//, ''));
  });
  return map;
}

async function fetchHtml(url) {
  const { data, status } = await axios.get(url, {
    headers: FETCH_HEADERS,
    timeout: 25000,
    maxRedirects: 5,
    responseType: 'text',
    transformResponse: [(d) => d],
    validateStatus: (code) => code >= 200 && code < 400,
  });
  if (typeof data !== 'string' || data.length < 400) {
    throw new Error(`Unexpected chart response (status ${status}, len ${data?.length})`);
  }
  return data;
}

async function loadListedMarkets() {
  return query(
    `SELECT id, name, open_time AS openTime, close_time AS closeTime
     FROM markets
     WHERE id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'
       AND source IN ('admin', 'seed')
       AND is_active = 1`
  );
}

/** Keep only dates that are not already stored, so daily runs write a handful of rows. */
async function missingChartRows(market, rows) {
  const stored = await query(
    `SELECT DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate
     FROM market_daily
     WHERE market_id = :id AND result_declared = 1
       AND result IS NOT NULL AND result <> ''`,
    { id: market.id }
  );
  const have = new Set((stored || []).map((r) => r.resultDate));
  return rows.filter((row) => !have.has(row.date));
}

async function saveChartRows(market, parsedRows) {
  if (!parsedRows.length) return 0;
  const rows = await missingChartRows(market, parsedRows);
  if (!rows.length) return 0;
  const chunkSize = 150;
  let saved = 0;

  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const values = [];
    const params = {};
    chunk.forEach((row, idx) => {
      values.push(
        `(:marketId${idx}, :marketName${idx}, :resultDate${idx}, :openTime${idx}, :closeTime${idx},
          :result${idx}, 1, 'scrape', NOW(), NOW(), NOW())`
      );
      params[`marketId${idx}`] = market.id;
      params[`marketName${idx}`] = market.name;
      params[`resultDate${idx}`] = row.date;
      params[`openTime${idx}`] = market.openTime || null;
      params[`closeTime${idx}`] = market.closeTime || null;
      params[`result${idx}`] = row.result;
    });

    await query(
      `INSERT INTO market_daily
        (market_id, market_name, result_date, open_time, close_time,
         result, result_declared, result_source, first_seen_at, last_seen_at, result_updated_at)
       VALUES ${values.join(', ')}
       ON DUPLICATE KEY UPDATE
         market_name = VALUES(market_name),
         result = IF(result_declared = 1 AND result IS NOT NULL AND result <> '', result, VALUES(result)),
         result_declared = IF(result_declared = 1, 1, VALUES(result_declared)),
         result_source = IF(result_declared = 1 AND result_source = 'admin', result_source, 'scrape'),
         last_seen_at = NOW()`,
      params
    );
    saved += chunk.length;
  }

  return saved;
}

/**
 * @param {{ slugMap?: Map<string,string>, marketId?: string }} [opts]
 * @returns {Promise<{ filled: number, failed: number, total: number }|null>}
 */
async function scrapePanelCharts({ slugMap: knownSlugs, marketId } = {}) {
  if (chartRunning) {
    console.warn('[chart-scraper] Previous run still in progress — skip');
    return null;
  }
  chartRunning = true;
  try {
    await ensureDeclareColumns();
    const origin = scrapeOrigin();
    let markets = await loadListedMarkets();
    if (marketId) markets = markets.filter((m) => m.id === marketId);
    if (!markets.length) {
      console.warn('[chart-scraper] No listed markets to backfill');
      return { filled: 0, failed: 0, total: 0 };
    }

    let slugMap = knownSlugs || new Map();
    if (!knownSlugs) {
      try {
        const homeHtml = await fetchHtml(`${origin}/`);
        slugMap = extractChartSlugMap(homeHtml);
      } catch (err) {
        console.error('[chart-scraper] Homepage chart map failed:', err.message);
      }
    }

    let filled = 0;
    let failed = 0;
    for (const market of markets) {
      const key = normalizeMarketName(market.name);
      const slugFile = slugMap.get(key) || `${slugifyMarketName(market.name)}.php`;
      const url = `${origin}/panel-chart-record/${slugFile.replace(/^\/+/, '')}`;
      try {
        const html = await fetchHtml(url);
        const rows = await parsePanelChartInSlices(html);
        if (!rows.length) {
          console.warn(`[chart-scraper] No chart rows for ${market.name} @ ${url}`);
        } else {
          const saved = await saveChartRows(market, rows);
          if (saved) clearChartCache();
          filled += 1;
          console.log(
            `[chart-scraper] ${market.name}: parsed ${rows.length}, new ${saved}`
          );
        }
      } catch (err) {
        const status = err.response?.status;
        // A 404 just means a personal market has no chart on the website.
        if (status !== 404) failed += 1;
        console.error(`[chart-scraper] ${market.name} failed:`, err.message);
      }
      await sleep(1000);
    }

    console.log(`[chart-scraper] Done — markets ${filled}/${markets.length}`);
    return { filled, failed, total: markets.length };
  } finally {
    chartRunning = false;
  }
}

module.exports = {
  scrapePanelCharts,
  parsePanelChartHtml,
  parsePanelChartInSlices,
  extractChartSlugMap,
  slugifyMarketName,
};
