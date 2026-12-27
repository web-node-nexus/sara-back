/** India Standard Time helpers for market / starline clocks. */

const IST = 'Asia/Kolkata';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function istPartsFromOffset(date = new Date()) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  return {
    today: `${year}-${pad2(month)}-${pad2(day)}`,
    hour,
    minute,
    second,
    minutes: hour * 60 + minute,
    seconds: hour * 3600 + minute * 60 + second,
  };
}

function istParts(date = new Date()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: IST,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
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
    const second = Number(parts.second);
    if (
      parts.year &&
      parts.month &&
      parts.day &&
      Number.isFinite(hour) &&
      Number.isFinite(minute)
    ) {
      return {
        today: `${parts.year}-${parts.month}-${parts.day}`,
        hour,
        minute,
        second: Number.isFinite(second) ? second : 0,
        minutes: hour * 60 + minute,
        seconds:
          hour * 3600 +
          minute * 60 +
          (Number.isFinite(second) ? second : 0),
      };
    }
  } catch {
    /* Fall through to the fixed IST offset. */
  }
  return istPartsFromOffset(date);
}

function todayStrIST(date = new Date()) {
  return istParts(date).today;
}

function nowMinutesIST(date = new Date()) {
  return istParts(date).minutes;
}

function nowSecondsIST(date = new Date()) {
  return istParts(date).seconds;
}

module.exports = {
  istParts,
  todayStrIST,
  nowMinutesIST,
  nowSecondsIST,
};
