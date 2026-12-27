/**
 * IST calendar helpers for scrape daily rows + admin reports.
 * Main-market game day rolls at 12:00 AM IST.
 * Overnight markets (close after midnight) stay on the previous game date
 * until that market's close time.
 */

const MARKET_RESET_MINUTES = 0;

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

function timeToMinutes(timeStr) {
  const raw = String(timeStr || '').trim();
  const m = raw.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

function isOvernightMarket(openTime, closeTime) {
  if (openTime == null || closeTime == null || openTime === '' || closeTime === '') {
    return false;
  }
  return timeToMinutes(closeTime) <= timeToMinutes(openTime);
}

/** Game date for main markets: calendar IST date after midnight. */
function marketGameDateString(date = new Date()) {
  return istDateString(date);
}

/**
 * Per-market game date.
 * Day markets: current calendar date after midnight.
 * Overnight markets: previous date until close time, then current date.
 */
function marketGameDateForMarket(openTime, closeTime, date = new Date()) {
  const cal = istDateString(date);
  if (
    isOvernightMarket(openTime, closeTime) &&
    istMinutes(date) < timeToMinutes(closeTime)
  ) {
    return shiftIstDate(cal, -1);
  }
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

function pad2(n) {
  return String(n).padStart(2, '0');
}

function istStamp(dateStr, minutes) {
  const mins = Math.max(0, Number(minutes) || 0);
  const h = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  return new Date(
    `${String(dateStr).slice(0, 10)}T${pad2(h)}:${pad2(m)}:00+05:30`
  );
}

/** Main-market game day: 12:00 AM IST → next 12:00 AM IST */
function marketGameDayBounds(dateStr) {
  const day = String(dateStr || marketGameDateString()).slice(0, 10);
  const start = new Date(`${day}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { day, start, end };
}

/**
 * Bid window for one market/date.
 * Day market: calendar date 00:00 → next 00:00.
 * Overnight: open time on game date → close time next morning.
 */
function marketBidBounds(dateStr, openTime, closeTime) {
  const day = String(dateStr || marketGameDateString()).slice(0, 10);
  if (!isOvernightMarket(openTime, closeTime)) {
    return marketGameDayBounds(day);
  }
  const start = istStamp(day, timeToMinutes(openTime));
  const end = istStamp(shiftIstDate(day, 1), timeToMinutes(closeTime));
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
  timeToMinutes,
  isOvernightMarket,
  marketGameDateString,
  marketGameDateForMarket,
  isSlotMarketId,
  istDayBounds,
  marketGameDayBounds,
  marketBidBounds,
  istWeekdayKey,
  toMysqlDatetime,
};
