/**
 * Serialize MySQL TIMESTAMP/DATETIME values as ISO-8601 UTC.
 * Pool timezone is UTC, so naive "YYYY-MM-DD HH:mm:ss" is treated as UTC.
 */

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

function fromParts(y, m, d, H, M, S, ms, offsetMin) {
  const utc = Date.UTC(y, m - 1, d, H, M, S, ms) - offsetMin * 60 * 1000;
  const date = new Date(utc);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseOffsetMinutes(zone) {
  if (!zone || zone === 'Z' || zone === 'z') return 0;
  const sign = zone[0] === '-' ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const hh = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4) || '0');
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return 0;
  return sign * (hh * 60 + mm);
}

function toIso(value) {
  if (value == null || value === '') return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? value : value.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? value : date.toISOString();
  }

  const raw = String(value).trim();
  if (!raw) return value;
  if (/^\d+$/.test(raw)) {
    return toIso(Number(raw));
  }

  const match = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i
  );
  if (match) {
    const iso = fromParts(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4] || 0),
      Number(match[5] || 0),
      Number(match[6] || 0),
      Number(String(match[7] || '0').padEnd(3, '0')),
      parseOffsetMinutes(match[8] || 'Z')
    );
    if (iso) return iso;
  }

  const fallback = new Date(raw);
  return Number.isNaN(fallback.getTime()) ? value : fallback.toISOString();
}

module.exports = { toIso };
