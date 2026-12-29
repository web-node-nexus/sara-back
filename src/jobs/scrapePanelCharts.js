/**
 * Backfill jodi/panel chart history from dpbossss.com panel charts.
 * Daily homepage scrape only stores recent results; charts need old records.
 * Writes market_daily only. Does not notify or settle bids.
 */

const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const { query } = require('../config/db');
const { config } = require('../config/env');
const { ensureDeclareColumns } = require('../services/marketDaily');
const { normalizeMarketName } = require('../utils/listedMarkets');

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

async function saveChartRows(market, rows) {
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

async function scrapePanelCharts() {
  if (chartRunning) {
    console.warn('[chart-scraper] Previous run still in progress — skip');
    return;
  }
  chartRunning = true;
  try {
    await ensureDeclareColumns();
    const origin = scrapeOrigin();
    const markets = await loadListedMarkets();
    if (!markets.length) {
      console.warn('[chart-scraper] No listed markets to backfill');
      return;
    }

    let slugMap = new Map();
    try {
      const homeHtml = await fetchHtml(`${origin}/`);
      slugMap = extractChartSlugMap(homeHtml);
    } catch (err) {
      console.error('[chart-scraper] Homepage chart map failed:', err.message);
    }

    let filled = 0;
    for (const market of markets) {
      const key = normalizeMarketName(market.name);
      const slugFile = slugMap.get(key) || `${slugifyMarketName(market.name)}.php`;
      const url = `${origin}/panel-chart-record/${slugFile.replace(/^\/+/, '')}`;
      try {
        const html = await fetchHtml(url);
        const rows = parsePanelChartHtml(html);
        if (!rows.length) {
          console.warn(`[chart-scraper] No chart rows for ${market.name} @ ${url}`);
        } else {
          const saved = await saveChartRows(market, rows);
          filled += 1;
          console.log(
            `[chart-scraper] ${market.name}: parsed ${rows.length}, saved ${saved}`
          );
        }
      } catch (err) {
        console.error(`[chart-scraper] ${market.name} failed:`, err.message);
      }
      await sleep(350);
    }

    console.log(`[chart-scraper] Done — markets ${filled}/${markets.length}`);
  } finally {
    chartRunning = false;
  }
}

function startPanelChartJob() {
  setTimeout(() => {
    scrapePanelCharts().catch((err) =>
      console.error('[chart-scraper] Initial run failed:', err.message)
    );
  }, 12000);

  cron.schedule('20 4 * * *', () => {
    scrapePanelCharts().catch((err) =>
      console.error('[chart-scraper] Scheduled run failed:', err.message)
    );
  });

  console.log('[chart-scraper] Scheduled: daily panel chart history backfill');
}

module.exports = {
  startPanelChartJob,
  scrapePanelCharts,
  parsePanelChartHtml,
  extractChartSlugMap,
  slugifyMarketName,
};
