const express = require('express');
const { z } = require('zod');
const { query, withTransaction } = require('../../config/db');
const cache = require('../../config/redis');
const { requireAuth, requireRole } = require('../../middleware/auth');
const {
  istDateString,
  istDayBounds,
  toMysqlDatetime,
} = require('../../utils/istDate');
const { parseMatkaResult } = require('../../utils/matkaResult');
const { ADD_FUND_SQL } = require('../../utils/addFundHistory');
const { toIso } = require('../../utils/toIso');
const { syncBidLedgerAfterUpdate } = require('../../services/bidLedgerSync');
const {
  marketGameDateString,
  marketGameDateForMarket,
} = require('../../utils/istDate');

const router = express.Router();

function money(n) {
  return Number(n || 0);
}

function parseBidNote(note) {
  const raw = String(note || '').trim();
  if (!raw.startsWith('#bid|')) return null;
  const parts = raw.split('|');
  if (parts.length < 5) return null;
  return {
    market: parts[1] || '',
    gameType: parts[2] || '',
    session: parts[3] || '',
    numbers: parts[4] || '',
  };
}

function sessionLabel(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'open') return 'Open';
  if (v === 'close') return 'Close';
  if (v === 'jodi' || v === 'both') return 'Jodi';
  return value ? String(value) : '—';
}

function withdrawStatusLabel(status) {
  const v = String(status || '').toLowerCase();
  if (v === 'rejected') return 'Rejected';
  if (v === 'paid') return 'Paid';
  if (v === 'approved') return 'Approved';
  if (v === 'processing') return 'Processing';
  if (v === 'pending') return 'Pending';
  return status ? String(status) : 'Pending';
}

function matchWithdraw(row, requests, used) {
  const refId = Number(row.refId);
  if (refId > 0) {
    const hit = requests.find((w) => Number(w.id) === refId);
    if (hit) {
      used.add(Number(hit.id));
      return hit;
    }
  }
  const amt = Math.abs(Number(row.amount) || 0);
  const ts = new Date(row.createdAt).getTime();
  let best = null;
  let bestDiff = Infinity;
  for (const w of requests) {
    if (used.has(Number(w.id))) continue;
    if (Math.abs(Number(w.amount) - amt) > 0.009) continue;
    const diff = Math.abs(new Date(w.createdAt).getTime() - ts);
    if (diff < bestDiff) {
      best = w;
      bestDiff = diff;
    }
  }
  if (best && bestDiff <= 15 * 60 * 1000) {
    used.add(Number(best.id));
    return best;
  }
  return null;
}

const BID_REPORT_TYPES = [
  'Single Digit',
  'Jodi Digit',
  'Single Pana',
  'Double Pana',
  'Triple Pana',
  'Half Sangam',
  'Full Sangam',
];

function formatAmPm(timeStr) {
  if (!timeStr) return '';
  const [h, m] = String(timeStr).split(':').map(Number);
  if (!Number.isFinite(h)) return String(timeStr).slice(0, 5);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hr = ((h + 11) % 12) + 1;
  return `${String(hr).padStart(2, '0')}:${String(m || 0).padStart(2, '0')} ${ampm}`;
}

