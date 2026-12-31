/**
 * Public website APIs for the Next.js marketing site.
 * Read-only. No auth. Only listed admin/seed markets and active slots.
 */
const express = require('express');
const { query } = require('../../config/db');
const {
  marketGameDateString,
  marketGameDateForMarket,
  marketBidDateForMarket,
  istWeekdayKey,
  shiftIstDate,
} = require('../../utils/istDate');
const { parseMatkaResult } = require('../../utils/matkaResult');
const { isListedMarket, normalizeMarketName } = require('../../utils/listedMarkets');
const { getPublicChart } = require('../../services/marketCharts');
const { getAppSettings, supportPublicConfig } = require('../../services/appSettings');
const { listAllRates, publicByKind } = require('../../services/gameRates');
const { todayStrIST, nowMinutesIST } = require('../../utils/istTime');
const { isDummyStarlineResult } = require('../../jobs/starlineResults');
const {
  parseCloseMinutes,
  isSlotResultDue,
  isJackpotDeclaredResult,
} = require('../../utils/slotTime');

const router = express.Router();

function formatAmPm(timeStr) {
  const [h, m] = String(timeStr || '').split(':').map(Number);
  if (!Number.isFinite(h)) return '';
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hr = ((h + 11) % 12) + 1;
  return `${String(hr).padStart(2, '0')}:${String(m || 0).padStart(2, '0')} ${ampm}`;
}

function playsToday(playDays, dayKey) {
  if (playDays == null || String(playDays).trim() === '') return true;
  return String(playDays)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(dayKey);
}

function slugify(value) {
  return normalizeMarketName(value).replace(/\s+/g, '-');
}

