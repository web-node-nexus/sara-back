/** India Standard Time helpers for market / starline clocks. */

const IST = 'Asia/Kolkata';

function istParts(date = new Date()) {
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
  return {
    today: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    second,
    minutes: hour * 60 + minute,
    seconds: hour * 3600 + minute * 60 + second,
  };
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
