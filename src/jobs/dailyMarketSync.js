/**
 * Once-a-day full market scrape at 03:00 AM IST.
 * Saves the website market list, prepares the day's rows and fills in chart
 * history. The completed day is stored, so restarts do not repeat it.
 */
const cron = require('node-cron');
const { istDateString, istMinutes, shiftIstDate } = require('../utils/istDate');
const store = require('../services/scrapeSyncStore');
const { scrapeMarketsFull, refreshCatalog } = require('./scrapeMarkets');
const { scrapePanelCharts, extractChartSlugMap } = require('./scrapePanelCharts');

const SYNC_HOUR_IST = 3;
const MAX_ATTEMPTS_PER_DAY = 3;

let running = false;
let attemptDay = null;
let attempts = 0;

/** The sync day starts at 03:00 IST. */
function currentSyncDay(now = new Date()) {
  const cal = istDateString(now);
  return istMinutes(now) < SYNC_HOUR_IST * 60 ? shiftIstDate(cal, -1) : cal;
}

async function runDailyMarketSyncIfDue() {
  if (running) return;
  running = true;
  try {
    const day = currentSyncDay();
    const last = await store.lastSyncDate();
    if (last && last >= day) return;

    if (attemptDay !== day) {
      attemptDay = day;
      attempts = 0;
    }
    if (attempts >= MAX_ATTEMPTS_PER_DAY) return;
    attempts += 1;

    console.log(`[market-sync] Starting daily sync for ${day} (attempt ${attempts})`);
    const scraped = await scrapeMarketsFull();
    if (!scraped) {
      console.error('[market-sync] Website unavailable; will retry later');
      return;
    }

    const slugMap = extractChartSlugMap(scraped.html);
    const saved = await store.saveCatalog(scraped.rows, slugMap);
    await refreshCatalog();

    const charts = await scrapePanelCharts({ slugMap });
    if (!charts || (charts.total > 0 && charts.filled === 0 && charts.failed > 0)) {
      console.error('[market-sync] Chart sync failed; will retry later');
      return;
    }

    await store.markSynced(day);
    console.log(`[market-sync] Done for ${day} — ${saved} website markets saved`);
  } finally {
    running = false;
  }
}

/** Fill chart history once for a market the admin just added. */
function syncNewMarketChart(marketId) {
  setImmediate(async () => {
    try {
      const catalog = await store.loadCatalog();
      const slugMap = new Map();
      for (const [key, entry] of catalog) {
        if (entry.chartSlug) slugMap.set(key, entry.chartSlug);
      }
      await scrapePanelCharts({ slugMap, marketId });
    } catch (err) {
      console.error(`[market-sync] Chart for ${marketId} failed:`, err.message);
    }
  });
}

function startDailyMarketSyncJob() {
  const run = () =>
    runDailyMarketSyncIfDue().catch((err) =>
      console.error('[market-sync] Failed:', err.message)
    );

  // Only does work when today's sync has not completed yet.
  setTimeout(run, 30000);
  cron.schedule(`0 ${SYNC_HOUR_IST} * * *`, run, { timezone: 'Asia/Kolkata' });
  // Retry a missed or failed sync; a no-op once the day is done.
  cron.schedule('30 * * * *', run, { timezone: 'Asia/Kolkata' });

  console.log('[market-sync] Full market and chart sync daily at 03:00 AM IST');
}

module.exports = { startDailyMarketSyncJob, runDailyMarketSyncIfDue, syncNewMarketChart };
