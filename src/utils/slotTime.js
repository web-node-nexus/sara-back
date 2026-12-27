/** Starline / Jackpot clocks: result is due 5 minutes after the slot time. */

const RESULT_DELAY_MINUTES = 5;

function parseCloseMinutes(value) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const clock = raw.match(/^(\d{1,2}):(\d{2})/);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function slotResultDueMinutes(closeMinutes) {
  const closeM = parseCloseMinutes(closeMinutes);
  if (!Number.isFinite(closeM)) return NaN;
  return closeM + RESULT_DELAY_MINUTES;
}

function isSlotResultDue({ closeMinutes, nowMinutes, isToday = true }) {
  if (!isToday) return true;
  const due = slotResultDueMinutes(closeMinutes);
  if (!Number.isFinite(due) || !Number.isFinite(Number(nowMinutes))) return false;
  return Number(nowMinutes) >= due;
}

function isJackpotDeclaredResult(result) {
  const digits = String(result || '').replace(/\D/g, '');
  return /^\d{1,2}$/.test(digits);
}

function pickTiedLeast(entries) {
  let bestAmt = Infinity;
  const tied = [];
  for (const entry of entries) {
    const amt = Number(entry.amount) || 0;
    if (amt < bestAmt) {
      bestAmt = amt;
      tied.length = 0;
      tied.push(entry.value);
    } else if (amt === bestAmt) {
      tied.push(entry.value);
    }
  }
  if (!tied.length) return null;
  return tied[Math.floor(Math.random() * tied.length)];
}

function normalizeRecentResults(results) {
  return [...new Set((results || []).map((r) => String(r || '').trim()).filter(Boolean))];
}

function isRecentRepeat(candidate, recentResults) {
  const value = String(candidate || '').trim();
  if (!value) return false;
  return normalizeRecentResults(recentResults).includes(value);
}

module.exports = {
  RESULT_DELAY_MINUTES,
  parseCloseMinutes,
  slotResultDueMinutes,
  isSlotResultDue,
  isJackpotDeclaredResult,
  pickTiedLeast,
  normalizeRecentResults,
  isRecentRepeat,
};
