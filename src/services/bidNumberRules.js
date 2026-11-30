/**
 * Per-game number shape validation for user bids.
 * Keeps payout math honest — rejects garbage numbers early.
 */

const SINGLE = /^[0-9]$/;
const JODI = /^\d{2}$/;
const PANA = /^\d{3}$/;
const ODD_EVEN = /^(odd|even)$/i;
const SANGAM_FULL = /^\d{3}-\d{3}$/;
const SANGAM_HALF_A = /^\d{3}-[0-9]$/;
const SANGAM_HALF_B = /^[0-9]-\d{3}$/;

/** Chart order: digits ascending, with 0 written last (100, 550, 190). */
function isChartPana(p) {
  if (!PANA.test(p)) return false;
  const rank = (d) => (d === '0' ? 10 : Number(d));
  const canon = p
    .split('')
    .sort((a, b) => rank(a) - rank(b))
    .join('');
  return p === canon;
}

function validateOne(gameId, number) {
  const n = String(number || '').trim();
  switch (gameId) {
    case 'single-digit':
    case 'single-digit-bulk':
      return SINGLE.test(n)
        ? null
        : 'Single digit must be 0–9';
    case 'odd-even':
      return ODD_EVEN.test(n) ? null : 'Odd Even must be odd or even';
    case 'jodi':
    case 'jodi-bulk':
    case 'red-jodi':
    case 'cycle-jodi':
    case 'digit-based-jodi':
    case 'jodi-family':
      return JODI.test(n) ? null : 'Jodi must be 00–99';
    case 'single-pana':
    case 'single-pana-bulk':
    case 'double-pana':
    case 'double-pana-bulk':
    case 'triple-pana':
    case 'triple-pana-bulk':
    case 'sp-motor':
    case 'dp-motor':
    case 'sp-common':
    case 'dp-common':
    case 'pana-family':
    case 'sp-dp-tp':
    case 'two-digit-pana':
      return isChartPana(n) ? null : 'Pana must be in chart order';
    case 'full-sangam':
      return SANGAM_FULL.test(n)
        ? null
        : 'Full Sangam format: openPana-closePana';
    case 'half-sangam-a':
      return SANGAM_HALF_A.test(n)
        ? null
        : 'Half Sangam (A) format: openPana-closeDigit';
    case 'half-sangam-b':
      return SANGAM_HALF_B.test(n)
        ? null
        : 'Half Sangam (B) format: openDigit-closePana';
    case 'double-digit':
      return JODI.test(n) ? null : 'Double digit must be 00–99';
    default:
      return n.length ? null : 'Number required';
  }
}

function validateBidNumbers(gameId, bids) {
  for (let i = 0; i < bids.length; i++) {
    const msg = validateOne(gameId, bids[i].number);
    if (msg) {
      return {
        ok: false,
        code: 'INVALID_NUMBER',
        message: `Bid #${i + 1} (${bids[i].number}): ${msg}`,
      };
    }
  }
  return { ok: true };
}

module.exports = { validateBidNumbers, validateOne };
