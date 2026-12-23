/**
 * Wallet ledger `note` for bids.
 * Format: #bid|market|game|session|numbers|line
 * Caps length so motor/bulk (80+ panas) never blow VARCHAR(255).
 */

const DEFAULT_MAX = 240;

function scrub(s, max = 64) {
  return String(s || '')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Pack numbers into `budget` chars: "128,129,+82" when needed.
 */
function packNumbers(numbers, budget) {
  const nums = (Array.isArray(numbers) ? numbers : [])
    .map((n) => String(n || '').trim())
    .filter(Boolean);
  if (!nums.length) return '0';
  if (budget < 4) return String(nums.length);

  const all = nums.join(',');
  if (all.length <= budget) return all;

  const kept = [];
  let used = 0;
  for (let i = 0; i < nums.length; i++) {
    const rest = nums.length - i;
    const tag = `+${rest}`;
    const sep = kept.length ? 1 : 0;
    const addLen = sep + nums[i].length;
    // Must leave room to append ,+rest if this isn't the last number
    const roomForTag = rest > 1 ? 1 + tag.length : 0;
    if (used + addLen + roomForTag > budget) {
      const t = `+${rest}`;
      if (kept.length) {
        const withTag = `${kept.join(',')},${t}`;
        return withTag.length <= budget
          ? withTag
          : `${kept.join(',')}`.slice(0, budget);
      }
      return t.slice(0, budget);
    }
    kept.push(nums[i]);
    used += addLen;
  }
  return kept.join(',').slice(0, budget);
}

/**
 * @param {{
 *   marketName?: string,
 *   gameName?: string,
 *   session?: string,
 *   numbers: string[],
 *   line?: string,
 *   maxLen?: number,
 * }} opts
 */
function buildBidLedgerNote(opts) {
  const maxLen = Math.max(80, Number(opts.maxLen) || DEFAULT_MAX);
  const session =
    opts.session === 'close'
      ? 'close'
      : opts.session === 'open'
        ? 'open'
        : 'jodi';
  const line = scrub(opts.line || 'main', 16) || 'main';
  const prefix = [
    '#bid',
    scrub(opts.marketName, 48) || 'Market',
    scrub(opts.gameName, 40) || 'Game',
    session,
  ].join('|');
  const suffix = `|${line}`;
  const budget = Math.max(4, maxLen - prefix.length - suffix.length - 1);
  const numbersPart = packNumbers(opts.numbers, budget);
  const note = `${prefix}|${numbersPart}${suffix}`;
  return note.length <= maxLen ? note : note.slice(0, maxLen);
}

module.exports = { buildBidLedgerNote, packNumbers };
