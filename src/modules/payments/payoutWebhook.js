const express = require('express');
const { query } = require('../../config/db');
const { checkPayoutStatus } = require('./imb');
const { markPayoutPaid, failPayout } = require('../../services/withdrawals');

const router = express.Router();

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = Buffer.isBuffer(req.body)
    ? req.body.toString('utf8')
    : String(req.body || '');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const params = new URLSearchParams(raw);
    const obj = {};
    for (const [k, v] of params.entries()) obj[k] = v;
    return obj;
  }
}

router.post(
  '/',
  express.urlencoded({ extended: true }),
  express.json({ limit: '1mb' }),
  express.text({ type: '*/*', limit: '1mb' }),
  async (req, res, next) => {
    try {
      const payload = parseBody(req);
      const data = payload.data || payload;
      const clientRef =
        data.client_ref_id ||
        data.reference_id ||
        data.refrence ||
        payload.client_ref_id ||
        payload.RequestId;
      const statusRaw = String(
        data.status || payload.status || ''
      ).toLowerCase();

      if (!clientRef) {
        return res.status(200).json({ ok: false, error: 'NO_REF' });
      }

      const rows = await query(
        `SELECT * FROM withdraw_requests
         WHERE client_ref_id = :ref OR id = :id
         LIMIT 1`,
        {
          ref: String(clientRef),
          id: Number(String(clientRef).replace(/\D/g, '')) || 0,
        }
      );
      const wr = rows[0];
      if (!wr) {
        return res.status(200).json({ ok: false, error: 'NOT_FOUND' });
      }
      if (wr.status === 'paid' || wr.status === 'rejected') {
        return res.status(200).json({ ok: true, already: wr.status });
      }

      // The webhook is unsigned: only the gateway's CheckStatus may trigger a
      // refund. If CheckStatus is unreachable, the reconcile job retries later.
      let paid = false;
      let failed = false;
      try {
        const checked = await checkPayoutStatus(wr.client_ref_id || clientRef);
        paid = checked.paid;
        failed = checked.failed;
      } catch {
        paid = statusRaw === 'success';
      }

      if (paid) {
        await markPayoutPaid(wr.id, data.txn_id || data.utr_no || null);
        return res.status(200).json({ ok: true, status: 'paid' });
      }

      if (failed) {
        await failPayout(wr.id, String(data.status || 'Fail'));
        return res.status(200).json({ ok: true, status: 'rejected' });
      }

      res.status(200).json({ ok: true, status: 'ignored', rawStatus: statusRaw });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