function timeSlug(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function formatMarketResult(raw) {
  const value = String(raw || '').replace(/\s+/g, '');
  if (!value) return '***-**-***';
  const partial = value.match(/^(\d{3})[-–](\d{1,2})\*?(?:[-–]\**)?$/);
  if (partial) return `${partial[1]}-${partial[2].padEnd(2, '*')}-***`;
  return value;
}

function panaFromStarline(result) {
  const m = String(result || '').trim().match(/^(\d{3})\s*[-–]\s*\d$/);
  return m ? m[1] : null;
}

async function loadListedMarkets() {
  const rows = await query(
    `SELECT id, name, open_time AS openTimeRaw, close_time AS closeTimeRaw,
            is_active AS isActive, sort_order AS sortOrder, source,
            play_days AS playDays, result
     FROM markets
     WHERE is_active = 1
       AND source IN ('admin', 'seed')
       AND id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'
     ORDER BY open_time IS NULL, open_time ASC, name ASC
     LIMIT 400`
  );

  const dailyRows = await query(
    `SELECT market_id AS marketId, result,
            DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate
     FROM market_daily
     WHERE result_declared = 1
       AND result_date >= :fromDate`,
    { fromDate: shiftIstDate(marketGameDateString(), -1) }
  );
  const dailyByKey = new Map(
    (dailyRows || []).map((d) => [`${d.marketId}|${d.resultDate}`, d.result])
  );

  return (rows || [])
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
    .map((r) => {
      const gameDate = marketGameDateForMarket(r.openTimeRaw, r.closeTimeRaw);
      const dailyResult = dailyByKey.get(`${r.id}|${gameDate}`) || r.result || null;
      const parsed = parseMatkaResult(dailyResult || '');
      const openMins = timeToMinutes(r.openTimeRaw);
      const closeMins = timeToMinutes(r.closeTimeRaw);
      const nowMins = nowMinutesIST();
      let status = 'open';
      if (parsed.hasClose) status = 'closed';
      else if (parsed.hasOpen) status = 'running';
      else if (Number.isFinite(closeMins) && nowMins > closeMins && closeMins > openMins) {
        status = 'closed';
      }
      return {
        id: r.id,
        slug: slugify(r.name) || r.id,
        name: r.name,
        openTime: formatAmPm(r.openTimeRaw),
        closeTime: formatAmPm(r.closeTimeRaw),
        result: formatMarketResult(dailyResult),
        rawResult: dailyResult,
        hasOpen: parsed.hasOpen,
        hasClose: parsed.hasClose,
        status,
        gameDate,
      };
    });
}

function timeToMinutes(timeStr) {
  const [h, m] = String(timeStr || '').split(':').map(Number);
  if (!Number.isFinite(h)) return NaN;
  return h * 60 + (m || 0);
}

async function loadStarlineSlots() {
  const today = todayStrIST();
  const nowM = nowMinutesIST();
  const slots = await query(
    `SELECT s.id, s.name, s.time_label AS timeLabel, s.close_minutes AS closeMinutes,
            s.sort_order AS sortOrder,
            r.result_display AS result
     FROM starline_slots s
     LEFT JOIN starline_results r
       ON r.slot_id = s.id AND r.result_date = :date
     WHERE s.is_active = 1
     ORDER BY s.sort_order ASC`,
    { date: today }
  );
  return (slots || []).map((s) => {
    const due = isSlotResultDue({
      closeMinutes: parseCloseMinutes(s.closeMinutes),
      nowMinutes: nowM,
      isToday: true,
    });
    const real = s.result && !isDummyStarlineResult(s.result);
    const hasResult = due && real;
    return {
      id: s.id,
      slug: timeSlug(s.timeLabel || s.name),
      name: s.name,
      timeLabel: s.timeLabel,
      result: hasResult ? s.result : '***-*',
      openPana: hasResult ? panaFromStarline(s.result) : null,
      status: hasResult ? 'result' : 'running',
    };
  });
}

async function loadJackpotSlots() {
  const today = todayStrIST();
  const nowM = nowMinutesIST();
  const slots = await query(
    `SELECT s.id, s.name, s.time_label AS timeLabel, s.close_minutes AS closeMinutes,
            s.sort_order AS sortOrder, md.result AS result
     FROM jackpot_slots s
     LEFT JOIN market_daily md
       ON md.market_id = s.id
      AND DATE_FORMAT(md.result_date, '%Y-%m-%d') = :date
      AND md.result_declared = 1
     WHERE s.is_active = 1
     ORDER BY s.sort_order ASC`,
    { date: today }
  );
  return (slots || []).map((s) => {
    const due = isSlotResultDue({
      closeMinutes: parseCloseMinutes(s.closeMinutes),
      nowMinutes: nowM,
      isToday: true,
    });
    const real = isJackpotDeclaredResult(s.result);
    const hasResult = due && real;
    return {
      id: s.id,
      slug: timeSlug(s.timeLabel || s.name),
      name: s.name,
      timeLabel: s.timeLabel,
      result: hasResult
        ? String(s.result).replace(/\D/g, '').padStart(2, '0')
        : '**',
      status: hasResult ? 'result' : 'running',
    };
  });
}

async function findMarketBySlug(slug) {
  const markets = await loadListedMarkets();
  const key = String(slug || '').toLowerCase();
  return (
    markets.find((m) => m.slug === key || m.id === key) ||
    markets.find((m) => slugify(m.name) === key) ||
    null
  );
}

router.get('/home', async (_req, res, next) => {
  try {
    const [settings, rates, markets, starline, jackpot] = await Promise.all([
      getAppSettings(),
      listAllRates(),
      loadListedMarkets(),
      loadStarlineSlots(),
      loadJackpotSlots(),
    ]);
    res.set('Cache-Control', 'public, max-age=20');
    res.json({
      ok: true,
      brand: 'SARA555',
      config: {
        callNumber: settings.callNumber || '',
        whatsappNumber: settings.whatsappNumber || '',
        support: supportPublicConfig(settings),
        telegramLink: settings.telegramLink || '',
        website: settings.website || '',
        gameStatus: settings.gameStatus,
      },
      rates: publicByKind(rates).main,
      markets,
      starline,
      jackpot,
      serverNowMs: Date.now(),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/markets', async (_req, res, next) => {
  try {
    const markets = await loadListedMarkets();
    res.set('Cache-Control', 'public, max-age=20');
    res.json({ ok: true, items: markets });
  } catch (err) {
    next(err);
  }
});

router.get('/markets/:slug', async (req, res, next) => {
  try {
    const market = await findMarketBySlug(req.params.slug);
    if (!market) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    res.json({ ok: true, market });
  } catch (err) {
    next(err);
  }
});

router.get('/charts/:slug', async (req, res, next) => {
  try {
    const slug = String(req.params.slug || '');
    const rows = await query(
      `SELECT id, name, source FROM markets
       WHERE id NOT LIKE 'starline-%' AND id NOT LIKE 'jackpot-%'`
    );
    const match =
      (rows || []).find((r) => r.id === slug) ||
      (rows || []).find((r) => slugify(r.name) === slug.toLowerCase());
    if (!match || !isListedMarket(match)) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 800, 30), 2000);
    const items = await getPublicChart(match.id, limit);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      ok: true,
      market: { id: match.id, name: match.name, slug: slugify(match.name) },
      items,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/starline', async (_req, res, next) => {
  try {
    const items = await loadStarlineSlots();
    res.json({ ok: true, items });
  } catch (err) {
    next(err);
  }
});

router.get('/starline/chart', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const slotSlug = String(req.query.slot || '').trim();
    const slots = await query(
      `SELECT id, name, time_label AS timeLabel, close_minutes AS closeMinutes, sort_order AS sortOrder
       FROM starline_slots WHERE is_active = 1 ORDER BY sort_order ASC`
    );
    const selected = slotSlug
      ? slots.filter(
          (s) => timeSlug(s.timeLabel || s.name) === slotSlug || s.id === slotSlug
        )
      : slots;
    if (slotSlug && !selected.length) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const ids = selected.map((s) => s.id);
    const placeholders = ids.map((_, i) => `:id${i}`).join(', ');
    const params = { days };
    ids.forEach((id, i) => {
      params[`id${i}`] = id;
    });
    const rows = ids.length
      ? await query(
          `SELECT r.slot_id AS slotId,
                  DATE_FORMAT(r.result_date, '%Y-%m-%d') AS resultDate,
                  r.result_display AS result
           FROM starline_results r
           WHERE r.slot_id IN (${placeholders})
             AND r.result_date >= DATE_SUB(CURDATE(), INTERVAL :days DAY)
           ORDER BY r.result_date DESC`,
          params
        )
      : [];
    const today = todayStrIST();
    const nowM = nowMinutesIST();
    const closeById = Object.fromEntries(
      selected.map((s) => [s.id, parseCloseMinutes(s.closeMinutes)])
    );
    const byDate = {};
    for (const r of rows || []) {
      const due = isSlotResultDue({
        closeMinutes: closeById[r.slotId],
        nowMinutes: nowM,
        isToday: r.resultDate === today,
      });
      if (!due || isDummyStarlineResult(r.result)) continue;
      if (!byDate[r.resultDate]) byDate[r.resultDate] = {};
      byDate[r.resultDate][r.slotId] = r.result;
    }
    res.json({
      ok: true,
      slots: selected.map((s) => ({
        id: s.id,
        name: s.name,
        timeLabel: s.timeLabel,
        slug: timeSlug(s.timeLabel || s.name),
      })),
      dates: Object.keys(byDate).sort(),
      cells: byDate,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/jackpot', async (_req, res, next) => {
  try {
    const items = await loadJackpotSlots();
    res.json({ ok: true, items });
  } catch (err) {
    next(err);
  }
});

router.get('/jackpot/chart', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const slotSlug = String(req.query.slot || '').trim();
    const slots = await query(
      `SELECT id, name, time_label AS timeLabel, close_minutes AS closeMinutes, sort_order AS sortOrder
       FROM jackpot_slots WHERE is_active = 1 ORDER BY sort_order ASC`
    );
    const selected = slotSlug
      ? slots.filter(
          (s) => timeSlug(s.timeLabel || s.name) === slotSlug || s.id === slotSlug
        )
      : slots;
    if (slotSlug && !selected.length) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const rows = await query(
      `SELECT md.market_id AS slotId,
              DATE_FORMAT(md.result_date, '%Y-%m-%d') AS resultDate,
              md.result
       FROM market_daily md
       WHERE md.market_id LIKE 'jackpot-%'
         AND md.result_declared = 1
         AND md.result_date >= DATE_SUB(CURDATE(), INTERVAL :days DAY)
       ORDER BY md.result_date DESC`,
      { days }
    );
    const today = todayStrIST();
    const nowM = nowMinutesIST();
    const closeById = Object.fromEntries(
      selected.map((s) => [s.id, parseCloseMinutes(s.closeMinutes)])
    );
    const allow = new Set(selected.map((s) => s.id));
    const byDate = {};
    for (const r of rows || []) {
      if (!allow.has(r.slotId)) continue;
      const due = isSlotResultDue({
        closeMinutes: closeById[r.slotId],
        nowMinutes: nowM,
        isToday: r.resultDate === today,
      });
      if (!due || !isJackpotDeclaredResult(r.result)) continue;
      if (!byDate[r.resultDate]) byDate[r.resultDate] = {};
      byDate[r.resultDate][r.slotId] = String(r.result).replace(/\D/g, '').padStart(2, '0');
    }
    res.json({
      ok: true,
      slots: selected.map((s) => ({
        id: s.id,
        name: s.name,
        timeLabel: s.timeLabel,
        slug: timeSlug(s.timeLabel || s.name),
      })),
      dates: Object.keys(byDate).sort(),
      cells: byDate,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
