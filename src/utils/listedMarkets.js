/**
 * Main markets that stay visible in the apps.
 * Scrape-only rows are hidden; scrape still fills results when names match.
 */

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
  isSlotMarketId,
  isListedMarketSource,
  isListedMarket,
};
