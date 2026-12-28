const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const {
  getSupportBlock,
  blockSupportUser,
  unblockSupportUser,
  blockedUserIdSet,
} = require('../../services/supportBlocks');
const {
  markManualPaid,
  rejectWithdraw,
  approveWithGateway,
} = require('../../services/withdrawals');
const {
  changeWithdrawStatus,
  isStatusEditable,
  statusView,
} = require('../../services/withdrawStatus');
const { sendWithdrawNotice } = require('../../services/withdrawNotifications');
const { loadPlayerDeposits } = require('../../services/playerDeposits');
const { loadPlayerWithdrawals } = require('../../services/playerWithdrawals');
const { STATEMENT_TYPES, loadPlayerStatement } = require('../../services/playerStatement');
const { addFundByStaff } = require('../../services/staffFunds');

const router = express.Router();

router.get(
  '/providers',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const rows = await query(
        `SELECT id, name, login_id AS loginId, phone AS mobile, status,
                created_at AS createdAt,
                CASE WHEN status = 'active' THEN 1 ELSE 0 END AS active
         FROM users
         WHERE role = 'provider'
         ORDER BY id DESC
         LIMIT 200`
      );
      res.json({ ok: true, items: rows });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/providers',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          name: z.string().min(1).max(120),
          loginId: z.string().min(3).max(64),
          password: z.string().min(4).max(72),
          mobile: z.string().min(8).max(20).optional(),
        })
        .parse(req.body);
      const loginId = body.loginId.trim().toLowerCase();
      const hash = await bcrypt.hash(body.password, 10);
      const result = await query(
        `INSERT INTO users (login_id, phone, password_hash, name, role, status)
         VALUES (:loginId, :phone, :hash, :name, 'provider', 'active')`,
        {
          loginId,
          phone: body.mobile || null,
          hash,
          name: body.name.trim(),
        }
      );
      await query(`INSERT INTO wallets (user_id, balance) VALUES (:id, 0)`, {
        id: result.insertId,
      });
      res.status(201).json({
        ok: true,
        provider: {
          id: result.insertId,
          name: body.name.trim(),
          loginId,
          mobile: body.mobile || '',
          active: true,
        },
      });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        err.status = 409;
        err.code = 'LOGIN_TAKEN';
        err.message = 'Login ID already exists';
      }
      next(err);
    }
  }
);

