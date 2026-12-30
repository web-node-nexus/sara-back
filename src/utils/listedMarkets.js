/**
 * Main markets that stay visible in the apps.
 * Only admin-listed rows (admin + existing seed board) are shown.
 * Scrape never decides listing; it only fills results when names match.
 */

function normalizeMarketName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSlotMarketId(id) {
  const value = String(id || '');
  return value.startsWith('starline-') || value.startsWith('jackpot-');
}

function isListedMarketSource(source) {
  return source === 'admin' || source === 'seed';
}

function isListedMarket(row) {
  if (!row) return false;
  if (isSlotMarketId(row.id)) return true;
  return isListedMarketSource(row.source);
}

module.exports = {
  normalizeMarketName,
  isSlotMarketId,
  isListedMarketSource,
  isListedMarket,
};
