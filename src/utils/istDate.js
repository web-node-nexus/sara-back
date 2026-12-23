/**
 * IST calendar helpers for scrape daily rows + admin reports.
 * Main-market game day rolls at 02:00 IST (night markets finish before reset).
 */

const MARKET_RESET_MINUTES = 2 * 60;

function istDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function istMinutes(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt
      .formatToParts(date)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value])
  );
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return hour * 60 + minute;
}

function shiftIstDate(dateStr, days) {
  const day = String(dateStr || istDateString()).slice(0, 10);
  const noon = new Date(`${day}T12:00:00+05:30`);
  noon.setTime(noon.getTime() + days * 24 * 60 * 60 * 1000);
  return istDateString(noon);
}

/** Game date for main markets: before 02:00 IST still belongs to previous day. */
function marketGameDateString(date = new Date()) {
  const cal = istDateString(date);
  if (istMinutes(date) < MARKET_RESET_MINUTES) return shiftIstDate(cal, -1);
  return cal;
}

function isSlotMarketId(marketId) {
  const id = String(marketId || '');
  return id.startsWith('starline-') || id.startsWith('jackpot-');
}

/** Inclusive IST day → UTC Date bounds [start, end) */
function istDayBounds(dateStr) {
  const day = String(dateStr || istDateString()).slice(0, 10);
  const start = new Date(`${day}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { day, start, end };
}

/** Main-market game day: 02:00 IST → next day 02:00 IST */
function marketGameDayBounds(dateStr) {
  const day = String(dateStr || marketGameDateString()).slice(0, 10);
  const start = new Date(`${day}T02:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { day, start, end };
}

function istWeekdayKey(dateStr) {
  const day = String(dateStr || marketGameDateString()).slice(0, 10);
  const noon = new Date(`${day}T12:00:00+05:30`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
  }).format(noon);
}

function toMysqlDatetime(d) {
  return d.toISOString().replace('T', ' ').substring(0, 19);
}

module.exports = {
  MARKET_RESET_MINUTES,
  istDateString,
  istMinutes,
  shiftIstDate,
  marketGameDateString,
  isSlotMarketId,
  istDayBounds,
  marketGameDayBounds,
  istWeekdayKey,
  toMysqlDatetime,
};
