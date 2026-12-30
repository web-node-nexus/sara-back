const express = require('express');
const { query } = require('../../config/db');
const { requireAuth } = require('../../middleware/auth');
const cache = require('../../config/redis');
const {
  marketGameDateString,
  marketGameDateForMarket,
  marketBidDateForMarket,
  istWeekdayKey,
} = require('../../utils/istDate');
const { parseMatkaResult } = require('../../utils/matkaResult');
const { isListedMarket } = require('../../utils/listedMarkets');
const { getPublicChart } = require('../../services/marketCharts');

const router = express.Router();

const GAMES = [
  { id: 'single-digit', name: 'Single Digit', icon: 'single-digit', tint: '#22C55E' },
  { id: 'single-digit-bulk', name: 'Single Digit Bulk', icon: 'bulk', tint: '#FF3B30' },
  { id: 'jodi', name: 'Jodi', icon: 'jodi', tint: '#5B6CFF' },
  { id: 'jodi-bulk', name: 'Jodi Bulk', icon: 'bulk', tint: '#1A237E' },
  { id: 'single-pana', name: 'Single Pana', icon: 'single-pana', tint: '#FF9F0A' },
  { id: 'single-pana-bulk', name: 'Single Pana Bulk', icon: 'bulk', tint: '#BF5AF2' },
  { id: 'double-pana', name: 'Double Pana', icon: 'double-pana', tint: '#A2845E' },
  { id: 'double-pana-bulk', name: 'Double Pana Bulk', icon: 'bulk', tint: '#8E8E93' },
  { id: 'triple-pana', name: 'Triple Pana', icon: 'triple-pana', tint: '#7D4CDB' },
  { id: 'full-sangam', name: 'Full Sangam', icon: 'full-sangam', tint: '#FF6B00' },
  // Display names follow the client's convention; ids keep the settlement format.
  { id: 'half-sangam-b', name: 'Half Sangam (A)', icon: 'half-sangam', tint: '#E040FB' },
  { id: 'half-sangam-a', name: 'Half Sangam (B)', icon: 'half-sangam', tint: '#FF3B30' },
  { id: 'pana-family', name: 'Pana Family', icon: 'pana-family', tint: '#32D0E0' },
  { id: 'sp-dp-tp', name: 'SP DP TP', icon: 'triple-pana', tint: '#2BBBAD' },
  { id: 'two-digit-pana', name: 'Two Digit Pana', icon: 'two-digit-pana', tint: '#C6E000' },
  { id: 'sp-motor', name: 'SP MOTER', icon: 'bulk', tint: '#C44DFF' },
  { id: 'dp-motor', name: 'DP MOTER', icon: 'bulk', tint: '#34C759' },
  { id: 'jodi-family', name: 'Jodi Family', icon: 'jodi', tint: '#32ADE6' },
  { id: 'red-jodi', name: 'Red Jodi', icon: 'jodi', tint: '#FF2D55' },
  { id: 'odd-even', name: 'Odd Even', icon: 'single-digit', tint: '#30D5C8' },
  { id: 'sp-common', name: 'SP Common', icon: 'single-pana', tint: '#BF5AF2' },
  { id: 'dp-common', name: 'DP Common', icon: 'double-pana', tint: '#34C759' },
  { id: 'cycle-jodi', name: 'Cycle Jodi', icon: 'jodi', tint: '#5856D6' },
  { id: 'digit-based-jodi', name: 'Digit Based Jodi', icon: 'jodi', tint: '#A2845E' },
];

