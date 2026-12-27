const express = require('express');
const { z } = require('zod');
const { query } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { todayStrIST, nowSecondsIST, nowMinutesIST } = require('../../utils/istTime');
const { declareJackpotResult } = require('../../services/declareJackpotResult');
const {
  parseCloseMinutes,
  isSlotResultDue,
  isJackpotDeclaredResult,
} = require('../../utils/slotTime');

const router = express.Router();

router.get('/slots', requireAuth, async (req, res, next) => {
  try {
    const today = todayStrIST();
    const date = String(req.query.date || today).slice(0, 10);
    const nowSec = nowSecondsIST();
    const slots = await query(
      `SELECT s.id, s.name, s.time_label AS timeLabel, s.close_minutes AS closeMinutes,
              s.sort_order AS sortOrder,
              md.result AS result
       FROM jackpot_slots s
       LEFT JOIN market_daily md
         ON md.market_id = s.id
        AND DATE_FORMAT(md.result_date, '%Y-%m-%d') = :date
        AND md.result_declared = 1
       WHERE s.is_active = 1
       ORDER BY s.sort_order ASC`,
      { date }
    );

    const isToday = date === today;
    const nowM = nowMinutesIST();
    const items = slots.map((s) => {
      const closeM = parseCloseMinutes(s.closeMinutes);
      const due = isSlotResultDue({
        closeMinutes: closeM,
        nowMinutes: nowM,
        isToday,
      });
      const realResult = isJackpotDeclaredResult(s.result);
      const hasResult = due && realResult;
      let status = 'running';
      if (hasResult) status = 'result';
      else if (!isToday || nowSec >= closeM * 60) status = 'closed';
      return {
        id: s.id,
        name: s.name,
        timeLabel: s.timeLabel,
        closeMinutes: closeM,
        status,
        result: hasResult ? String(s.result).replace(/\D/g, '').padStart(2, '0') : null,
      };
    });

    res.json({ ok: true, items, date });
  } catch (err) {
    next(err);
  }
});

/** Chart grid: jackpot slots as columns, dates as rows */
router.get('/chart', requireAuth, async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const slots = await query(
      `SELECT id, name, time_label AS timeLabel, close_minutes AS closeMinutes,
              sort_order AS sortOrder
       FROM jackpot_slots
       WHERE is_active = 1
       ORDER BY sort_order ASC`
    );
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
      slots.map((s) => [s.id, parseCloseMinutes(s.closeMinutes)])
    );
    const byDate = {};
    for (const r of rows) {
      const due = isSlotResultDue({
        closeMinutes: closeById[r.slotId],
        nowMinutes: nowM,
        isToday: r.resultDate === today,
      });
      if (!due || !isJackpotDeclaredResult(r.result)) continue;
      if (!byDate[r.resultDate]) byDate[r.resultDate] = {};
      byDate[r.resultDate][r.slotId] = String(r.result).replace(/\D/g, '').padStart(2, '0');
    }
    if (!byDate[today]) byDate[today] = {};
    const dates = Object.keys(byDate).sort((a, b) => (a < b ? 1 : -1));
    res.json({
      ok: true,
      slots: slots.map((s) => ({
        id: s.id,
        name: s.name,
        timeLabel: s.timeLabel,
      })),
      dates,
      cells: byDate,
    });
  } catch (err) {
    next(err);
  }
});

/** Admin: declare / override a jackpot slot result → settle + push */
router.post(
  '/declare',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          slotId: z.string().min(3).max(64),
          result: z.string().min(1).max(8),
          resultDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
        })
        .parse(req.body);

      const out = await declareJackpotResult({
        slotId: body.slotId,
        result: body.result,
        resultDate: body.resultDate,
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
