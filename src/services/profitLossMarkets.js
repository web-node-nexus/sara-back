/**
 * Market grouping and ordering for the Profit / Loss report.
 * `main` = regular markets in open-time order, like the player app.
 * `starline` = starline slots followed by jackpot slots, each in time order.
 */
const { query } = require('../config/db');
const { parseCloseMinutes } = require('../utils/slotTime');
const { isListedMarketSource } = require('../utils/listedMarkets');

const PL_KINDS = ['main', 'starline'];
const GROUP_ORDER = { main: 0, starline: 1, jackpot: 2 };

function groupOf(marketId) {
  const id = String(marketId || '');
  if (id.startsWith('starline-')) return 'starline';
  if (id.startsWith('jackpot-')) return 'jackpot';
  return 'main';
}

/** SQL fragment limiting `column` to the requested report kind. */
function kindClause(kind, column) {
  if (kind === 'starline') {
    return `AND (${column} LIKE 'starline-%' OR ${column} LIKE 'jackpot-%')`;
  }
  if (kind === 'main') {
    return `AND ${column} NOT LIKE 'starline-%' AND ${column} NOT LIKE 'jackpot-%'`;
  }
  return '';
}

function minutesToClock(minutes) {
  if (!Number.isFinite(minutes)) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00`;
}

function minutesFromSlotId(id) {
  const m = String(id).match(/-(\d{2})(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

/** Every market and slot, including inactive ones so old bids still sort. */
async function loadPlCatalog(kind, date) {
  const catalog = new Map();

  if (kind !== 'starline') {
    const rows = await query(
      `SELECT id, name, open_time AS openTime, close_time AS closeTime,
              is_active AS isActive, source
       FROM markets
       WHERE id NOT LIKE 'starline-%' AND id NOT LIKE 'jackpot-%'`
    );
    for (const r of rows) {
      catalog.set(r.id, {
        id: r.id,
        name: r.name,
        group: 'main',
        openTime: r.openTime || null,
        closeTime: r.closeTime || null,
        minutes: parseCloseMinutes(r.openTime),
        listed: Number(r.isActive) === 1 && isListedMarketSource(r.source),
      });
    }
  }

  if (kind !== 'main') {
    const [starline, jackpot] = await Promise.all([
      query(
        `SELECT s.id, s.name, s.close_minutes AS closeMinutes, s.is_active AS isActive,
                r.result_display AS result
         FROM starline_slots s
         LEFT JOIN starline_results r ON r.slot_id = s.id AND r.result_date = :date`,
        { date }
      ),
      query(
        `SELECT id, name, close_minutes AS closeMinutes, is_active AS isActive,
                NULL AS result
         FROM jackpot_slots`
      ),
    ]);
    for (const r of [...starline, ...jackpot]) {
      const minutes = parseCloseMinutes(r.closeMinutes);
      const clock = minutesToClock(minutes);
      catalog.set(r.id, {
        id: r.id,
        name: r.name,
        group: groupOf(r.id),
        openTime: clock,
        closeTime: clock,
        minutes,
        result: r.result || null,
        listed: Number(r.isActive) === 1,
      });
    }
  }

  return catalog;
}

function sortMinutes(entry, fallbackTime, id) {
  if (entry && Number.isFinite(entry.minutes)) return entry.minutes;
  const fromTime = parseCloseMinutes(fallbackTime);
  if (Number.isFinite(fromTime)) return fromTime;
  const fromId = groupOf(id) === 'main' ? NaN : minutesFromSlotId(id);
  return Number.isFinite(fromId) ? fromId : Infinity;
}

function compareByTime(a, b) {
  if (a.group !== b.group) return GROUP_ORDER[a.group] - GROUP_ORDER[b.group];
  if (a.minutes !== b.minutes) return a.minutes < b.minutes ? -1 : 1;
  return String(a.name).localeCompare(String(b.name));
}

function plMarketOptions(catalog) {
  return [...catalog.values()]
    .filter((m) => m.listed)
    .sort(compareByTime)
    .map((m) => ({ id: m.id, name: m.name, group: m.group }));
}

/** Fill in missing times and return rows in market-time order. */
function orderPlItems(items, catalog) {
  return items
    .map((item) => {
      const entry = catalog.get(item.marketId);
      const group = groupOf(item.marketId);
      const isSlot = group !== 'main';
      const result = item.result || entry?.result || null;
      return {
        group,
        minutes: sortMinutes(entry, item.openTime, item.marketId),
        name: item.marketName,
        row: {
          ...item,
          group,
          marketName: (isSlot && entry?.name) || item.marketName,
          openTime: (isSlot ? entry?.openTime : null) || item.openTime || entry?.openTime || null,
          closeTime:
            (isSlot ? entry?.closeTime : null) || item.closeTime || entry?.closeTime || null,
          result,
          resultDeclared: item.resultDeclared || !!entry?.result,
        },
      };
    })
    .sort(compareByTime)
    .map((x) => x.row);
}

module.exports = { PL_KINDS, kindClause, loadPlCatalog, plMarketOptions, orderPlItems };
