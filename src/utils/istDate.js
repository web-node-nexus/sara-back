/**
 * IST calendar helpers for scrape daily rows + admin reports.
 * Result day rolls at 02:00 AM IST, so a close result published after
 * midnight (e.g. Main Bazar at 12:10 AM) is saved on the day it belongs to.
 * Bid day still rolls at 12:00 AM IST: bids placed after midnight count
 * toward the new calendar date.
 * Overnight markets (close after midnight) keep the previous bid date
 * until that market's close time.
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

/** Result date for main markets: before 02:00 AM IST is still the previous day. */
function marketGameDateString(date = new Date()) {
  const cal = istDateString(date);
  return istMinutes(date) < MARKET_RESET_MINUTES ? shiftIstDate(cal, -1) : cal;
}

/**
 * Per-market result date. Rolls at 02:00 AM IST, or at close time for an
 * overnight market that closes later than that.
 */
function marketGameDateForMarket(openTime, closeTime, date = new Date()) {
  const cal = istDateString(date);
  const rollMins = isOvernightMarket(openTime, closeTime)
    ? Math.max(MARKET_RESET_MINUTES, timeToMinutes(closeTime))
    : MARKET_RESET_MINUTES;
  return istMinutes(date) < rollMins ? shiftIstDate(cal, -1) : cal;
}

/**
 * Older admin apps send the calendar date. Between 12 AM and 2 AM that
 * result day has not started, so map it to the live result day.
 */
function resolveResultDate(requested, openTime, closeTime, date = new Date()) {
  const live = marketGameDateForMarket(openTime, closeTime, date);
  if (!requested) return live;
  const day = String(requested).slice(0, 10);
  return day > live && day === istDateString(date) ? live : day;
}

/**
 * Date a bid placed now belongs to.
 * Day markets: current calendar date after midnight.
 * Overnight markets: previous date until close time, then current date.
 */
function marketBidDateForMarket(openTime, closeTime, date = new Date()) {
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

/** Main-market bid day: 12:00 AM IST → next 12:00 AM IST */
function marketGameDayBounds(dateStr) {
  const day = String(dateStr || istDateString()).slice(0, 10);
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
  const day = String(dateStr || istDateString()).slice(0, 10);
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
  marketBidDateForMarket,
  resolveResultDate,
  isSlotMarketId,
  istDayBounds,
  marketGameDayBounds,
  marketBidBounds,
  istWeekdayKey,
  toMysqlDatetime,
};
