const express = require('express');
const path = require('path');
const { z } = require('zod');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { query, withTransaction } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const cache = require('../../config/redis');
const { createPayment } = require('../payments/imb');
const {
  creditDepositFromOrder,
  tryCreditIfImbPaid,
  confirmMerchantUpiDeposit,
} = require('./service');
const { getDepositRuntime } = require('../../services/paymentGateway');
const {
  isMerchantUpiGateway,
  isValidUpiId,
  createMerchantUpiPayment,
  MERCHANT_UPI_ID,
} = require('../payments/merchantUpi');
const { expandBidLedgerRows } = require('../../services/expandBidLedger');
const { repairUserBidLedger } = require('../../services/bidLedgerSync');
const { toIso } = require('../../utils/toIso');
const {
  getAppSettings,
  validateDepositAmount,
  validateWithdrawRequest,
  countUserWithdrawsToday,
  withdrawPublicConfig,
} = require('../../services/appSettings');
const { ADD_FUND_SQL } = require('../../utils/addFundHistory');
const { ensureAddMoneyEditSchema } = require('../../services/addMoneyEdits');
const { notifyWithdrawEventAsync } = require('../../services/withdrawNotifications');
const {
  dedupePaymentRows,
  pruneDuplicatePayments,
  upsertPaymentMethod,
  listPaymentHistory,
} = require('../../utils/paymentMethods');
const { upiIntentFromLinks } = require('../../utils/upiIntent');
const {
  uploadDir,
  createOfflineDepositRequest,
  listUserOfflineDeposits,
} = require('../../services/offlineDeposits');

const router = express.Router();

const offlineUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').slice(0, 12) || '.jpg';
      cb(null, `${Date.now()}_${uuidv4()}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '');
    if (
      mime.startsWith('image/') ||
      mime === 'application/octet-stream' ||
      /\.(jpe?g|png|webp|heic|heif|gif)$/i.test(name)
    ) {
      return cb(null, true);
    }
    const err = new Error('Upload a payment screenshot image');
    err.status = 400;
    cb(err);
  },
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    // Always read DB — admin credit/debit must show immediately (no stale cache).
    const rows = await query(
      `SELECT balance FROM wallets WHERE user_id = :userId LIMIT 1`,
      { userId: req.user.id }
    );
    const balance = rows[0] ? Number(rows[0].balance) : 0;
    await cache.del(`wallet:${req.user.id}`);
    res.json({ ok: true, balance });
  } catch (err) {
    next(err);
  }
});

router.get('/ledger', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 300);
    const cursor = req.query.cursor ? Number(req.query.cursor) : null;
    const kind = String(req.query.kind || '').trim().toLowerCase();
    let editsReady = true;
    try {
      await ensureAddMoneyEditSchema();
    } catch (schemaErr) {
      editsReady = false;
      console.warn('[ledger] add money edit schema skipped:', schemaErr.message);
    }

    let kindSql = '';
    if (kind === 'add_fund') {
      // User Add Fund history keeps auto deposits and unedited manual credits.
      // Edited manual deposits stay in admin reports, not in the player list.
      kindSql = `AND (${ADD_FUND_SQL})
         AND (l.ref_type IS NULL OR l.ref_type <> 'add_money_edit')`;
      if (editsReady) {
        kindSql += `
         AND NOT EXISTS (
           SELECT 1 FROM add_money_edits ame WHERE ame.ledger_id = l.id
         )`;
      }
    }
    else if (kind === 'withdraw') kindSql = `AND l.type = 'withdraw'`;
    else {
      try {
        await repairUserBidLedger(req.user.id);
      } catch (repairErr) {
        console.warn('[ledger] bid repair skipped:', repairErr.message);
      }
    }

    const hideBidUpdateSql =
      kind === 'add_fund' || kind === 'withdraw'
        ? ''
        : `AND NOT (
             l.type = 'adjust'
             AND (l.ref_type = 'bid_update' OR l.note LIKE 'Bid update #%')
           )`;

    // A request held again after a rejection has several withdraw rows; only the
    // latest one carries the live status, earlier ones were refunded.
    const withdrawStatusSql =
      kind === 'withdraw'
        ? `, CASE WHEN lw.lastId IS NOT NULL AND l.id < lw.lastId THEN 'refunded'
                  ELSE wr.status END AS withdrawStatus,
             wr.admin_remark AS withdrawReason,
             wr.upi_id AS withdrawUpiId,
             wr.account_name AS withdrawAccountName,
             wr.account_number AS withdrawAccountNumber,
             wr.ifsc AS withdrawIfsc,
             wr.bank_name AS withdrawBankName`
        : '';
    const withdrawJoinSql =
      kind === 'withdraw'
        ? `LEFT JOIN withdraw_requests wr
             ON l.ref_type = 'withdraw_request' AND wr.id = l.ref_id AND wr.user_id = l.user_id
           LEFT JOIN (
             SELECT ref_id, MAX(id) AS lastId
             FROM wallet_ledger
             WHERE user_id = :userId AND type = 'withdraw' AND ref_type = 'withdraw_request'
             GROUP BY ref_id
           ) lw ON lw.ref_id = l.ref_id AND l.ref_type = 'withdraw_request'`
        : '';
    const editedSql =
      !editsReady || kind === 'add_fund' || kind === 'withdraw'
        ? ''
        : `, EXISTS (
             SELECT 1 FROM add_money_edits ame WHERE ame.ledger_id = l.id
           ) AS edited`;

    const rows = await query(
      `SELECT l.id, l.type, l.amount, l.balance_after AS balanceAfter, l.note,
              l.ref_type AS refType, l.ref_id AS refId, l.created_at AS createdAt
              ${withdrawStatusSql}
              ${editedSql}
       FROM wallet_ledger l
       ${withdrawJoinSql}
       WHERE l.user_id = :userId
         AND (:cursor IS NULL OR l.id < :cursor)
         ${kindSql}
         ${hideBidUpdateSql}
       ORDER BY l.id DESC
       LIMIT ${limit}`,
      { userId: req.user.id, cursor }
    );
    const expanded =
      kind === 'add_fund' || kind === 'withdraw'
        ? rows
        : await expandBidLedgerRows(req.user.id, rows);
    const items = expanded.map((row) => ({
      ...row,
      edited: row.edited === true || Number(row.edited) === 1,
      createdAt: toIso(row.createdAt),
    }));
    const nextCursor = rows.length ? rows[rows.length - 1].id : null;
    res.json({ ok: true, items, nextCursor });
  } catch (err) {
    next(err);
  }
});

router.post('/deposit', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    const body = z
      .object({
        amount: z.number().positive().max(500000),
        payWith: z.enum(['merchant_upi', 'imb']).optional(),
      })
      .parse(req.body);

    const settings = await getAppSettings();
    if (!settings.autoDepositStatus) {
      return res.status(403).json({
        ok: false,
        error: 'AUTO_DEPOSIT_DISABLED',
        message: 'Online deposit is disabled. Use manual UPI if available.',
      });
    }
    const range = validateDepositAmount(settings, body.amount);
    if (!range.ok) {
      return res.status(400).json({
        ok: false,
        error: 'AMOUNT_OUT_OF_RANGE',
        message: range.message,
        minDeposit: range.min,
        maxDeposit: range.max,
      });
    }

    const users = await query(
      `SELECT phone, name FROM users WHERE id = :id LIMIT 1`,
      { id: req.user.id }
    );
    const phone = users[0]?.phone || '9999999999';

    const runtime = await getDepositRuntime();
    const merchantEnabled =
      !!settings.depositMerchantUpiEnabled || isMerchantUpiGateway(runtime.gateway);
    const wantMerchant =
      body.payWith === 'merchant_upi' ||
      (body.payWith !== 'imb' && merchantEnabled);
    if (body.payWith === 'merchant_upi' && !merchantEnabled) {
      return res.status(403).json({
        ok: false,
        error: 'MERCHANT_UPI_DISABLED',
        message: 'Merchant UPI payment is turned off.',
      });
    }
    const merchantUpi = wantMerchant;
    if (merchantUpi && !isValidUpiId(runtime.merchantUpi || settings.depositMerchantUpi)) {
      return res.status(503).json({
        ok: false,
        error: 'MERCHANT_UPI_MISSING',
        message: 'Merchant UPI is not set. Ask admin to add it in Deposit Setting.',
      });
    }
    const result = await query(
      `INSERT INTO payment_orders (user_id, amount, status, merchant_id)
       VALUES (:userId, :amount, 'pending', :merchantId)`,
      {
        userId: req.user.id,
        amount: body.amount,
        merchantId: merchantUpi ? MERCHANT_UPI_ID : runtime.merchantId,
      }
    );
    const orderId = result.insertId;
    const pay = merchantUpi
      ? createMerchantUpiPayment({
          orderId,
          amount: body.amount,
          upiId: runtime.merchantUpi || settings.depositMerchantUpi,
          merchantName: runtime.merchantName,
        })
      : await createPayment({
          orderId,
          amount: body.amount,
          userId: req.user.id,
          customerMobile: phone,
          remark1: users[0]?.name || `user-${req.user.id}`,
          remark2: `deposit:${orderId}`,
        });
    await query(
      `UPDATE payment_orders
       SET imb_ref = :imbRef,
           pay_url = :payUrl,
           qr_payload = :qr,
           phonepe_link = :phonepe,
           paytm_link = :paytm,
           check_link = :checkLink
       WHERE id = :id`,
      {
        imbRef: pay.imbRef,
        payUrl: pay.payUrl,
        qr:
          upiIntentFromLinks([pay.qrPayload, pay.phonepeLink, pay.paytmLink]) ||
          pay.qrPayload,
        phonepe: pay.phonepeLink || null,
        paytm: pay.paytmLink || null,
        checkLink: pay.checkLink || null,
        id: orderId,
      }
    );

    if (!merchantUpi && runtime.mock) {
      await creditDepositFromOrder(orderId, pay.imbRef);
    }

    res.status(201).json({
      ok: true,
      orderId,
      amount: body.amount,
      payUrl: pay.payUrl,
      qrPayload:
        upiIntentFromLinks([pay.qrPayload, pay.phonepeLink, pay.paytmLink]) ||
        pay.qrPayload,
      upiIntent:
        upiIntentFromLinks([pay.qrPayload, pay.phonepeLink, pay.paytmLink]) ||
        pay.qrPayload,
      phonepeLink: pay.phonepeLink,
      paytmLink: pay.paytmLink,
      checkLink: pay.checkLink,
      imbRef: pay.imbRef,
      redirectUrl: runtime.redirectUrl,
      gateway: merchantUpi ? 'merchant_upi' : runtime.gateway,
      gpayIntentEnabled: settings.depositGpayIntent !== false,
      phonepeIntentEnabled: settings.depositPhonepeIntent !== false,
      paytmIntentEnabled: settings.depositPaytmIntent !== false,
      mockAutoCredited: !merchantUpi && runtime.mock,
      status: !merchantUpi && runtime.mock ? 'paid' : 'pending',
    });
  } catch (err) {
    next(err);
  }
});

router.get(
  '/deposit/offline',
  requireAuth,
  requireRole('player'),
  async (req, res, next) => {
    try {
      const items = await listUserOfflineDeposits(req.user.id);
      const pending = items.find((item) => item.status === 'pending') || null;
      res.json({ ok: true, pending, items });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/deposit/offline',
  requireAuth,
  requireRole('player'),
  (req, res, next) => {
    offlineUpload.single('screenshot')(req, res, (err) => {
      if (!err) return next();
      err.status = err.status || 400;
      if (err.code === 'LIMIT_FILE_SIZE') {
        err.message = 'Screenshot is too large. Use an image under 8 MB.';
      }
      next(err);
    });
  },
  async (req, res, next) => {
    try {
      const settings = await getAppSettings();
      if (!settings.offlinePaymentStatus) {
        return res.status(403).json({
          ok: false,
          error: 'OFFLINE_DISABLED',
          message: 'Manual UPI is currently disabled.',
        });
      }
      const upiId = String(settings.offlineUpiId || '').trim();
      if (!upiId) {
        return res.status(503).json({
          ok: false,
          error: 'OFFLINE_UPI_MISSING',
          message: 'Manual UPI ID is not configured.',
        });
      }
      const amount = Number(req.body.amount);
      const range = validateDepositAmount(settings, amount);
      if (!range.ok) {
        return res.status(400).json({
          ok: false,
          error: 'AMOUNT_OUT_OF_RANGE',
          message: range.message,
        });
      }
      if (!req.file) {
        return res.status(400).json({
          ok: false,
          error: 'NO_SCREENSHOT',
          message: 'Choose payment screenshot',
        });
      }
      const item = await createOfflineDepositRequest({
        userId: req.user.id,
        amount,
        upiId,
        file: req.file,
        req,
      });
      res.status(201).json({
        ok: true,
        item,
        message: 'Payment request submitted for verification',
      });
    } catch (err) {
      next(err);
    }
  }
);

/** Poll deposit order — also re-checks IMB and credits if paid */
router.get(
  '/deposit/:orderId/status',
  requireAuth,
  requireRole('player'),
  async (req, res, next) => {
    try {
      const orderId = Number(req.params.orderId);
      const rows = await query(
        `SELECT id, user_id AS userId, amount, status, pay_url AS payUrl,
                qr_payload AS qrPayload, phonepe_link AS phonepeLink,
                paytm_link AS paytmLink, merchant_id AS merchantId
         FROM payment_orders
         WHERE id = :id AND user_id = :userId
         LIMIT 1`,
        { id: orderId, userId: req.user.id }
      );
      const order = rows[0];
      if (!order) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }

      let providerStatus = null;
      let providerMessage = null;
      if (order.status === 'pending' && order.merchantId !== MERCHANT_UPI_ID) {
        const out = await tryCreditIfImbPaid(orderId);
        providerStatus = out.status || null;
        providerMessage = out.message || null;
        if (out.paid) {
          order.status = 'paid';
        } else if (out.failed) {
          await query(
            `UPDATE payment_orders SET status = 'failed' WHERE id = :id AND status = 'pending'`,
            { id: orderId }
          );
          order.status = 'failed';
        }
      }

      const wallets = await query(
        `SELECT balance FROM wallets WHERE user_id = :userId LIMIT 1`,
        { userId: req.user.id }
      );

      res.json({
        ok: true,
        orderId: order.id,
        amount: Number(order.amount),
        status: order.status,
        providerStatus,
        providerMessage,
        payUrl: order.payUrl,
        qrPayload: order.qrPayload,
        phonepeLink: order.phonepeLink,
        paytmLink: order.paytmLink,
        gateway: order.merchantId === MERCHANT_UPI_ID ? 'merchant_upi' : 'imb',
        balance: wallets[0] ? Number(wallets[0].balance) : 0,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/deposit/:orderId/confirm',
  requireAuth,
  requireRole('player'),
  async (req, res, next) => {
    try {
      const orderId = Number(req.params.orderId);
      const body = z.object({ utr: z.string().min(8).max(35) }).parse(req.body);
      const out = await confirmMerchantUpiDeposit(orderId, req.user.id, body.utr);
      const wallets = await query(
        `SELECT balance FROM wallets WHERE user_id = :userId LIMIT 1`,
        { userId: req.user.id }
      );
      res.json({
        ok: true,
        orderId,
        status: 'paid',
        amount: out.amount,
        balance: wallets[0] ? Number(wallets[0].balance) : out.balance || 0,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/payment-methods', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    await pruneDuplicatePayments(req.user.id);
    const rows = dedupePaymentRows(
      await query(
        `SELECT id, type, label, bank_name AS bankName, account_name AS accountName,
                account_number AS accountNumber, ifsc, upi_id AS upiId
         FROM user_payment_methods
         WHERE user_id = :userId
         ORDER BY id DESC`,
        { userId: req.user.id }
      )
    );
    res.json({ ok: true, items: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/payment-methods', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    const body = z
      .object({
        type: z.enum(['bank', 'upi']),
        bankName: z.string().max(120).optional(),
        accountName: z.string().max(120).optional(),
        accountNumber: z.string().max(40).optional(),
        ifsc: z.string().max(20).optional(),
        upiId: z.string().max(120).optional(),
        label: z.string().max(120).optional(),
      })
      .parse(req.body);

    if (body.type === 'bank') {
      if (!body.accountNumber || !body.ifsc || !body.accountName) {
        return res.status(400).json({
          ok: false,
          error: 'BANK_REQUIRED',
          message: 'Account name, number and IFSC required',
        });
      }
    } else if (!body.upiId || !body.accountName) {
      return res.status(400).json({
        ok: false,
        error: 'UPI_REQUIRED',
        message: 'Name and UPI ID required',
      });
    }

    const saved = await upsertPaymentMethod(req.user.id, body);

    res.status(saved.updated ? 200 : 201).json({
      ok: true,
      updated: saved.updated,
      item: {
        id: saved.id,
        type: body.type,
        label: saved.label,
        bankName: saved.bankName,
        accountName: saved.accountName,
        accountNumber: saved.accountNumber,
        ifsc: saved.ifsc,
        upiId: saved.upiId,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get(
  '/payment-methods/history',
  requireAuth,
  requireRole('player'),
  async (req, res, next) => {
    try {
      const rows = await listPaymentHistory(req.user.id, req.query.limit);
      res.json({
        ok: true,
        items: rows.map((r) => ({
          ...r,
          createdAt: toIso(r.createdAt),
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/withdraw/eligibility', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    const settings = await getAppSettings();
    const w = withdrawPublicConfig(settings);
    const todayCount = await countUserWithdrawsToday(req.user.id);
    const canWithdraw =
      w.status &&
      w.isOpenNow &&
      todayCount < Number(settings.withdrawAllowedPerDay || 1);
    let message = null;
    if (!w.status || !w.isOpenNow) {
      message = settings.withdrawCloseText || 'Cannot withdraw at this time';
    } else if (todayCount >= Number(settings.withdrawAllowedPerDay || 1)) {
      message = `Daily limit reached (${settings.withdrawAllowedPerDay}/day)`;
    }
    res.json({
      ok: true,
      canWithdraw,
      message,
      todayCount,
      allowedPerDay: settings.withdrawAllowedPerDay,
      ...w,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/withdraw', requireAuth, requireRole('player'), async (req, res, next) => {
  try {
    const body = z
      .object({
        amount: z.number().positive().max(500000),
        note: z.string().max(255).optional(),
        upiId: z.string().max(120).optional(),
        accountName: z.string().max(120).optional(),
        accountNumber: z.string().max(40).optional(),
        ifsc: z.string().max(20).optional(),
        bankName: z.string().max(120).optional(),
      })
      .parse(req.body);

    const settings = await getAppSettings();
    const check = await validateWithdrawRequest(settings, body, req.user.id);
    if (!check.ok) {
      return res.status(400).json({
        ok: false,
        error: check.code || 'WITHDRAW_BLOCKED',
        message: check.message,
      });
    }

    const upi = (body.upiId || '').trim();
    const accountNumber = (body.accountNumber || '').trim();
    const ifsc = (body.ifsc || '').trim().toUpperCase();
    const accountName = (body.accountName || '').trim();
    const bankName = (body.bankName || '').trim();

    if (!upi && !(accountNumber && ifsc && accountName)) {
      return res.status(400).json({
        ok: false,
        error: 'PAYOUT_DETAILS_REQUIRED',
        message: 'Provide UPI ID or bank account (name, number, IFSC)',
      });
    }

    const out = await withTransaction(async (conn) => {
      const [wallets] = await conn.execute(
        `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
        [req.user.id]
      );
      const wallet = wallets[0];
      if (!wallet || Number(wallet.balance) < body.amount) {
        const err = new Error('Insufficient wallet balance');
        err.status = 400;
        err.code = 'INSUFFICIENT_FUNDS';
        throw err;
      }
      const balance = Number(wallet.balance) - body.amount;
      await conn.execute(
        `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
        [balance, req.user.id]
      );
      const [wr] = await conn.execute(
        `INSERT INTO withdraw_requests
          (user_id, amount, status, note, upi_id, account_name, account_number, ifsc, bank_name)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        [
          req.user.id,
          body.amount,
          body.note || null,
          upi || null,
          accountName || null,
          accountNumber || null,
          ifsc || null,
          bankName || null,
        ]
      );
      await conn.execute(
        `INSERT INTO wallet_ledger
          (user_id, type, amount, balance_after, note, ref_type, ref_id)
         VALUES (?, 'withdraw', ?, ?, ?, 'withdraw_request', ?)`,
        [
          req.user.id,
          body.amount,
          balance,
          body.note || 'Withdraw request',
          String(wr.insertId),
        ]
      );
      return { balance, withdrawId: wr.insertId };
    });

    await cache.del(`wallet:${req.user.id}`);
    notifyWithdrawEventAsync('requested', out.withdrawId);
    res.status(201).json({
      ok: true,
      ...out,
      status: 'pending',
      message: 'Withdraw request submitted — pending approval',
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