function displayDate(iso) {
  const [y, m, d] = String(iso).split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Report Generation board — every matka market (admin + scrape + seed)
 * with open/close result state for the selected IST date.
 */
router.get(
  '/board',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const date = String(req.query.date || marketGameDateString()).slice(0, 10);
      const liveDate = marketGameDateString();
      const rows = await query(
        `SELECT m.id, m.name, m.open_time AS openTimeRaw, m.close_time AS closeTimeRaw,
                m.source, m.is_active AS isActive, m.sort_order AS sortOrder
         FROM markets m
         WHERE m.id NOT LIKE 'starline-%'
           AND m.id NOT LIKE 'jackpot-%'
         ORDER BY m.open_time ASC, m.name ASC`
      );
      const dailyRows = await query(
        `SELECT market_id AS marketId, result, result_declared AS resultDeclared,
                DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate
         FROM market_daily
         WHERE result_date IN (:date, :prevDate)`,
        {
          date,
          prevDate: require('../../utils/istDate').shiftIstDate(date, -1),
        }
      );
      const dailyByKey = new Map(
        (dailyRows || []).map((d) => [`${d.marketId}|${d.resultDate}`, d])
      );

      const items = rows.map((r) => {
        const rowDate =
          date === liveDate
            ? marketGameDateForMarket(r.openTimeRaw, r.closeTimeRaw)
            : date;
        const daily = dailyByKey.get(`${r.id}|${rowDate}`) || {};
        const parsed = parseMatkaResult(daily.result);
        return {
          id: r.id,
          name: r.name,
          openTime: formatAmPm(r.openTimeRaw),
          closeTime: formatAmPm(r.closeTimeRaw),
          source: r.source,
          play: !!r.isActive,
          result: daily.result || null,
          resultDeclared: !!daily.resultDeclared,
          openResult: parsed.hasOpen ? parsed.openText || daily.result : null,
          closeResult: parsed.hasClose ? parsed.closeText : null,
          hasOpen: parsed.hasOpen,
          hasClose: parsed.hasClose,
          gameDate: rowDate,
        };
      });

      res.json({
        ok: true,
        date,
        dateLabel: displayDate(date),
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

/** Starline / jackpot report board */
router.get(
  '/starline-board',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const date = String(req.query.date || istDateString()).slice(0, 10);
      const kind = String(req.query.kind || 'starline').toLowerCase();
      const isJackpot = kind === 'jackpot';

      let rows;
      if (isJackpot) {
        rows = await query(
          `SELECT s.id, s.name, s.time_label AS timeLabel, s.is_active AS isActive,
                  s.sort_order AS sortOrder, s.close_minutes AS closeMinutes,
                  md.result AS result, NULL AS openDigit,
                  md.result_updated_at AS declaredAt
           FROM jackpot_slots s
           LEFT JOIN market_daily md
             ON md.market_id = s.id
            AND DATE_FORMAT(md.result_date, '%Y-%m-%d') = :date
            AND (
              md.result_declared = 1
              OR md.result REGEXP '^[0-9]{1,2}$'
            )
           ORDER BY s.sort_order ASC, s.close_minutes ASC`,
          { date }
        );
      } else {
        rows = await query(
          `SELECT s.id, s.name, s.time_label AS timeLabel, s.is_active AS isActive,
                  s.sort_order AS sortOrder, s.close_minutes AS closeMinutes,
                  r.result_display AS result, r.open_digit AS openDigit,
                  r.declared_at AS declaredAt
           FROM starline_slots s
           LEFT JOIN starline_results r
             ON r.slot_id = s.id AND r.result_date = :date
           ORDER BY s.sort_order ASC, s.close_minutes ASC`,
          { date }
        );
      }

      const items = rows.map((r) => ({
        id: r.id,
        name: r.name,
        timeLabel: r.timeLabel,
        play: !!r.isActive,
        result: r.result || null,
        openDigit: r.openDigit != null ? Number(r.openDigit) : null,
        openPana: (() => {
          const m = String(r.result || '').trim().match(/^(\d{3})\s*[-–]\s*\d$/);
          return m ? m[1] : null;
        })(),
        hasResult: !!(r.result && String(r.result).trim()),
        declaredAt: r.declaredAt || null,
      }));

      res.json({
        ok: true,
        kind: isJackpot ? 'jackpot' : 'starline',
        date,
        dateLabel: displayDate(date),
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

function reportTypeForBid(gameId, gameName) {
  const value = `${gameId || ''} ${gameName || ''}`.toLowerCase();
  if (value.includes('half') && value.includes('sangam')) return 'Half Sangam';
  if (value.includes('full') && value.includes('sangam')) return 'Full Sangam';
  if (value.includes('triple') && (value.includes('pana') || value.includes('panna'))) {
    return 'Triple Pana';
  }
  if (value.includes('double') && (value.includes('pana') || value.includes('panna'))) {
    return 'Double Pana';
  }
  if (value.includes('single') && (value.includes('pana') || value.includes('panna'))) {
    return 'Single Pana';
  }
  if (
    value.includes('jodi') ||
    value.includes('double digit') ||
    value.includes('double-digit')
  ) {
    return 'Jodi Digit';
  }
  if (value.includes('single') && value.includes('digit')) return 'Single Digit';
  return String(gameName || gameId || 'Other');
}

/**
 * Detailed bid report grouped like the admin reference screen.
 * Date boundaries use IST; user search only changes the included user's bids.
 */
router.get(
  '/bids',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          gameType: z.string().optional(),
          marketId: z.string().optional(),
          session: z.enum(['all', 'open', 'close']).optional(),
          search: z.string().optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const startSql = toMysqlDatetime(start);
      const endSql = toMysqlDatetime(end);
      const gameType = String(q.gameType || '').trim();
      const marketId = String(q.marketId || '').trim();
      const session = q.session || 'all';
      const search = String(q.search || '').trim();

      const params = { startSql, endSql, marketId };
      let userFilterSql = '';
      let matchedUsers = [];

      if (search) {
        matchedUsers = await query(
          `SELECT id, name, phone, login_id AS loginId
           FROM users
           WHERE role = 'player'
             AND (
               name LIKE CONCAT('%', :search, '%')
               OR phone LIKE CONCAT('%', :search, '%')
               OR login_id LIKE CONCAT('%', :search, '%')
             )
           ORDER BY name
           LIMIT 50`,
          { search }
        );

        if (!matchedUsers.length) {
          const markets = await query(
            `SELECT id, name FROM markets WHERE is_active = 1
             ORDER BY sort_order, name`
          );
          return res.json({
            ok: true,
            date,
            filters: { gameType, marketId, session, search },
            matchedUsers: [],
            totalBet: 0,
            totalAmount: 0,
            totalWinAmount: 0,
            groups: [],
            gameTypes: BID_REPORT_TYPES,
            markets,
          });
        }

        const userKeys = matchedUsers.map((user, index) => {
          const key = `reportUid${index}`;
          params[key] = user.id;
          return `:${key}`;
        });
        userFilterSql = `AND b.user_id IN (${userKeys.join(',')})`;
      }

      let sessionSql = '';
      if (session === 'open') {
        sessionSql = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (session === 'close') {
        sessionSql = `AND b.session = 'close'`;
      }

      const rows = await query(
        `SELECT
           b.market_id AS marketId,
           MAX(b.market_name) AS marketName,
           b.game_id AS gameId,
           MAX(b.game_name) AS gameName,
           COALESCE(b.session, 'open') AS session,
           b.number_value AS number,
           COUNT(*) AS betCount,
           COALESCE(SUM(b.points), 0) AS betAmount,
           COALESCE(SUM(b.win_amount), 0) AS winAmount
         FROM bids b
         WHERE b.created_at >= :startSql
           AND b.created_at < :endSql
           AND (:marketId = '' OR b.market_id = :marketId)
           ${userFilterSql}
           ${sessionSql}
         GROUP BY
           b.market_id, b.game_id, COALESCE(b.session, 'open'), b.number_value
         ORDER BY
           MAX(b.game_name), MAX(b.market_name),
           COALESCE(b.session, 'open'), b.number_value`,
        params
      );

      const groupMap = new Map();
      let totalBet = 0;
      let totalAmount = 0;
      let totalWinAmount = 0;

      for (const row of rows) {
        const type = reportTypeForBid(row.gameId, row.gameName);
        if (gameType && type !== gameType) continue;

        const item = {
          marketId: row.marketId,
          marketName: row.marketName,
          gameId: row.gameId,
          gameName: row.gameName,
          type,
          session: row.session === 'close' ? 'Close' : 'Open',
          number: row.number,
          betCount: Number(row.betCount || 0),
          betAmount: money(row.betAmount),
          winAmount: money(row.winAmount),
        };

        if (!groupMap.has(type)) {
          groupMap.set(type, {
            type,
            totalBet: 0,
            totalAmount: 0,
            totalWinAmount: 0,
            items: [],
          });
        }
        const group = groupMap.get(type);
        group.items.push(item);
        group.totalBet += item.betCount;
        group.totalAmount += item.betAmount;
        group.totalWinAmount += item.winAmount;
        totalBet += item.betCount;
        totalAmount += item.betAmount;
        totalWinAmount += item.winAmount;
      }

      const groups = BID_REPORT_TYPES.map((type) => {
        return (
          groupMap.get(type) || {
            type,
            totalBet: 0,
            totalAmount: 0,
            totalWinAmount: 0,
            items: [],
          }
        );
      });
      for (const [type, group] of groupMap) {
        if (!BID_REPORT_TYPES.includes(type)) groups.push(group);
      }

      const markets = await query(
        `SELECT id, name FROM markets WHERE is_active = 1
         ORDER BY sort_order, name`
      );

      res.json({
        ok: true,
        date,
        filters: { gameType, marketId, session, search },
        matchedUsers,
        totalBet,
        totalAmount,
        totalWinAmount,
        groups,
        gameTypes: BID_REPORT_TYPES,
        markets,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Profit / Loss by market for an IST calendar day.
 *
 * Filters:
 * - date: IST day (bids in that day)
 * - marketId: single market
 * - session: open | close | open-close | all
 * - search: user name / phone / login — only markets where THAT user bid,
 *   amounts = that user's bid/win/pl only
 */
router.get(
  '/profit-loss',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          marketId: z.string().optional(),
          session: z.enum(['all', 'open', 'close', 'open-close']).optional(),
          search: z.string().optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const startSql = toMysqlDatetime(start);
      const endSql = toMysqlDatetime(end);
      const marketId = (q.marketId || '').trim();
      const session = q.session || 'open-close';
      const search = (q.search || '').trim();

      // Resolve users for "Search For a User"
      let matchedUsers = [];
      let userFilterSql = '';
      const params = {
        startSql,
        endSql,
        marketId,
      };

      if (search) {
        matchedUsers = await query(
          `SELECT id, name, phone, login_id AS loginId
           FROM users
           WHERE role = 'player'
             AND (
               name LIKE CONCAT('%', :search, '%')
               OR phone LIKE CONCAT('%', :search, '%')
               OR login_id LIKE CONCAT('%', :search, '%')
             )
           LIMIT 50`,
          { search }
        );

        if (!matchedUsers.length) {
          const markets = await query(
            `SELECT id, name FROM markets WHERE is_active = 1 ORDER BY sort_order, name`
          );
          return res.json({
            ok: true,
            date,
            session,
            search,
            matchedUsers: [],
            items: [],
            totals: { bidAmount: 0, winAmount: 0, pl: 0 },
            markets: markets.map((m) => ({ id: m.id, name: m.name })),
          });
        }

        const keys = matchedUsers.map((u, i) => {
          const k = `uid${i}`;
          params[k] = u.id;
          return `:${k}`;
        });
        userFilterSql = `AND b.user_id IN (${keys.join(',')})`;
      }

      // Session filter — Open / Close amounts separate
      let sessionClause = '';
      if (session === 'open') {
        // Legacy null session treated as open
        sessionClause = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (session === 'close') {
        sessionClause = `AND b.session = 'close'`;
      }
      // open-close / all → both sessions combined

      const bidAgg = await query(
        `SELECT
           b.market_id AS marketId,
           MAX(b.market_name) AS marketName,
           COALESCE(SUM(b.points), 0) AS bidAmount,
           COALESCE(SUM(b.win_amount), 0) AS winAmount,
           COUNT(*) AS bidCount
         FROM bids b
         WHERE b.created_at >= :startSql
           AND b.created_at < :endSql
           AND (:marketId = '' OR b.market_id = :marketId)
           ${userFilterSql}
           ${sessionClause}
         GROUP BY b.market_id
         ORDER BY bidAmount DESC, marketName ASC`,
        params
      );

      const dailyMeta = await query(
        `SELECT market_id AS marketId, market_name AS marketName,
                open_time AS openTime, close_time AS closeTime,
                scrape_timing AS scrapeTiming, result,
                result_declared AS resultDeclared
         FROM market_daily
         WHERE result_date = :date`,
        { date }
      );
      const metaById = new Map(dailyMeta.map((d) => [d.marketId, d]));

      let items;

      if (search) {
        // User search: ONLY markets jahan us user ne paisa lagaya
        items = bidAgg.map((b) => {
          const meta = metaById.get(b.marketId);
          const bidAmount = money(b.bidAmount);
          const winAmount = money(b.winAmount);
          return {
            marketId: b.marketId,
            marketName: b.marketName || meta?.marketName || b.marketId,
            bidAmount,
            winAmount,
            pl: bidAmount - winAmount,
            bidCount: Number(b.bidCount || 0),
            openTime: meta?.openTime || null,
            closeTime: meta?.closeTime || null,
            scrapeTiming: meta?.scrapeTiming || null,
            result: meta?.result || null,
            resultDeclared: Number(meta?.resultDeclared) === 1,
          };
        });
      } else {
        // Overview: daily markets + bid totals (zeros allowed)
        const byId = new Map();
        for (const d of dailyMeta) {
          if (marketId && d.marketId !== marketId) continue;
          byId.set(d.marketId, {
            marketId: d.marketId,
            marketName: d.marketName,
            bidAmount: 0,
            winAmount: 0,
            pl: 0,
            bidCount: 0,
            openTime: d.openTime,
            closeTime: d.closeTime,
            scrapeTiming: d.scrapeTiming,
            result: d.result,
            resultDeclared: Number(d.resultDeclared) === 1,
          });
        }
        for (const b of bidAgg) {
          const meta = byId.get(b.marketId) || metaById.get(b.marketId);
          const bidAmount = money(b.bidAmount);
          const winAmount = money(b.winAmount);
          byId.set(b.marketId, {
            marketId: b.marketId,
            marketName:
              b.marketName || meta?.marketName || b.marketId,
            bidAmount,
            winAmount,
            pl: bidAmount - winAmount,
            bidCount: Number(b.bidCount || 0),
            openTime: meta?.openTime || null,
            closeTime: meta?.closeTime || null,
            scrapeTiming: meta?.scrapeTiming || null,
            result: meta?.result || null,
            resultDeclared: Number(meta?.resultDeclared) === 1,
          });
        }
        items = Array.from(byId.values());
        items.sort((a, b) => {
          if (b.bidAmount !== a.bidAmount) return b.bidAmount - a.bidAmount;
          return String(a.marketName).localeCompare(String(b.marketName));
        });
      }

      const totals = items.reduce(
        (acc, it) => {
          acc.bidAmount += it.bidAmount;
          acc.winAmount += it.winAmount;
          acc.pl += it.pl;
          return acc;
        },
        { bidAmount: 0, winAmount: 0, pl: 0 }
      );

      const markets = await query(
        `SELECT id, name FROM markets WHERE is_active = 1 ORDER BY sort_order, name`
      );

      res.json({
        ok: true,
        date,
        session,
        search: search || '',
        dayStart: startSql,
        dayEnd: endSql,
        matchedUsers: matchedUsers.map((u) => ({
          id: u.id,
          name: u.name,
          phone: u.phone,
          loginId: u.loginId,
        })),
        items,
        totals,
        markets: markets.map((m) => ({ id: m.id, name: m.name })),
      });
    } catch (err) {
      next(err);
    }
  }
);

/** Today's (or date) scraped daily market rows from DB — not live HTML */
router.get(
  '/market-daily',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const date = String(
        req.query.date || require('../../utils/istDate').marketGameDateString()
      ).slice(0, 10);
      const marketId = String(req.query.marketId || '').trim();
      const params = { date };
      let where = `md.result_date = :date
         AND md.market_id NOT LIKE 'starline-%'
         AND md.market_id NOT LIKE 'jackpot-%'`;
      if (marketId) {
        where += ' AND md.market_id = :marketId';
        params.marketId = marketId;
      }
      const rows = await query(
        `SELECT md.id, md.market_id AS marketId, md.market_name AS marketName,
                md.result_date AS resultDate, md.open_time AS openTime,
                md.close_time AS closeTime, md.scrape_timing AS scrapeTiming,
                md.result, md.result_declared AS resultDeclared,
                md.first_seen_at AS firstSeenAt, md.last_seen_at AS lastSeenAt,
                md.result_updated_at AS resultUpdatedAt,
                m.source
         FROM market_daily md
         LEFT JOIN markets m ON m.id = md.market_id
         WHERE ${where}
         ORDER BY md.open_time IS NULL, md.open_time, md.market_name`,
        params
      );
      const items = rows.map((r) => ({
        ...r,
        resultDeclared: Number(r.resultDeclared) === 1,
        source: r.source || (String(r.marketId).startsWith('jackpot-') ? 'jackpot' : 'scrape'),
      }));

      if (!marketId) {
        const starlineRows = await query(
          `SELECT s.id AS marketId, s.name AS marketName,
                  :date AS resultDate, NULL AS openTime, NULL AS closeTime,
                  NULL AS scrapeTiming, r.result_display AS result,
                  CASE WHEN r.id IS NULL THEN 0 ELSE 1 END AS resultDeclared,
                  r.declared_at AS firstSeenAt, r.declared_at AS lastSeenAt,
                  r.declared_at AS resultUpdatedAt,
                  'starline' AS source
           FROM starline_slots s
           LEFT JOIN starline_results r
             ON r.slot_id = s.id AND r.result_date = :date
           ORDER BY s.sort_order ASC, s.close_minutes ASC`,
          { date }
        );
        const jackpotRows = await query(
          `SELECT s.id AS marketId, s.name AS marketName,
                  :date AS resultDate, NULL AS openTime, NULL AS closeTime,
                  NULL AS scrapeTiming, md.result AS result,
                  CASE WHEN md.result_declared = 1 THEN 1 ELSE 0 END AS resultDeclared,
                  md.first_seen_at AS firstSeenAt, md.last_seen_at AS lastSeenAt,
                  md.result_updated_at AS resultUpdatedAt,
                  'jackpot' AS source
           FROM jackpot_slots s
           LEFT JOIN market_daily md
             ON md.market_id = s.id AND md.result_date = :date
           ORDER BY s.sort_order ASC, s.close_minutes ASC`,
          { date }
        );
        for (const r of [...starlineRows, ...jackpotRows]) {
          items.push({
            ...r,
            resultDeclared: Number(r.resultDeclared) === 1,
            source: r.source,
          });
        }
      }

      res.json({
        ok: true,
        date,
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

/** Market-wise result history (last N days) */
router.get(
  '/results/history',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const marketId = String(req.query.marketId || '').trim();
      const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 180);
      if (!marketId) {
        return res.status(400).json({
          ok: false,
          error: 'MARKET_REQUIRED',
          message: 'marketId is required',
        });
      }
      const rows = await query(
        `SELECT md.market_id AS marketId, md.market_name AS marketName,
                md.result_date AS resultDate, md.open_time AS openTime,
                md.close_time AS closeTime, md.result,
                md.result_declared AS resultDeclared,
                md.result_updated_at AS resultUpdatedAt,
                m.source
         FROM market_daily md
         LEFT JOIN markets m ON m.id = md.market_id
         WHERE md.market_id = :marketId
         ORDER BY md.result_date DESC
         LIMIT ${limit}`,
        { marketId }
      );
      res.json({
        ok: true,
        marketId,
        items: rows.map((r) => ({
          ...r,
          resultDeclared: Number(r.resultDeclared) === 1,
          source: r.source || 'scrape',
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * User Statement / Transaction — search by mobile, filter All|Win|Add|Withdraw|Bid
 */
router.get(
  '/statement',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          phone: z.string().optional(),
          type: z.enum(['all', 'win', 'add', 'withdraw', 'bid']).optional(),
          limit: z.string().optional(),
        })
        .parse(req.query);

      const phone = String(q.phone || '')
        .replace(/\D/g, '')
        .slice(-10);
      const type = q.type || 'all';
      const limit = Math.min(Number(q.limit) || 200, 500);

      if (phone.length !== 10) {
        return res.json({
          ok: true,
          user: null,
          type,
          items: [],
          message: 'Enter 10-digit mobile number',
        });
      }

      const users = await query(
        `SELECT u.id, u.name, u.phone, u.login_id AS loginId, u.status,
                COALESCE(w.balance, 0) AS balance
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         WHERE u.role = 'player'
           AND (
             u.phone LIKE CONCAT('%', :phone)
             OR u.login_id LIKE CONCAT('%', :phone)
           )
         ORDER BY u.id DESC
         LIMIT 1`,
        { phone }
      );
      const user = users[0];
      if (!user) {
        return res.json({
          ok: true,
          user: null,
          type,
          items: [],
          message: 'User not found',
        });
      }

      let typeSql = '';
      if (type === 'win') typeSql = `AND l.type = 'win'`;
      else if (type === 'add') typeSql = `AND ${ADD_FUND_SQL}`;
      else if (type === 'withdraw') typeSql = `AND l.type = 'withdraw'`;
      else if (type === 'bid') typeSql = `AND l.type = 'bid'`;

      const rows = await query(
        `SELECT l.id, l.type, l.amount, l.balance_after AS balanceAfter,
                l.note, l.ref_type AS refType, l.ref_id AS refId,
                l.created_at AS createdAt
         FROM wallet_ledger l
         WHERE l.user_id = :userId
           ${typeSql}
         ORDER BY l.id DESC
         LIMIT ${limit}`,
        { userId: user.id }
      );

      const bidIds = [
        ...new Set(
          rows
            .filter(
              (r) =>
                r.type === 'bid' &&
                r.refId &&
                String(r.refType || '') === 'bids'
            )
            .map((r) => Number(r.refId))
            .filter((n) => n > 0)
        ),
      ];
      const bidsById = {};
      if (bidIds.length) {
        const bidRows = await query(
          `SELECT id, market_name AS marketName, game_name AS gameName,
                  number_value AS number, session, status
           FROM bids
           WHERE user_id = :userId
             AND id IN (${bidIds.map((_, i) => `:b${i}`).join(',')})`,
          Object.fromEntries([
            ['userId', user.id],
            ...bidIds.map((id, i) => [`b${i}`, id]),
          ])
        );
        for (const b of bidRows) bidsById[Number(b.id)] = b;
      }

      const withdraws = await query(
        `SELECT id, amount, status, note, upi_id AS upiId,
                account_name AS accountName, account_number AS accountNumber,
                ifsc, bank_name AS bankName, payout_status AS payoutStatus,
                client_ref_id AS clientRefId, created_at AS createdAt
         FROM withdraw_requests
         WHERE user_id = :userId
         ORDER BY id DESC
         LIMIT 400`,
        { userId: user.id }
      );
      const usedWithdraw = new Set();

      const chrono = [...rows].reverse();
      const built = [];
      for (const r of chrono) {
        const ledgerType = r.type;
        let tab = 'All';
        if (ledgerType === 'win') tab = 'Win';
        else if (ledgerType === 'deposit' || ledgerType === 'adjust') tab = 'Add';
        else if (ledgerType === 'withdraw') tab = 'Withdraw';
        else if (ledgerType === 'bid') tab = 'Bid';

        const amt = money(r.amount);
        const signed =
          ledgerType === 'withdraw' || ledgerType === 'bid'
            ? -Math.abs(amt)
            : amt;
        const currentBalance = money(r.balanceAfter);
        const previousBalance = money(currentBalance - signed);
        const parsedBid = parseBidNote(r.note);
        const bid =
          ledgerType === 'bid' && r.refId
            ? bidsById[Number(r.refId)] || null
            : null;
        const wr =
          ledgerType === 'withdraw' ||
          String(r.refType || '') === 'withdraw_request'
            ? matchWithdraw(r, withdraws, usedWithdraw)
            : null;

        const details = [];
        let title = ledgerType;
        let badge = String(ledgerType || '').toUpperCase();
        let badgeTone = 'neutral';

        if (ledgerType === 'bid') {
          title = 'Bid Placed';
          badge = 'BID';
          badgeTone = 'bid';
          const sessionRaw = bid?.session || parsedBid?.session || '';
          details.push(
            { label: 'Market', value: bid?.marketName || parsedBid?.market || '—' },
            { label: 'Session', value: sessionLabel(sessionRaw) },
            {
              label: 'Game Type',
              value: bid?.gameName || parsedBid?.gameType || '—',
            },
            {
              label: 'Numbers',
              value: bid?.number || parsedBid?.numbers || '—',
            },
            { label: 'Status', value: 'debit' }
          );
        } else if (ledgerType === 'withdraw') {
          const rejected = String(wr?.status || '').toLowerCase() === 'rejected';
          title = rejected ? 'Request Reject' : 'Withdraw Request';
          badge = 'WITHDRAW';
          badgeTone = 'withdraw';
          const method = wr?.upiId ? 'UPI' : wr?.accountNumber ? 'Bank' : 'UPI';
          details.push({
            label: 'Amount',
            value: `Rs.${money(Math.abs(amt)).toLocaleString('en-IN', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}`,
          });
          details.push({ label: 'Method', value: method });
          if (wr?.upiId) {
            details.push({ label: 'UPI ID', value: wr.upiId });
            details.push({
              label: 'UPI Name',
              value: wr.accountName || user.name || '—',
            });
          } else if (wr?.accountNumber) {
            details.push({
              label: 'Account',
              value: wr.accountNumber,
            });
            details.push({
              label: 'Holder',
              value: wr.accountName || '—',
            });
            if (wr.ifsc) details.push({ label: 'IFSC', value: wr.ifsc });
          }
          details.push({
            label: 'Status',
            value: withdrawStatusLabel(wr?.status),
          });
          details.push({
            label: 'Type',
            value: wr?.clientRefId ? 'Auto' : 'Manual',
          });
        } else if (ledgerType === 'win') {
          title = 'Win Credit';
          badge = 'WIN';
          badgeTone = 'win';
          details.push({
            label: 'Amount',
            value: `Rs.${money(Math.abs(amt)).toLocaleString('en-IN', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}`,
          });
          if (r.note) details.push({ label: 'Note', value: r.note });
          details.push({ label: 'Status', value: 'credit' });
        } else if (
          ledgerType === 'adjust' &&
          String(r.refType || '') === 'withdraw_request'
        ) {
          title = 'Withdraw Refund';
          badge = 'ADD';
          badgeTone = 'add';
          tab = 'Add';
          details.push({
            label: 'Amount',
            value: `Rs.${money(Math.abs(amt)).toLocaleString('en-IN', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}`,
          });
          details.push({ label: 'Status', value: 'Refunded' });
          details.push({ label: 'Type', value: 'Manual' });
        } else {
          const isAdd =
            ledgerType === 'deposit' ||
            (ledgerType === 'adjust' && signed >= 0);
          title = isAdd ? 'Amount Added' : 'Admin Adjust';
          badge = isAdd ? 'ADD' : 'ADJUST';
          badgeTone = isAdd ? 'add' : 'neutral';
          details.push({
            label: 'Amount',
            value: `Rs.${money(Math.abs(amt)).toLocaleString('en-IN', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}`,
          });
          details.push({
            label: 'Method',
            value:
              ledgerType === 'adjust' || String(r.refType || '') === 'admin_adjust'
                ? 'Manual'
                : String(r.refType || '') === 'payment_order'
                  ? 'Gateway'
                  : 'UPI',
          });
          if (r.note) details.push({ label: 'Note', value: r.note });
          details.push({
            label: 'Status',
            value: signed >= 0 ? 'credit' : 'debit',
          });
          details.push({
            label: 'Type',
            value:
              ledgerType === 'adjust' || String(r.refType || '') === 'admin_adjust'
                ? 'Manual'
                : 'Auto',
          });
        }

        built.push({
          id: r.id,
          type: ledgerType,
          tab,
          amount: amt,
          signedAmount: signed,
          balanceAfter: currentBalance,
          previousBalance,
          currentBalance,
          note: r.note || '',
          refType: r.refType || null,
          refId: r.refId || null,
          createdAt: toIso(r.createdAt),
          title,
          badge,
          badgeTone,
          details,
        });
      }

      const items = built.reverse();
      const currentBal = money(user.balance);
      const oldest = items[items.length - 1];
      const openingBal = oldest ? money(oldest.previousBalance) : currentBal;

      res.json({
        ok: true,
        user: {
          id: user.id,
          name: user.name,
          phone: user.phone,
          loginId: user.loginId,
          status: user.status,
          balance: currentBal,
        },
        type,
        openingBal,
        currentBal,
        items,
        total: items.length,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Bid / Win History — filterable bid records with status
 */
router.get(
  '/win-history',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          marketId: z.string().optional(),
          gameType: z.string().optional(),
          session: z.enum(['all', 'open', 'close', 'both']).optional(),
          status: z
            .enum(['all', 'won', 'lost', 'pending', 'cancelled'])
            .optional(),
          searchUser: z.string().optional(),
          searchNumber: z.string().optional(),
          limit: z.string().optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const startSql = toMysqlDatetime(start);
      const endSql = toMysqlDatetime(end);
      const marketId = String(q.marketId || '').trim();
      const gameType = String(q.gameType || '').trim();
      const session = q.session === 'both' ? 'all' : q.session || 'all';
      const status = q.status || 'all';
      const searchUser = String(q.searchUser || '').trim();
      const searchNumber = String(q.searchNumber || '').trim();
      const limit = Math.min(Number(q.limit) || 300, 500);

      const params = { startSql, endSql, marketId, searchNumber };
      let userSql = '';
      let sessionSql = '';
      let statusSql = '';

      if (searchUser) {
        const matched = await query(
          `SELECT id FROM users
           WHERE role = 'player'
             AND (
               name LIKE CONCAT('%', :searchUser, '%')
               OR phone LIKE CONCAT('%', :searchUser, '%')
               OR login_id LIKE CONCAT('%', :searchUser, '%')
             )
           LIMIT 50`,
          { searchUser }
        );
        if (!matched.length) {
          const markets = await query(
            `SELECT id, name FROM markets WHERE is_active = 1
             ORDER BY sort_order, name`
          );
          return res.json({
            ok: true,
            date,
            total: 0,
            items: [],
            markets,
            gameTypes: BID_REPORT_TYPES,
            filters: {
              marketId,
              gameType,
              session,
              status,
              searchUser,
              searchNumber,
            },
          });
        }
        const keys = matched.map((u, i) => {
          const k = `whUid${i}`;
          params[k] = u.id;
          return `:${k}`;
        });
        userSql = `AND b.user_id IN (${keys.join(',')})`;
      }

      if (session === 'open') {
        sessionSql = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (session === 'close') {
        sessionSql = `AND b.session = 'close'`;
      }

      if (status !== 'all') {
        statusSql = `AND b.status = :status`;
        params.status = status;
      }

      const rows = await query(
        `SELECT
           b.id,
           b.user_id AS userId,
           u.name AS userName,
           u.phone AS userPhone,
           b.market_id AS marketId,
           b.market_name AS marketName,
           b.game_id AS gameId,
           b.game_name AS gameName,
           b.number_value AS number,
           b.points,
           COALESCE(b.win_amount, 0) AS winAmount,
           COALESCE(b.session, 'open') AS session,
           b.status,
           b.created_at AS createdAt
         FROM bids b
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.created_at >= :startSql
           AND b.created_at < :endSql
           AND (:marketId = '' OR b.market_id = :marketId)
           AND (:searchNumber = '' OR b.number_value LIKE CONCAT('%', :searchNumber, '%'))
           ${userSql}
           ${sessionSql}
           ${statusSql}
         ORDER BY b.id DESC
         LIMIT ${limit}`,
        params
      );

      const items = [];
      for (const r of rows) {
        const type = reportTypeForBid(r.gameId, r.gameName);
        if (gameType && type !== gameType) continue;
        items.push({
          id: r.id,
          userId: r.userId,
          userName: r.userName || '—',
          userPhone: r.userPhone || '',
          marketId: r.marketId,
          marketName: r.marketName,
          gameId: r.gameId,
          gameName: r.gameName,
          type,
          number: r.number,
          points: money(r.points),
          winAmount: money(r.winAmount),
          session: r.session === 'close' ? 'Close' : 'Open',
          status: r.status,
          createdAt: r.createdAt,
        });
      }

      const markets = await query(
        `SELECT id, name FROM markets WHERE is_active = 1
         ORDER BY sort_order, name`
      );

      res.json({
        ok: true,
        date,
        total: items.length,
        items,
        markets,
        gameTypes: BID_REPORT_TYPES,
        filters: {
          marketId,
          gameType,
          session,
          status,
          searchUser,
          searchNumber,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Play card — matka bids and wins by game type for one IST day.
 * Amount is points; the count in parentheses is the number of bids / winning bids.
 */
router.get(
  '/play-card',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          gameType: z.string().optional(),
          marketId: z.string().optional(),
          session: z.enum(['both', 'open', 'close', 'all']).optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const marketId = String(q.marketId || '').trim();
      const session = !q.session || q.session === 'all' ? 'both' : q.session;
      const gameType = String(q.gameType || '').trim();
      const typeFilter =
        gameType && gameType.toLowerCase() !== 'all' ? gameType : '';

      let sessionSql = '';
      if (session === 'open') {
        sessionSql = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (session === 'close') {
        sessionSql = `AND b.session = 'close'`;
      }

      const rows = await query(
        `SELECT b.game_id AS gameId,
                MAX(b.game_name) AS gameName,
                COUNT(*) AS bidCount,
                COALESCE(SUM(b.points), 0) AS bidAmount,
                COALESCE(SUM(CASE WHEN b.win_amount > 0 THEN 1 ELSE 0 END), 0) AS winCount,
                COALESCE(SUM(b.win_amount), 0) AS winAmount
         FROM bids b
         WHERE b.status <> 'cancelled'
           AND b.created_at >= :startSql
           AND b.created_at < :endSql
           AND b.market_id NOT LIKE 'starline-%'
           AND b.market_id NOT LIKE 'jackpot-%'
           AND (:marketId = '' OR b.market_id = :marketId)
           ${sessionSql}
         GROUP BY b.game_id`,
        {
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
          marketId,
        }
      );

      const buckets = new Map();
      for (const type of BID_REPORT_TYPES) {
        buckets.set(type, {
          type,
          bidAmount: 0,
          bidCount: 0,
          winAmount: 0,
          winCount: 0,
        });
      }
      for (const row of rows) {
        const type = reportTypeForBid(row.gameId, row.gameName);
        if (typeFilter && type !== typeFilter) continue;
        if (!buckets.has(type)) {
          buckets.set(type, {
            type,
            bidAmount: 0,
            bidCount: 0,
            winAmount: 0,
            winCount: 0,
          });
        }
        const bucket = buckets.get(type);
        bucket.bidAmount = money(bucket.bidAmount + money(row.bidAmount));
        bucket.bidCount += Number(row.bidCount || 0);
        bucket.winAmount = money(bucket.winAmount + money(row.winAmount));
        bucket.winCount += Number(row.winCount || 0);
      }

      const items = BID_REPORT_TYPES.map((type) => buckets.get(type));
      for (const [type, bucket] of buckets) {
        if (!BID_REPORT_TYPES.includes(type)) items.push(bucket);
      }
      const total = items.reduce(
        (sum, row) => ({
          bidAmount: money(sum.bidAmount + row.bidAmount),
          bidCount: sum.bidCount + row.bidCount,
          winAmount: money(sum.winAmount + row.winAmount),
          winCount: sum.winCount + row.winCount,
        }),
        { bidAmount: 0, bidCount: 0, winAmount: 0, winCount: 0 }
      );

      const markets = await query(
        `SELECT id, name FROM markets
         WHERE id NOT LIKE 'starline-%' AND id NOT LIKE 'jackpot-%'
         ORDER BY sort_order, name`
      );

      res.json({
        ok: true,
        date,
        session,
        gameType: typeFilter || 'all',
        marketId,
        items,
        total,
        markets,
        gameTypes: BID_REPORT_TYPES,
      });
    } catch (err) {
      next(err);
    }
  }
);

const ADD_MONEY_TYPES = [
  'all',
  'upi',
  'gateway',
  'nxt',
  'primepay',
  'zakopay',
  'imb',
  'tpipay',
  'webit',
  'manually',
];

const GATEWAY_CHANNELS = ['nxt', 'primepay', 'zakopay', 'imb', 'tpipay', 'webit'];

function addMoneyChannel(row) {
  const ref = String(row.refType || '').toLowerCase();
  const note = String(row.note || '').toLowerCase();
  if (row.type === 'adjust') return 'manually';
  if (ref === 'upi' || ref === 'upi_deposit') return 'upi';
  if (ref === 'payment_order' || note.includes('imb')) return 'imb';
  if (note.includes('nxt')) return 'nxt';
  if (note.includes('primexpay') || note.includes('primepay')) return 'primepay';
  if (note.includes('zakopay')) return 'zakopay';
  if (note.includes('tpipay')) return 'tpipay';
  if (note.includes('webit')) return 'webit';
  if (row.type === 'deposit') return 'imb';
  return 'manually';
}

function emptyAddSummary() {
  return {
    upi: 0,
    manually: 0,
    gateway: 0,
    gatewayManually: 0,
    gateways: {
      nxt: 0,
      primepay: 0,
      zakopay: 0,
      imb: 0,
      tpipay: 0,
      webit: 0,
    },
    total: 0,
  };
}

/**
 * Credits added to wallets on an IST day.
 * Gateway = IMB payment orders. Manually = admin credit.
 * Welcome bonus is excluded; it stays on the bonus card.
 */
router.get(
  '/add-money',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          type: z.string().optional(),
          mobile: z.string().optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const type = ADD_MONEY_TYPES.includes(String(q.type || 'all'))
        ? String(q.type || 'all')
        : 'all';
      const mobile = String(q.mobile || '').replace(/\D/g, '').slice(0, 15);

      const rows = await query(
        `SELECT l.id, l.user_id AS userId, u.name, u.phone,
                l.type, l.amount, l.balance_after AS balanceAfter,
                l.note, l.ref_type AS refType, l.ref_id AS refId,
                l.created_at AS createdAt
         FROM wallet_ledger l
         JOIN users u ON u.id = l.user_id
         WHERE l.created_at >= :startSql
           AND l.created_at < :endSql
           AND ${ADD_FUND_SQL}
           AND (:mobile = '' OR u.phone LIKE CONCAT('%', :mobile, '%'))
         ORDER BY l.id DESC
         LIMIT 400`,
        {
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
          mobile,
        }
      );

      const summary = emptyAddSummary();
      const classified = rows.map((row) => {
        const amount = money(row.amount);
        const channel = addMoneyChannel(row);
        if (channel === 'upi') summary.upi = money(summary.upi + amount);
        else if (channel === 'manually') {
          summary.manually = money(summary.manually + amount);
        } else if (GATEWAY_CHANNELS.includes(channel)) {
          summary.gateways[channel] = money(summary.gateways[channel] + amount);
          summary.gateway = money(summary.gateway + amount);
        }
        return {
          id: row.id,
          userId: row.userId,
          name: row.name || 'User',
          phone: row.phone || '',
          amount,
          balanceAfter: money(row.balanceAfter),
          note: row.note || '',
          channel,
          createdAt: row.createdAt,
        };
      });

      summary.total = money(
        summary.upi + summary.manually + summary.gateway + summary.gatewayManually
      );

      const items =
        type === 'all'
          ? classified
          : type === 'gateway'
            ? classified.filter((row) => GATEWAY_CHANNELS.includes(row.channel))
            : classified.filter((row) => row.channel === type);

      res.json({
        ok: true,
        date,
        type,
        mobile,
        records: items.length,
        summary,
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

const WITHDRAW_TYPES = [
  'all',
  'auto',
  'manual',
  'nxt',
  'primepay',
  'zakopay',
  'imb',
  'tpipay',
];

function withdrawChannel(row) {
  const payout = String(row.payoutStatus || '');
  if (payout.toLowerCase() === 'manual') return 'manual';
  const note = `${row.note || ''} ${row.bankName || ''}`.toLowerCase();
  if (note.includes('nxt')) return 'nxt';
  if (note.includes('primexpay') || note.includes('primepay')) return 'primepay';
  if (note.includes('zakopay')) return 'zakopay';
  if (note.includes('tpipay')) return 'tpipay';
  return 'imb';
}

/**
 * Approved / paid withdrawals for an IST day.
 * Manual = Accept With Bank. Auto = gateway payout. Live gateway is IMB.
 */
router.get(
  '/withdraw-money',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          type: z.string().optional(),
          mobile: z.string().optional(),
        })
        .parse(req.query);

      const date = (q.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const type = WITHDRAW_TYPES.includes(String(q.type || 'all'))
        ? String(q.type || 'all')
        : 'all';
      const mobile = String(q.mobile || '').replace(/\D/g, '').slice(0, 15);

      const rows = await query(
        `SELECT w.id, w.user_id AS userId, u.name, u.phone, w.amount, w.status,
                w.note, w.payout_status AS payoutStatus, w.payout_txn_id AS payoutTxnId,
                w.bank_name AS bankName, w.upi_id AS upiId,
                w.account_name AS accountName, w.created_at AS createdAt
         FROM withdraw_requests w
         JOIN users u ON u.id = w.user_id
         WHERE w.status IN ('approved', 'paid')
           AND w.created_at >= :startSql
           AND w.created_at < :endSql
           AND (:mobile = '' OR u.phone LIKE CONCAT('%', :mobile, '%'))
         ORDER BY w.id DESC
         LIMIT 400`,
        {
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
          mobile,
        }
      );

      const summary = {
        approved: 0,
        approvedCount: 0,
        auto: 0,
        autoCount: 0,
        manual: 0,
        manualCount: 0,
        gateways: { nxt: 0, primepay: 0, zakopay: 0, imb: 0, tpipay: 0 },
      };

      const classified = rows.map((row) => {
        const amount = money(row.amount);
        const channel = withdrawChannel(row);
        const mode = channel === 'manual' ? 'manual' : 'auto';
        summary.approved = money(summary.approved + amount);
        summary.approvedCount += 1;
        if (mode === 'manual') {
          summary.manual = money(summary.manual + amount);
          summary.manualCount += 1;
        } else {
          summary.auto = money(summary.auto + amount);
          summary.autoCount += 1;
          if (summary.gateways[channel] != null) {
            summary.gateways[channel] = money(summary.gateways[channel] + amount);
          }
        }
        return {
          id: row.id,
          userId: row.userId,
          name: row.name || 'User',
          phone: row.phone || '',
          amount,
          status: row.status,
          mode,
          channel,
          note: row.note || '',
          upiId: row.upiId || null,
          accountName: row.accountName || null,
          bankName: row.bankName || null,
          payoutTxnId: row.payoutTxnId || null,
          createdAt: row.createdAt,
        };
      });

      const items = classified.filter((row) => {
        if (type === 'all') return true;
        if (type === 'auto') return row.mode === 'auto';
        if (type === 'manual') return row.mode === 'manual';
        return row.channel === type;
      });

      res.json({
        ok: true,
        date,
        type,
        mobile,
        status: 'approved',
        records: items.length,
        summary,
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

/** Rejected withdraw requests for an IST day. Amount was refunded to the wallet. */
router.get(
  '/rejected-money',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const date = String(req.query.date || istDateString()).slice(0, 10);
      const { start, end } = istDayBounds(date);
      const rows = await query(
        `SELECT w.id, w.user_id AS userId, u.name, u.phone, w.amount,
                w.note, w.upi_id AS upiId, w.account_name AS accountName,
                w.bank_name AS bankName, w.created_at AS createdAt
         FROM withdraw_requests w
         JOIN users u ON u.id = w.user_id
         WHERE w.status = 'rejected'
           AND w.created_at >= :startSql
           AND w.created_at < :endSql
         ORDER BY w.id DESC
         LIMIT 400`,
        {
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
        }
      );
      const items = rows.map((row) => ({
        id: row.id,
        userId: row.userId,
        name: row.name || 'User',
        phone: row.phone || '',
        amount: money(row.amount),
        note: row.note || '',
        upiId: row.upiId || null,
        accountName: row.accountName || null,
        bankName: row.bankName || null,
        createdAt: row.createdAt,
      }));
      const total = items.reduce((sum, row) => money(sum + row.amount), 0);
      res.json({ ok: true, date, total, records: items.length, items });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * One user's bids for a market/day, grouped for the User Bid Update screen.
 * All filters are required. Pending bids can be edited; points adjust the wallet.
 */
router.get(
  '/user-bid-update',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().min(10),
          gameType: z.string().min(1),
          marketId: z.string().min(1),
          session: z.enum(['both', 'open', 'close']),
          phone: z.string().min(10),
        })
        .parse(req.query);

      const date = q.date.slice(0, 10);
      const digits = q.phone.replace(/\D/g, '').slice(-10);
      if (digits.length !== 10) {
        return res.status(400).json({
          ok: false,
          error: 'INVALID_PHONE',
          message: 'Enter a 10-digit mobile number',
        });
      }

      const users = await query(
        `SELECT id, name, phone
         FROM users
         WHERE role = 'player'
           AND RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), 10) = :digits
         ORDER BY id ASC
         LIMIT 1`,
        { digits }
      );
      const player = users[0];
      if (!player) {
        return res.status(404).json({
          ok: false,
          error: 'USER_NOT_FOUND',
          message: 'No user found for this mobile number',
        });
      }

      const { start, end } = istDayBounds(date);
      let sessionSql = '';
      if (q.session === 'open') {
        sessionSql = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (q.session === 'close') {
        sessionSql = `AND b.session = 'close'`;
      }

      const rows = await query(
        `SELECT b.id, b.game_id AS gameId, b.game_name AS gameName,
                b.number_value AS number, b.points, b.session, b.status,
                b.created_at AS createdAt
         FROM bids b
         WHERE b.user_id = :userId
           AND b.market_id = :marketId
           AND b.status <> 'cancelled'
           AND b.created_at >= :startSql
           AND b.created_at < :endSql
           ${sessionSql}
         ORDER BY b.id ASC`,
        {
          userId: player.id,
          marketId: q.marketId,
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
        }
      );

      const buckets = new Map(
        BID_REPORT_TYPES.map((type) => [type, []])
      );
      for (const row of rows) {
        const type = reportTypeForBid(row.gameId, row.gameName);
        if (!buckets.has(type)) buckets.set(type, []);
        buckets.get(type).push({
          id: Number(row.id),
          gameId: row.gameId,
          gameName: row.gameName,
          number: row.number,
          points: money(row.points),
          session: row.session === 'close' ? 'close' : 'open',
          status: row.status,
          createdAt: row.createdAt,
        });
      }

      const groups = [...buckets.entries()].map(([type, bids]) => ({
        type,
        bids,
      }));

      res.json({
        ok: true,
        date,
        gameType: q.gameType,
        user: {
          id: player.id,
          name: player.name,
          phone: player.phone,
        },
        groups,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/user-bid-update/:id',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const body = z
        .object({
          number: z.string().min(1).max(32),
          points: z.number().positive().max(100000),
        })
        .parse(req.body);
      const number = body.number.trim();
      const points = Math.round(body.points * 100) / 100;

      const updated = await withTransaction(async (conn) => {
        const [rows] = await conn.execute(
          `SELECT id, user_id AS userId, points, status,
                  market_id AS marketId, market_name AS marketName,
                  game_name AS gameName, number_value AS number,
                  session, created_at AS createdAt
           FROM bids WHERE id = ? LIMIT 1 FOR UPDATE`,
          [id]
        );
        const bid = rows[0];
        if (!bid) {
          const err = new Error('Bid not found');
          err.status = 404;
          throw err;
        }
        if (bid.status !== 'pending') {
          const err = new Error('Only pending bids can be updated');
          err.status = 400;
          throw err;
        }
        const oldPoints = Number(bid.points);
        const delta = Math.round((points - oldPoints) * 100) / 100;
        const [wallets] = await conn.execute(
          `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
          [bid.userId]
        );
        if (!wallets[0]) {
          const err = new Error('Wallet not found');
          err.status = 400;
          throw err;
        }
        let balance = Number(wallets[0].balance);
        if (delta > 0 && balance + 0.001 < delta) {
          const err = new Error('Insufficient wallet balance');
          err.status = 400;
          throw err;
        }
        if (delta !== 0) {
          balance = Math.round((balance - delta) * 100) / 100;
          await conn.execute(
            `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
            [balance, bid.userId]
          );
        }
        await conn.execute(
          `UPDATE bids SET number_value = ?, points = ? WHERE id = ?`,
          [number, points, id]
        );
        await syncBidLedgerAfterUpdate(conn, id);
        const [freshWallet] = await conn.execute(
          `SELECT balance FROM wallets WHERE user_id = ? LIMIT 1`,
          [bid.userId]
        );
        return {
          userId: Number(bid.userId),
          id,
          number,
          points,
          balance: Number(freshWallet[0]?.balance ?? balance),
        };
      });

      await cache.del(`wallet:${updated.userId}`);
      res.json({ ok: true, bid: updated });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Game Cancel — list pending matka bids for a day, cancel selected (refund wallet),
 * and history of cancelled bids.
 */
router.get(
  '/game-cancel',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          marketId: z.string().optional(),
          session: z.enum(['both', 'open', 'close', 'all']).optional(),
          search: z.string().optional(),
        })
        .parse(req.query);

      const date = String(q.date || istDateString()).slice(0, 10);
      const marketId = String(q.marketId || '').trim();
      const session = q.session === 'all' ? 'both' : q.session || 'both';
      const search = String(q.search || '').trim();
      const { start, end } = istDayBounds(date);

      let sessionSql = '';
      if (session === 'open') {
        sessionSql = `AND (b.session = 'open' OR b.session IS NULL)`;
      } else if (session === 'close') {
        sessionSql = `AND b.session = 'close'`;
      }

      const params = {
        startSql: toMysqlDatetime(start),
        endSql: toMysqlDatetime(end),
        marketId,
        search,
      };

      const rows = await query(
        `SELECT b.id, b.user_id AS userId, u.name AS userName, u.phone,
                b.market_id AS marketId, b.market_name AS marketName,
                b.game_id AS gameId, b.game_name AS gameName,
                b.number_value AS number, b.points, b.session, b.status,
                b.created_at AS createdAt
         FROM bids b
         INNER JOIN users u ON u.id = b.user_id
         WHERE b.status = 'pending'
           AND b.market_id NOT LIKE 'starline-%'
           AND b.market_id NOT LIKE 'jackpot-%'
           AND b.created_at >= :startSql
           AND b.created_at < :endSql
           AND (:marketId = '' OR b.market_id = :marketId)
           AND (
             :search = ''
             OR u.name LIKE CONCAT('%', :search, '%')
             OR u.phone LIKE CONCAT('%', :search, '%')
             OR u.login_id LIKE CONCAT('%', :search, '%')
           )
           ${sessionSql}
         ORDER BY b.id DESC
         LIMIT 500`,
        params
      );

      const markets = await query(
        `SELECT id, name FROM markets
         WHERE id NOT LIKE 'starline-%'
           AND id NOT LIKE 'jackpot-%'
         ORDER BY sort_order ASC, name ASC`
      );

      const items = (rows || []).map((row) => ({
        id: Number(row.id),
        userId: Number(row.userId),
        userName: row.userName || 'User',
        phone: row.phone || '',
        marketId: row.marketId,
        marketName: row.marketName,
        gameId: row.gameId,
        gameName: row.gameName,
        number: row.number,
        points: money(row.points),
        session: row.session === 'close' ? 'close' : 'open',
        status: row.status,
        createdAt: row.createdAt,
      }));

      res.json({
        ok: true,
        date,
        filters: { marketId, session, search },
        markets: (markets || []).map((m) => ({ id: m.id, name: m.name })),
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/game-cancel',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          ids: z.array(z.number().int().positive()).min(1).max(200),
        })
        .parse(req.body);

      const ids = [...new Set(body.ids.map(Number))];
      const result = await withTransaction(async (conn) => {
        const placeholders = ids.map(() => '?').join(',');
        const [rows] = await conn.execute(
          `SELECT id, user_id AS userId, points, status
           FROM bids
           WHERE id IN (${placeholders})
           FOR UPDATE`,
          ids
        );
        let cancelled = 0;
        let refunded = 0;
        const touchedUsers = new Set();

        for (const bid of rows || []) {
          if (bid.status !== 'pending') continue;
          const points = Number(bid.points || 0);
          const [wallets] = await conn.execute(
            `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
            [bid.userId]
          );
          if (!wallets[0]) {
            await conn.execute(
              `INSERT INTO wallets (user_id, balance) VALUES (?, 0)`,
              [bid.userId]
            );
          }
          const [again] = await conn.execute(
            `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
            [bid.userId]
          );
          const balance = Math.round((Number(again[0].balance) + points) * 100) / 100;
          await conn.execute(
            `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
            [balance, bid.userId]
          );
          await conn.execute(
            `INSERT INTO wallet_ledger
              (user_id, type, amount, balance_after, note, ref_type, ref_id)
             VALUES (?, 'adjust', ?, ?, ?, 'game_cancel', ?)`,
            [
              bid.userId,
              points,
              balance,
              `Game cancel refund #${bid.id}`,
              String(bid.id),
            ]
          );
          const [upd] = await conn.execute(
            `UPDATE bids SET status = 'cancelled' WHERE id = ? AND status = 'pending'`,
            [bid.id]
          );
          if (upd.affectedRows) {
            cancelled += 1;
            refunded += points;
            touchedUsers.add(Number(bid.userId));
          }
        }

        return {
          cancelled,
          refunded: money(refunded),
          userIds: [...touchedUsers],
        };
      });

      for (const userId of result.userIds) {
        await cache.del(`wallet:${userId}`);
      }

      res.json({
        ok: true,
        cancelled: result.cancelled,
        refunded: result.refunded,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/game-cancel/history',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const q = z
        .object({
          date: z.string().optional(),
          search: z.string().optional(),
        })
        .parse(req.query);
      const date = String(q.date || istDateString()).slice(0, 10);
      const search = String(q.search || '').trim();
      const { start, end } = istDayBounds(date);

      const rows = await query(
        `SELECT b.id, b.user_id AS userId, u.name AS userName, u.phone,
                b.market_name AS marketName, b.game_name AS gameName,
                b.number_value AS number, b.points, b.session,
                b.created_at AS createdAt
         FROM bids b
         INNER JOIN users u ON u.id = b.user_id
         WHERE b.status = 'cancelled'
           AND b.created_at >= :startSql
           AND b.created_at < :endSql
           AND (
             :search = ''
             OR u.name LIKE CONCAT('%', :search, '%')
             OR u.phone LIKE CONCAT('%', :search, '%')
           )
         ORDER BY b.id DESC
         LIMIT 500`,
        {
          startSql: toMysqlDatetime(start),
          endSql: toMysqlDatetime(end),
          search,
        }
      );

      const items = (rows || []).map((row) => ({
        id: Number(row.id),
        userId: Number(row.userId),
        userName: row.userName || 'User',
        phone: row.phone || '',
        marketName: row.marketName,
        gameName: row.gameName,
        number: row.number,
        points: money(row.points),
        session: row.session === 'close' ? 'close' : 'open',
        createdAt: row.createdAt,
      }));

      res.json({ ok: true, date, items });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Wallet Amount destination — user registration + play-active stats.
 * date: day badge / play active for that IST day
 * month+year: month registration count
 */
router.get(
  '/wallet-users',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const today = istDateString();
      const date = String(req.query.date || today).slice(0, 10);
      let year = Number(req.query.year) || Number(date.slice(0, 4));
      let month = Number(req.query.month) || Number(date.slice(5, 7));
      if (!Number.isFinite(year) || year < 2000 || year > 2100) {
        year = Number(today.slice(0, 4));
      }
      if (!Number.isFinite(month) || month < 1 || month > 12) {
        month = Number(today.slice(5, 7));
      }

      const dayBounds = istDayBounds(date);
      const yesterday = new Date(dayBounds.start.getTime() - 24 * 60 * 60 * 1000);
      const yesterdayStr = istDateString(yesterday);
      const yBounds = istDayBounds(yesterdayStr);

      // Current IST week: Monday 00:00 → next Monday
      const todayBounds = istDayBounds(today);
      const [ty, tm, td] = today.split('-').map(Number);
      const istWeekday = new Date(Date.UTC(ty, tm - 1, td, 6, 30)).getUTCDay(); // IST noon
      const weekday = (istWeekday + 6) % 7; // Mon=0 … Sun=6
      const weekStart = new Date(
        todayBounds.start.getTime() - weekday * 24 * 60 * 60 * 1000
      );
      const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);

      const monthPad = String(month).padStart(2, '0');
      const monthStart = new Date(`${year}-${monthPad}-01T00:00:00+05:30`);
      const nextMonth =
        month === 12
          ? new Date(`${year + 1}-01-01T00:00:00+05:30`)
          : new Date(
              `${year}-${String(month + 1).padStart(2, '0')}-01T00:00:00+05:30`
            );

      const [
        totalRows,
        todayRows,
        yesterdayRows,
        weekRows,
        dayRegRows,
        monthRegRows,
        playActiveRows,
        walletRows,
      ] = await Promise.all([
        query(
          `SELECT COUNT(*) AS total FROM users WHERE role = 'player'`
        ),
        query(
          `SELECT COUNT(*) AS total FROM users
           WHERE role = 'player'
             AND created_at >= :start AND created_at < :end`,
          {
            start: toMysqlDatetime(todayBounds.start),
            end: toMysqlDatetime(todayBounds.end),
          }
        ),
        query(
          `SELECT COUNT(*) AS total FROM users
           WHERE role = 'player'
             AND created_at >= :start AND created_at < :end`,
          {
            start: toMysqlDatetime(yBounds.start),
            end: toMysqlDatetime(yBounds.end),
          }
        ),
        query(
          `SELECT COUNT(*) AS total FROM users
           WHERE role = 'player'
             AND created_at >= :start AND created_at < :end`,
          {
            start: toMysqlDatetime(weekStart),
            end: toMysqlDatetime(weekEnd),
          }
        ),
        query(
          `SELECT COUNT(*) AS total FROM users
           WHERE role = 'player'
             AND created_at >= :start AND created_at < :end`,
          {
            start: toMysqlDatetime(dayBounds.start),
            end: toMysqlDatetime(dayBounds.end),
          }
        ),
        query(
          `SELECT COUNT(*) AS total FROM users
           WHERE role = 'player'
             AND created_at >= :start AND created_at < :end`,
          {
            start: toMysqlDatetime(monthStart),
            end: toMysqlDatetime(nextMonth),
          }
        ),
        query(
          `SELECT COUNT(DISTINCT b.user_id) AS total
           FROM bids b
           INNER JOIN users u ON u.id = b.user_id AND u.role = 'player'
           WHERE b.status <> 'cancelled'
             AND b.created_at >= :start AND b.created_at < :end`,
          {
            start: toMysqlDatetime(dayBounds.start),
            end: toMysqlDatetime(dayBounds.end),
          }
        ),
        query(
          `SELECT COALESCE(SUM(w.balance), 0) AS total
           FROM wallets w
           INNER JOIN users u ON u.id = w.user_id AND u.role = 'player'`
        ),
      ]);

      const totalUsers = Number(totalRows[0]?.total || 0);
      const playActive = Number(playActiveRows[0]?.total || 0);
      const playInactive = Math.max(0, totalUsers - playActive);

      res.json({
        ok: true,
        date,
        month,
        year,
        totalUsers,
        todayRegister: Number(todayRows[0]?.total || 0),
        yesterdayRegister: Number(yesterdayRows[0]?.total || 0),
        currentWeek: Number(weekRows[0]?.total || 0),
        dayRegister: Number(dayRegRows[0]?.total || 0),
        monthRegister: Number(monthRegRows[0]?.total || 0),
        playActive,
        playInactive,
        totalWallet: money(walletRows[0]?.total),
      });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
