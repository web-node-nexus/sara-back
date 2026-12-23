/**
 * Sangam matching against declared matka result.
 *
 * Full:  openPana-closePana     e.g. 257-368
 *        Win only if BOTH panas exact (jodi alone ≠ win).
 *        Result example 257-47-368 → bid 257-368 wins.
 * Half A: openDigit-closePana   e.g. 5-560
 * Half B: openPana-closeDigit   e.g. 249-1
 */

const { parseMatkaResult } = require('../utils/matkaResult');

function isChartPana(p) {
  if (!/^\d{3}$/.test(String(p || ''))) return false;
  const s = String(p);
  const rank = (d) => (d === '0' ? 10 : Number(d));
  const canon = s
    .split('')
    .sort((a, b) => rank(a) - rank(b))
    .join('');
  return s === canon;
}

function parseFull(number) {
  const m = String(number || '')
    .trim()
    .match(/^(\d{3})-(\d{3})$/);
  if (!m) return null;
  return { openPana: m[1], closePana: m[2] };
}

/** Half A = digit-pana */
function parseHalfA(number) {
  const m = String(number || '')
    .trim()
    .match(/^([0-9])-(\d{3})$/);
  if (!m) return null;
  return { openDigit: m[1], closePana: m[2] };
}

/** Half B = pana-digit */
function parseHalfB(number) {
  const m = String(number || '')
    .trim()
    .match(/^(\d{3})-([0-9])$/);
  if (!m) return null;
  return { openPana: m[1], closeDigit: m[2] };
}

function validateFullSangamNumber(number) {
  const p = parseFull(number);
  if (!p) return 'Full Sangam format: openPana-closePana';
  if (!isChartPana(p.openPana) || !isChartPana(p.closePana)) {
    return 'Open aur Close dono chart-order pana hone chahiye';
  }
  return null;
}

function validateHalfSangamANumber(number) {
  const p = parseHalfA(number);
  if (!p) return 'Half Sangam (B) format: openDigit-closePana (e.g. 5-560)';
  if (!isChartPana(p.closePana)) return 'Close Pana must be in chart order';
  return null;
}

function validateHalfSangamBNumber(number) {
  const p = parseHalfB(number);
  if (!p) return 'Half Sangam (A) format: openPana-closeDigit (e.g. 249-1)';
  if (!isChartPana(p.openPana)) return 'Open Pana must be in chart order';
  return null;
}

function isFullSangamWin(number, parsedResult) {
  const bid = parseFull(number);
  if (!bid || !parsedResult?.hasOpen || !parsedResult?.hasClose) return false;
  return (
    bid.openPana === parsedResult.openPana &&
    bid.closePana === parsedResult.closePana
  );
}

function isHalfSangamAWin(number, parsedResult) {
  const bid = parseHalfA(number);
  if (!bid || !parsedResult?.hasOpen || !parsedResult?.hasClose) return false;
  return (
    bid.openDigit === parsedResult.openDigit &&
    bid.closePana === parsedResult.closePana
  );
}

function isHalfSangamBWin(number, parsedResult) {
  const bid = parseHalfB(number);
  if (!bid || !parsedResult?.hasOpen || !parsedResult?.hasClose) return false;
  return (
    bid.openPana === parsedResult.openPana &&
    bid.closeDigit === parsedResult.closeDigit
  );
}

function normalizeSangamNumber(number) {
  return String(number || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[×xX]/g, '-');
}

function isSangamWin(gameId, number, resultRaw) {
  const parsed = parseMatkaResult(resultRaw);
  const n = normalizeSangamNumber(number);
  if (gameId === 'full-sangam') return isFullSangamWin(n, parsed);
  if (gameId === 'half-sangam-a') return isHalfSangamAWin(n, parsed);
  if (gameId === 'half-sangam-b') return isHalfSangamBWin(n, parsed);
  return null;
}

module.exports = {
  isChartPana,
  parseFull,
  parseHalfA,
  parseHalfB,
  validateFullSangamNumber,
  validateHalfSangamANumber,
  validateHalfSangamBNumber,
  isFullSangamWin,
  isHalfSangamAWin,
  isHalfSangamBWin,
  isSangamWin,
};