function formatAmPm(timeStr) {
  const [h, m] = String(timeStr).split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hr = ((h + 11) % 12) + 1;
  return `${String(hr).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}

function playsToday(playDays, dayKey) {
  if (playDays == null || String(playDays).trim() === '') return true;
  const parts = String(playDays)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.includes(dayKey);
}

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const serverNowMs = Date.now();
    const cached = await cache.get('markets:v3');
    if (cached) {
      return res.json({ ok: true, items: cached, cached: true, serverNowMs });
    }

    // Only admin/seed markets. Scrape fills results when the name matches.
    const rows = await query(
      `SELECT id, name, open_time AS openTimeRaw, close_time AS closeTimeRaw,
              is_active AS isActive, sort_order AS sortOrder, source,
              play_days AS playDays,
              result, result_updated_at AS resultUpdatedAt, scrape_timing AS scrapeTiming
       FROM markets
       WHERE is_active = 1
         AND source IN ('admin', 'seed')
       ORDER BY open_time IS NULL, open_time ASC, name ASC
       LIMIT 400`
    );

    const dailyRows = await query(
      `SELECT market_id AS marketId, result,
              DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate
       FROM market_daily
       WHERE result_declared = 1
         AND result_date >= :fromDate`,
      { fromDate: require('../../utils/istDate').shiftIstDate(marketGameDateString(), -1) }
    );
    const dailyByKey = new Map(
      (dailyRows || []).map((d) => [`${d.marketId}|${d.resultDate}`, d.result])
    );

    // Keep a market listed while its result is still shown or its bid day is open.
    const items = rows
      .filter(
        (r) =>
          playsToday(
            r.playDays,
            istWeekdayKey(marketGameDateForMarket(r.openTimeRaw, r.closeTimeRaw))
          ) ||
          playsToday(
            r.playDays,
            istWeekdayKey(marketBidDateForMarket(r.openTimeRaw, r.closeTimeRaw))
          )
      )
      .map((r, index) => {
        const gameDate = marketGameDateForMarket(r.openTimeRaw, r.closeTimeRaw);
        const bidDate = marketBidDateForMarket(r.openTimeRaw, r.closeTimeRaw);
        const dailyResult = dailyByKey.get(`${r.id}|${gameDate}`) || null;
        // hasOpen/hasClose lock bidding, so they follow the bid day. Between
        // 12 AM and 2 AM the shown result is yesterday's and must not lock.
        const parsed = parseMatkaResult(
          gameDate === bidDate
            ? dailyResult || r.result
            : dailyByKey.get(`${r.id}|${bidDate}`) || null
        );
        return {
          id: r.id,
          name: r.name,
          openTime: formatAmPm(r.openTimeRaw),
          closeTime: formatAmPm(r.closeTimeRaw),
          openTimeRaw: String(r.openTimeRaw || '').slice(0, 8),
          closeTimeRaw: String(r.closeTimeRaw || '').slice(0, 8),
          result: dailyResult || r.result || null,
          resultUpdatedAt: r.resultUpdatedAt || null,
          scrapeTiming: r.scrapeTiming || null,
          source: r.source || 'scrape',
          status: 'live',
          index: index + 1,
          isActive: !!r.isActive,
          gameDate,
          bidDate,
          hasOpen: parsed.hasOpen,
          hasClose: parsed.hasClose,
        };
      });

    await cache.set('markets:v3', items, 90);
    res.json({ ok: true, items, serverNowMs });
  } catch (err) {
    next(err);
  }
});

/** Declared results for a date (user home / charts). Saved in market_daily. */
router.get('/results', requireAuth, async (req, res, next) => {
  try {
    const date = String(req.query.date || marketGameDateString()).slice(0, 10);
    const marketId = String(req.query.marketId || '').trim();
    const params = { date };
    let where = 'md.result_date = :date AND md.result_declared = 1';
    if (marketId) {
      where += ' AND md.market_id = :marketId';
      params.marketId = marketId;
    }
    const rows = await query(
      `SELECT md.market_id AS id, md.market_name AS name, md.result,
              md.result_date AS resultDate,
              md.open_time AS openTime, md.close_time AS closeTime,
              md.result_updated_at AS resultUpdatedAt,
              m.source
       FROM market_daily md
       LEFT JOIN markets m ON m.id = md.market_id
       WHERE ${where}
         AND (
           md.market_id LIKE 'starline-%'
           OR md.market_id LIKE 'jackpot-%'
           OR m.source IN ('admin', 'seed')
         )
       ORDER BY COALESCE(md.open_time, m.open_time) IS NULL,
                COALESCE(md.open_time, m.open_time), md.market_name`,
      params
    );
    res.json({ ok: true, date, items: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/results', requireAuth, async (req, res, next) => {
  try {
    const marketId = String(req.params.id);
    const markets = await query(
      `SELECT id, source FROM markets WHERE id = :id LIMIT 1`,
      { id: marketId }
    );
    if (!isListedMarket(markets[0])) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }

    // Old apps request 400; charts need years of panel history.
    const requested = Number(req.query.limit) || 0;
    const limit = requested > 0 && requested < 400 ? requested : 5000;
    const rows = await getPublicChart(marketId, limit);
    res.json({ ok: true, marketId, items: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/games', requireAuth, async (req, res, next) => {
  try {
    const markets = await query(
      `SELECT id, name FROM markets
       WHERE id = :id AND is_active = 1
         AND (
           id LIKE 'starline-%'
           OR id LIKE 'jackpot-%'
           OR source IN ('admin', 'seed')
         )
       LIMIT 1`,
      { id: req.params.id }
    );
    if (!markets[0]) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    res.json({
      ok: true,
      market: markets[0],
      games: GAMES.map((g) => ({ ...g, hint: '' })),
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