router.patch(
  '/providers/:id/toggle',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      await query(
        `UPDATE users
         SET status = IF(status = 'active', 'blocked', 'active')
         WHERE id = :id AND role = 'provider'`,
        { id }
      );
      const rows = await query(
        `SELECT id, status FROM users WHERE id = :id AND role = 'provider' LIMIT 1`,
        { id }
      );
      if (!rows[0]) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      res.json({
        ok: true,
        id,
        active: rows[0].status === 'active',
        status: rows[0].status,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/users',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 100);
      const isAdmin = req.user.role === 'admin';
      const providerId =
        isAdmin && req.query.providerId
          ? Number(req.query.providerId)
          : req.user.id;
      const search = z
        .string()
        .trim()
        .max(60)
        .catch('')
        .parse(req.query.q ?? '');

      // Search looks across every player; otherwise the shared inbox:
      // assigned players OR anyone with a support thread.
      const scopeSql =
        search.length >= 2
          ? `AND (u.name LIKE :q OR u.phone LIKE :q OR u.login_id LIKE :q)`
          : `AND (
               :isAdmin = 1
               OR u.provider_id = :providerId
               OR EXISTS (SELECT 1 FROM chat_threads t WHERE t.user_id = u.id)
             )`;
      const rows = await query(
        `SELECT u.id, u.name, u.phone, u.login_id AS loginId, u.status,
                u.provider_id AS providerId,
                w.balance AS walletBalance,
                COALESCE(b.bidCount, 0) AS bidCount,
                COALESCE(d.depositTotal, 0) AS depositTotal,
                (
                  SELECT t.id FROM chat_threads t
                  WHERE t.user_id = u.id
                  ORDER BY t.updated_at DESC LIMIT 1
                ) AS threadId
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) AS bidCount FROM bids GROUP BY user_id
         ) b ON b.user_id = u.id
         LEFT JOIN (
           SELECT user_id, SUM(amount) AS depositTotal
           FROM wallet_ledger WHERE type = 'deposit' GROUP BY user_id
         ) d ON d.user_id = u.id
         WHERE u.role = 'player'
           ${scopeSql}
         ORDER BY u.id DESC
         LIMIT ${limit}`,
        {
          providerId,
          isAdmin: isAdmin ? 1 : 0,
          q: `%${search.replace(/[\\%_]/g, '\\$&')}%`,
        }
      );
      const blocked = await blockedUserIdSet(rows.map((r) => r.id));
      res.json({
        ok: true,
        items: rows.map((r) => ({
          ...r,
          supportBlocked: blocked.has(Number(r.id)),
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/users/:id',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const users = await query(
        `SELECT u.id, u.name, u.phone, u.login_id AS loginId, u.status, u.provider_id AS providerId,
                w.balance AS walletBalance,
                (
                  SELECT t.id FROM chat_threads t
                  WHERE t.user_id = u.id
                  ORDER BY t.updated_at DESC LIMIT 1
                ) AS threadId
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         WHERE u.id = :id AND u.role = 'player'
         LIMIT 1`,
        { id }
      );
      const user = users[0];
      if (!user) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      const [bids, txns, totals, deposits, withdrawals, block] = await Promise.all([
        query(
          `SELECT id, market_name AS marketName, game_name AS gameName, number_value AS number,
                  points, status, created_at AS createdAt
           FROM bids WHERE user_id = :id ORDER BY id DESC LIMIT 50`,
          { id }
        ),
        query(
          `SELECT id, type, amount, balance_after AS balanceAfter, note, created_at AS createdAt
           FROM wallet_ledger WHERE user_id = :id ORDER BY id DESC LIMIT 50`,
          { id }
        ),
        query(
          `SELECT
             (SELECT COUNT(*) FROM bids WHERE user_id = :id) AS bidCount,
             (SELECT COALESCE(SUM(amount), 0) FROM wallet_ledger
               WHERE user_id = :id AND type = 'win') AS winTotal`,
          { id }
        ),
        loadPlayerDeposits(id),
        loadPlayerWithdrawals(id),
        getSupportBlock(id),
      ]);
      res.json({
        ok: true,
        user: {
          ...user,
          walletBalance: Number(user.walletBalance || 0),
          supportBlocked: !!block,
          blockedByName: block?.blockedByName || null,
        },
        bids,
        txns,
        stats: {
          bidCount: Number(totals[0]?.bidCount || 0),
          depositTotal: deposits.summary.total,
          withdrawTotal: withdrawals.summary.paidTotal,
          withdrawPending: withdrawals.summary.pending,
          winTotal: Number(totals[0]?.winTotal || 0),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/users/:id/statement',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const q = z
        .object({
          type: z.enum(STATEMENT_TYPES).catch('all'),
          cursor: z.coerce.number().int().positive().optional().catch(undefined),
          limit: z.coerce.number().int().min(1).max(100).catch(30),
        })
        .parse(req.query);
      const users = await query(
        `SELECT u.id, u.name, COALESCE(w.balance, 0) AS balance
         FROM users u LEFT JOIN wallets w ON w.user_id = u.id
         WHERE u.id = :id AND u.role = 'player' LIMIT 1`,
        { id }
      );
      if (!users[0]) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      const statement = await loadPlayerStatement(users[0], {
        type: q.type,
        limit: q.limit,
        cursor: q.cursor,
        hideBidUpdates: true,
      });
      res.json({ ok: true, ...statement });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/users/:id/add-fund',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const body = z
        .object({
          amount: z
            .number()
            .positive()
            .max(500000)
            .refine((n) => Math.round(n * 100) === n * 100, 'Max 2 decimal places'),
          note: z.string().trim().max(120).optional(),
          allowDuplicate: z.boolean().optional(),
        })
        .parse(req.body);
      const out = await addFundByStaff({
        userId: id,
        amount: body.amount,
        note: body.note,
        actorId: req.user.id,
        allowDuplicate: !!body.allowDuplicate,
      });
      res.status(201).json({
        ok: true,
        balance: out.balance,
        amount: out.amount,
        ledgerId: out.ledgerId,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/users/:id/assign',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const providerId = Number(req.body.providerId);
      await query(
        `UPDATE users SET provider_id = :providerId WHERE id = :id AND role = 'player'`,
        { id, providerId }
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/withdraws',
  requireAuth,
  requireRole('admin', 'provider'),
  async (req, res, next) => {
    try {
      const allowed = ['pending', 'processing', 'approved', 'paid', 'rejected'];
      const status = String(req.query.status || 'pending');
      const statuses =
        status === 'all'
          ? allowed
          : status === 'open'
            ? ['pending', 'processing']
            : [status];
      const safe = statuses.filter((s) => allowed.includes(s));
      if (!safe.length) {
        return res.status(400).json({ ok: false, error: 'BAD_STATUS' });
      }
      const named = {};
      const keys = safe.map((s, i) => {
        const k = `s${i}`;
        named[k] = s;
        return `:${k}`;
      });
      let where = `w.status IN (${keys.join(',')})`;
      const q = String(req.query.q || '').trim();
      if (q) {
        named.q = `%${q}%`;
        where += ` AND (u.name LIKE :q OR u.phone LIKE :q)`;
      }
      const date = String(req.query.date || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        const from = new Date(`${date}T00:00:00+05:30`);
        named.from = from;
        named.to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
        where += ` AND w.created_at >= :from AND w.created_at < :to`;
      }
      const rows = await query(
        `SELECT w.id, w.user_id AS userId, w.amount, w.status, w.note,
                w.admin_remark AS adminRemark,
                w.upi_id AS upiId, w.account_name AS accountName,
                w.account_number AS accountNumber, w.ifsc, w.bank_name AS bankName,
                w.client_ref_id AS clientRefId, w.payout_txn_id AS payoutTxnId,
                w.payout_status AS payoutStatus,
                w.created_at AS createdAt, u.name AS userName, u.phone,
                wal.balance AS walletBalance
         FROM withdraw_requests w
         JOIN users u ON u.id = w.user_id
         LEFT JOIN wallets wal ON wal.user_id = w.user_id
         WHERE ${where}
         ORDER BY w.id DESC
         LIMIT 200`,
        named
      );
      const items = rows.map((row) => {
        const upiId = row.upiId || null;
        return {
          ...row,
          amount: Number(row.amount),
          walletBalance: Number(row.walletBalance || 0),
          payoutType: upiId ? 'upi' : 'bank',
          upiApp: upiId ? row.bankName || 'UPI' : null,
          mode: row.clientRefId
            ? 'auto'
            : row.payoutStatus === 'Manual'
              ? 'manual'
              : null,
          statusView: statusView(row.status),
          statusEditable: isStatusEditable(row),
        };
      });
      const totalAmount = items.reduce((sum, row) => sum + row.amount, 0);
      res.json({ ok: true, items, totalAmount });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/withdraws/:id/remark',
  requireAuth,
  requireRole('admin', 'provider'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const remark = z.string().max(255).parse(req.body?.remark ?? '');
      await query(
        `UPDATE withdraw_requests SET admin_remark = :remark WHERE id = :id`,
        { id, remark: remark.trim() || null }
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/withdraws/:id/decide',
  requireAuth,
  requireRole('admin', 'provider'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const body = z
        .object({
          decision: z.enum(['approved', 'rejected', 'manual']),
          reason: z.string().trim().max(255).optional(),
        })
        .parse(req.body);

      const actorId = req.user.id;
      const out =
        body.decision === 'manual'
          ? await markManualPaid(id, actorId)
          : body.decision === 'rejected'
            ? await rejectWithdraw(id, actorId, body.reason)
            : await approveWithGateway(id, actorId);
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  }
);

/** Change a decided withdrawal: Approved / Pending / Rejected (wallet kept in sync). */
router.post(
  '/withdraws/:id/status',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const body = z
        .object({
          status: z.enum(['pending', 'approved', 'rejected']),
          reason: z.string().trim().max(255).optional(),
        })
        .parse(req.body);
      const out = await changeWithdrawStatus({
        id,
        status: body.status,
        reason: body.reason,
        actorId: req.user.id,
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  }
);

/** Push a written notice about a withdrawal to the player (status unchanged). */
router.post(
  '/withdraws/:id/notify',
  requireAuth,
  requireRole('admin', 'provider'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const body = z
        .object({
          template: z.enum(['pending', 'wrong_details', 'reject']),
          message: z
            .string()
            .trim()
            .min(1, 'Message cannot be empty')
            .max(1000, 'Message is too long'),
        })
        .parse(req.body);
      const out = await sendWithdrawNotice(id, body);
      const sent = Number(out.result?.sent || 0);
      res.json({
        ok: true,
        title: out.title,
        sent,
        skipped: out.result?.skipped || null,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/users/:id/support-block',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const users = await query(
        `SELECT id FROM users WHERE id = :id AND role = 'player' LIMIT 1`,
        { id }
      );
      if (!users[0]) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      const reason = String(req.body?.reason || '').trim();
      const block = await blockSupportUser({
        userId: id,
        blockedBy: req.user.id,
        reason,
      });
      await query(
        `UPDATE call_invites
         SET status = 'rejected'
         WHERE caller_id = :id AND status = 'ringing'`,
        { id }
      ).catch(() => null);
      res.json({ ok: true, supportBlocked: true, block });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/users/:id/support-unblock',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      await unblockSupportUser(id);
      res.json({ ok: true, supportBlocked: false });
    } catch (err) {
      next(err);
    }
  }
);

router.use('/dashboard', require('./dashboard'));

module.exports = router;
