const express = require('express');
const { z } = require('zod');
const { query, withTransaction } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const cache = require('../../config/redis');
const { getAppSettings, validateBidsPayload } = require('../../services/appSettings');
const { validateBidNumbers } = require('../../services/bidNumberRules');
const { buildBidLedgerNote } = require('../../services/bidLedgerNote');
const { assertBidWindow } = require('../../services/bidWindow');
const { toIso } = require('../../utils/toIso');

const router = express.Router();

router.get('/mine', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 300);
    const cursor = req.query.cursor ? Number(req.query.cursor) : null;
    const rows = await query(
      `SELECT id, market_id AS marketId, market_name AS marketName,
              game_id AS gameId, game_name AS gameName,
              number_value AS number, points, session, status,
              created_at AS createdAt
       FROM bids
       WHERE user_id = :userId
         AND (:cursor IS NULL OR id < :cursor)
       ORDER BY id DESC
       LIMIT ${limit}`,
      { userId: req.user.id, cursor }
    );
    res.json({
      ok: true,
      items: rows.map((row) => ({
        ...row,
        createdAt: toIso(row.createdAt),
      })),
      nextCursor: rows.length ? rows[rows.length - 1].id : null,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    const body = z
      .object({
        marketId: z.string().min(1).max(40),
        marketName: z.string().min(1).max(120),
        gameId: z.string().min(1).max(64),
        gameName: z.string().min(1).max(120),
        bids: z
          .array(
            z.object({
              number: z.string().min(1).max(32),
              points: z.number().positive().max(100000),
              session: z.enum(['open', 'close']).optional(),
            })
          )
          .min(1)
          .max(100),
      })
      .parse(req.body);

    const appSettings = await getAppSettings();
    const bidCheck = validateBidsPayload(appSettings, body.bids);
    if (!bidCheck.ok) {
      return res.status(bidCheck.code === 'BIDS_DISABLED' || bidCheck.code === 'GAMES_DISABLED' ? 403 : 400).json({
        ok: false,
        error: bidCheck.code,
        message: bidCheck.message,
      });
    }

    const numCheck = validateBidNumbers(body.gameId, body.bids);
    if (!numCheck.ok) {
      return res.status(400).json({
        ok: false,
        error: numCheck.code,
        message: numCheck.message,
      });
    }

    const total = body.bids.reduce((s, b) => s + b.points, 0);

    // Server IST clock only — device timezone / country cannot extend the window.
    await assertBidWindow({
      marketId: body.marketId,
      gameId: body.gameId,
      bids: body.bids,
    });

    const created = await withTransaction(async (conn) => {
      const [wallets] = await conn.execute(
        `SELECT balance FROM wallets WHERE user_id = :userId FOR UPDATE`,
        { userId: req.user.id }
      );
      const wallet = wallets[0];
      if (!wallet || Number(wallet.balance) < total) {
        const err = new Error('Insufficient wallet balance');
        err.status = 400;
        err.code = 'INSUFFICIENT_FUNDS';
        throw err;
      }
      // Re-check on the server clock after the wallet lock so a request
      // that started before open cannot land even one second later.
      await assertBidWindow({
        marketId: body.marketId,
        gameId: body.gameId,
        bids: body.bids,
      });
      const line = String(body.marketId || '').startsWith('starline-')
        ? 'starline'
        : String(body.marketId || '').startsWith('jackpot-')
          ? 'jackpot'
          : 'main';

      let balance = Number(wallet.balance);
      const ids = [];
      for (const bid of body.bids) {
        const points = Math.round(Number(bid.points) * 100) / 100;
        const [r] = await conn.execute(
          `INSERT INTO bids
            (user_id, market_id, market_name, game_id, game_name, number_value, points, session)
           VALUES
            (:userId, :marketId, :marketName, :gameId, :gameName, :number, :points, :session)`,
          {
            userId: req.user.id,
            marketId: body.marketId,
            marketName: body.marketName,
            gameId: body.gameId,
            gameName: body.gameName,
            number: bid.number,
            points,
            session: bid.session || null,
          }
        );
        ids.push(r.insertId);

        balance = Math.round((balance - points) * 100) / 100;
        const session =
          bid.session === 'close'
            ? 'close'
            : bid.session === 'open'
              ? 'open'
              : 'jodi';
        const note = buildBidLedgerNote({
          marketName: body.marketName,
          gameName: body.gameName,
          session,
          numbers: [bid.number],
          line,
        });
        await conn.execute(
          `INSERT INTO wallet_ledger
            (user_id, type, amount, balance_after, note, ref_type, ref_id)
           VALUES
            (:userId, 'bid', :amount, :balanceAfter, :note, 'bids', :refId)`,
          {
            userId: req.user.id,
            amount: points,
            balanceAfter: balance,
            note,
            refId: String(r.insertId),
          }
        );
      }

      await conn.execute(
        `UPDATE wallets SET balance = :balance, version = version + 1 WHERE user_id = :userId`,
        { balance, userId: req.user.id }
      );
      return { ids, balance, total };
    });

    await cache.del(`wallet:${req.user.id}`);
    res.status(201).json({ ok: true, ...created });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
