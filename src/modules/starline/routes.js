const express = require('express');
const { z } = require('zod');
const { query } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { todayStrIST, nowSecondsIST, nowMinutesIST } = require('../../utils/istTime');
const { declareSlot, isDummyStarlineResult } = require('../../jobs/starlineResults');
const { isChartPana, panaAnk } = require('../../data/starlinePanas');
const { parseCloseMinutes, isSlotResultDue } = require('../../utils/slotTime');
const { releaseSlotHold } = require('../../services/slotResultHolds');

function panaFromResult(result) {
  const m = String(result || '').trim().match(/^(\d{3})\s*[-–]\s*\d$/);
  return m ? m[1] : null;
}

const router = express.Router();

router.get('/slots', requireAuth, async (req, res, next) => {
  try {
    const today = todayStrIST();
    const date = String(req.query.date || today).slice(0, 10);
    const nowSec = nowSecondsIST();
    const slots = await query(
      `SELECT s.id, s.name, s.time_label AS timeLabel, s.close_minutes AS closeMinutes,
              s.sort_order AS sortOrder,
              r.open_digit AS openDigit, r.result_display AS result, r.declared_at AS declaredAt
       FROM starline_slots s
       LEFT JOIN starline_results r
         ON r.slot_id = s.id AND r.result_date = :date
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
      const realResult =
        s.result != null &&
        s.result !== '' &&
        !isDummyStarlineResult(s.result);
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
        result: hasResult ? s.result : null,
        openDigit: hasResult && s.openDigit != null ? Number(s.openDigit) : null,
        openPana: hasResult ? panaFromResult(s.result) : null,
        declaredAt: hasResult ? s.declaredAt || null : null,
      };
    });

    res.json({ ok: true, items, date });
  } catch (err) {
    next(err);
  }
});

router.get('/results', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 120, 200);
    const rows = await query(
      `SELECT r.slot_id AS slotId, s.name, s.time_label AS timeLabel,
              DATE_FORMAT(r.result_date, '%Y-%m-%d') AS resultDate,
              r.open_digit AS openDigit,
              r.result_display AS result, r.declared_at AS declaredAt
       FROM starline_results r
       JOIN starline_slots s ON s.id = r.slot_id
       ORDER BY r.result_date DESC, s.sort_order DESC
       LIMIT ${limit}`
    );
    res.json({ ok: true, items: rows });
  } catch (err) {
    next(err);
  }
});

/** Chart grid: slots as columns, dates as rows (last N days) */
router.get('/chart', requireAuth, async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const slots = await query(
      `SELECT id, name, time_label AS timeLabel, close_minutes AS closeMinutes,
              sort_order AS sortOrder
       FROM starline_slots
       WHERE is_active = 1
       ORDER BY sort_order ASC`
    );
    const rows = await query(
      `SELECT r.slot_id AS slotId,
              DATE_FORMAT(r.result_date, '%Y-%m-%d') AS resultDate,
              r.open_digit AS openDigit,
              r.result_display AS result
       FROM starline_results r
       WHERE r.result_date >= DATE_SUB(CURDATE(), INTERVAL :days DAY)
       ORDER BY r.result_date DESC, r.slot_id ASC`,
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
      if (!due || isDummyStarlineResult(r.result)) continue;
      if (!byDate[r.resultDate]) byDate[r.resultDate] = {};
      byDate[r.resultDate][r.slotId] = {
        result: r.result || null,
        openDigit: r.openDigit != null ? Number(r.openDigit) : null,
        openPana: panaFromResult(r.result),
      };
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

/** Admin: declare / override today's starline result → push all users */
router.post(
  '/declare',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          slotId: z.string().min(3).max(64),
          openDigit: z.number().int().min(0).max(9).optional(),
          openPana: z.string().regex(/^\d{3}$/).optional(),
          resultDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
        })
        .parse(req.body);

      if (body.openDigit == null && !body.openPana) {
        return res.status(400).json({
          ok: false,
          error: 'RESULT_REQUIRED',
          message: 'Enter a digit 0-9 or a 3-digit pana',
        });
      }
      if (body.openPana && !isChartPana(body.openPana)) {
        return res.status(400).json({
          ok: false,
          error: 'INVALID_PANA',
          message: 'Enter a chart pana',
        });
      }

      const slots = await query(
        `SELECT id, name, close_minutes AS closeMinutes
         FROM starline_slots WHERE id = :id LIMIT 1`,
        { id: body.slotId }
      );
      if (!slots[0]) {
        return res.status(404).json({ ok: false, error: 'SLOT_NOT_FOUND' });
      }

      const today = body.resultDate || todayStrIST();
      await releaseSlotHold(slots[0].id, today);
      const out = await declareSlot(slots[0], today, {
        openDigit:
          body.openDigit != null
            ? body.openDigit
            : body.openPana
              ? panaAnk(body.openPana)
              : undefined,
        openPana: body.openPana,
      });

      res.json({
        ok: true,
        slotId: slots[0].id,
        name: slots[0].name,
        resultDate: today,
        ...out,
      });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
