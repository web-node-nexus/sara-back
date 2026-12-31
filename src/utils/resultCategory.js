/**
 * All Result categories:
 * 1. dpboss  — listed markets whose names match the dpboss scrape catalog
 * 2. personal — admin markets that are not on the dpboss website
 * 3. other   — starline, jackpot, and leftover seed markets
 */

const { query } = require('../config/db');
const { loadCatalog } = require('../services/scrapeSyncStore');
const { normalizeMarketName, isSlotMarketId } = require('./listedMarkets');

async function loadDpbossNameSet() {
  const catalog = await loadCatalog().catch(() => new Map());
  const scrapeRows = await query(
    `SELECT name FROM markets
     WHERE source = 'scrape'
       AND id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'`
  ).catch(() => []);
  return new Set([
    ...catalog.keys(),
    ...(scrapeRows || []).map((row) => normalizeMarketName(row.name)),
  ]);
}

function classifyResultCategory(row, dpbossNames) {
  const id = String(row.marketId || row.id || '');
  const source = String(row.source || '').toLowerCase();
  if (isSlotMarketId(id) || source === 'starline' || source === 'jackpot') {
    return 'other';
  }
  const key = normalizeMarketName(row.marketName || row.name);
  if (dpbossNames && key && dpbossNames.has(key)) return 'dpboss';
  if (source === 'admin') return 'personal';
  return 'other';
}

module.exports = {
  loadDpbossNameSet,
  classifyResultCategory,
};
