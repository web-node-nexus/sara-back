const { withTransaction, query } = require('../../config/db');
const cache = require('../../config/redis');
const { checkOrderStatus } = require('../payments/imb');
const { notifySystemEventAsync } = require('../../services/notificationService');

async function creditDepositFromOrder(orderId, imbRef, note) {
  return withTransaction(async (conn) => {
    const [orders] = await conn.execute(
      `SELECT id, user_id, amount, status FROM payment_orders
       WHERE id = ? FOR UPDATE`,
      [orderId]
    );
    const order = orders[0];
    if (!order) return { skipped: true };
    if (order.status === 'paid') return { alreadyPaid: true };
    if (order.status !== 'pending') {
      return { skipped: true, reason: order.status };
    }

    const [wallets] = await conn.execute(
      `SELECT balance, version FROM wallets WHERE user_id = ? FOR UPDATE`,
      [order.user_id]
    );
    const wallet = wallets[0];
    if (!wallet) {
      const err = new Error('Wallet missing');
      err.status = 404;
      throw err;
    }
    const balance = Number(wallet.balance) + Number(order.amount);
    await conn.execute(
      `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
      [balance, order.user_id]
    );
    await conn.execute(
      `INSERT INTO wallet_ledger
        (user_id, type, amount, balance_after, note, ref_type, ref_id)
       VALUES (?, 'deposit', ?, ?, ?, 'payment_order', ?)`,
      [
        order.user_id,
        order.amount,
        balance,
        note || 'IMB merchant deposit',
        String(orderId),
      ]
    );
    await conn.execute(
      `UPDATE payment_orders SET status = 'paid', imb_ref = COALESCE(imb_ref, ?)
       WHERE id = ? AND status = 'pending'`,
      [imbRef || null, orderId]
    );
    await cache.del(`wallet:${order.user_id}`);
    return { credited: true, balance, userId: order.user_id, amount: Number(order.amount) };
  });
}

/**
 * Only credits when IMB check-order-status is Success/Completed.
 * Safe to call from webhook, poll API, or reconcile job.
 */
async function confirmMerchantUpiDeposit(orderId, userId, utrRaw) {
  const { isValidUtr, normalizeUtr, MERCHANT_UPI_ID } = require('../payments/merchantUpi');
  const utr = normalizeUtr(utrRaw);
  if (!isValidUtr(utr)) {
    const err = new Error('Enter the UTR / UPI reference from the payment success screen');
    err.status = 400;
    err.code = 'INVALID_UTR';
    throw err;
  }

  const rows = await query(
    `SELECT id, user_id AS userId, amount, status, merchant_id AS merchantId
     FROM payment_orders WHERE id = :id LIMIT 1`,
    { id: orderId }
  );
  const order = rows[0];
  if (!order || Number(order.userId) !== Number(userId)) {
    const err = new Error('Order not found');
    err.status = 404;
    throw err;
  }
  if (order.merchantId !== MERCHANT_UPI_ID) {
    const err = new Error('This order is not a merchant UPI payment');
    err.status = 400;
    throw err;
  }
  if (order.status === 'paid') {
    return { paid: true, alreadyPaid: true, amount: Number(order.amount) };
  }
  if (order.status !== 'pending') {
    const err = new Error('This payment can no longer be confirmed');
    err.status = 409;
    throw err;
  }

  const used = await query(
    `SELECT id FROM payment_orders WHERE imb_ref = :utr AND id <> :id LIMIT 1`,
    { utr, id: orderId }
  );
  if (used[0]) {
    const err = new Error('This UTR is already used');
    err.status = 409;
    err.code = 'UTR_USED';
    throw err;
  }

  try {
    const result = await creditDepositFromOrder(orderId, utr, 'Merchant UPI deposit');
    if (result.credited && result.userId) {
      notifySystemEventAsync({
        userId: result.userId,
        kind: 'deposit',
        title: 'Deposit Successful',
        message: `Rs.${Number(result.amount || order.amount).toLocaleString('en-IN')} credited to your wallet.`,
      });
    }
    return {
      paid: true,
      credited: !!result.credited,
      alreadyPaid: !!result.alreadyPaid,
      amount: result.amount ?? Number(order.amount),
      balance: result.balance,
    };
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      const dup = new Error('This UTR is already used');
      dup.status = 409;
      dup.code = 'UTR_USED';
      throw dup;
    }
    throw err;
  }
}

async function tryCreditIfImbPaid(orderId) {
  let verified;
  try {
    const rows = await query(
      `SELECT check_link AS checkLink, merchant_id AS merchantId
       FROM payment_orders WHERE id = :id LIMIT 1`,
      { id: orderId }
    );
    if (rows[0]?.merchantId === 'MERCHANT_UPI') {
      return {
        credited: false,
        paid: false,
        failed: false,
        status: 'PENDING',
        message: 'Waiting for UPI confirmation',
      };
    }
    verified = await checkOrderStatus(orderId, {
      checkLink: rows[0]?.checkLink || null,
    });
  } catch (err) {
    // DNS / network blips must not 500 the poll — keep pending so app retries
    console.error(
      `[deposit] checkOrderStatus ${orderId}:`,
      err.message || err
    );
    return {
      credited: false,
      paid: false,
      failed: false,
      status: 'NETWORK_ERROR',
      message: err.message || 'IMB unreachable',
    };
  }
  if (verified.failed) {
    return {
      credited: false,
      paid: false,
      failed: true,
      status: verified.status,
      message: verified.message || null,
    };
  }
  if (!verified.paid) {
    return {
      credited: false,
      paid: false,
      failed: false,
      status: verified.status,
      message: verified.message || null,
    };
  }
  const result = await creditDepositFromOrder(
    orderId,
    verified.utr || String(orderId)
  );
  if (result.credited && result.userId) {
    notifySystemEventAsync({
      userId: result.userId,
      kind: 'deposit',
      title: 'Deposit Successful',
      message: `Rs.${Number(result.amount || verified.amount || 0).toLocaleString('en-IN')} credited to your wallet.`,
    });
  }
  return {
    ...result,
    paid: true,
    failed: false,
    status: verified.status,
    message: verified.message || null,
    amount: result.amount ?? verified.amount,
  };
}

module.exports = {
  creditDepositFromOrder,
  tryCreditIfImbPaid,
  confirmMerchantUpiDeposit,
};
