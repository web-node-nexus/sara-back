/**
 * Add Fund by support staff (provider) or admin from the support app.
 * Credits the wallet, tells the player, and alerts every other admin so
 * manual credits never go unnoticed.
 */
const { query } = require('../config/db');
const { adjustPlayerWallet } = require('./walletAdjust');
const { notifyAdminActivity } = require('./pushNotifications');
const { alertAdmins } = require('./adminAlerts');

function inr(n) {
  const v = Number(n || 0);
  return `₹${v.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function loadActiveStaff(actorId, action = 'add funds') {
  const rows = await query(
    `SELECT id, name, role, status FROM users
     WHERE id = :id AND role IN ('admin', 'provider') LIMIT 1`,
    { id: actorId }
  );
  const staff = rows[0];
  if (!staff || staff.status !== 'active') {
    throw httpError(403, 'FORBIDDEN', `Your account cannot ${action}`);
  }
  return staff;
}

/**
 * @param {{ userId: number, amount: number, note?: string, actorId: number, allowDuplicate?: boolean }} input
 */
async function addFundByStaff({ userId, amount, note, actorId, allowDuplicate = false }) {
  const staff = await loadActiveStaff(actorId);
  const staffName = staff.name || (staff.role === 'admin' ? 'Admin' : 'Support');
  const extra = String(note || '').trim();
  const ledgerNote = `Fund added by ${staffName}${extra ? ` · ${extra}` : ''}`;

  const out = await adjustPlayerWallet({
    userId,
    amount,
    direction: 'credit',
    note: ledgerNote,
    actorId: staff.id,
    guardDuplicate: !allowDuplicate,
  });

  const [player] = await query(
    `SELECT name, phone FROM users WHERE id = :id LIMIT 1`,
    { id: userId }
  );
  const who = player?.phone ? `${player.name} (${player.phone})` : player?.name || `User #${userId}`;

  notifyAdminActivity(userId, {
    title: 'Amount added',
    body: `${inr(out.amount)} has been added to your wallet. New balance: ${inr(out.balance)}`,
    activity: 'balance_credit',
    kind: 'deposit',
    extra: { amount: out.amount, balance: out.balance, direction: 'credit' },
  });
  alertAdmins({
    title: 'Fund added by support',
    body: `${staffName} added ${inr(out.amount)} to ${who}. New balance: ${inr(out.balance)}`,
    data: {
      type: 'fund_added',
      userId: String(userId),
      amount: String(out.amount),
      ledgerId: String(out.ledgerId),
    },
    excludeUserId: staff.id,
  }).catch((err) => console.error('[staff-funds] admin alert:', err.message));

  return { ...out, staffName };
}

/**
 * Deduct money from a player's wallet. Recorded in the ledger with the staff
 * member, shown to the player, and reported to every other admin.
 * @param {{ userId: number, amount: number, note?: string, actorId: number, allowDuplicate?: boolean }} input
 */
async function deductFundByStaff({ userId, amount, note, actorId, allowDuplicate = false }) {
  const staff = await loadActiveStaff(actorId, 'deduct funds');
  const staffName = staff.name || (staff.role === 'admin' ? 'Admin' : 'Support');
  const extra = String(note || '').trim();
  const ledgerNote = `Fund deducted by ${staffName}${extra ? ` · ${extra}` : ''}`;

  const out = await adjustPlayerWallet({
    userId,
    amount,
    direction: 'debit',
    note: ledgerNote,
    actorId: staff.id,
    guardDuplicate: !allowDuplicate,
  });

  notifyAdminActivity(userId, {
    title: 'Amount deducted',
    body: `${inr(out.amount)} has been deducted from your wallet. New balance: ${inr(out.balance)}`,
    activity: 'balance_debit',
    kind: 'withdraw',
    extra: { amount: out.amount, balance: out.balance, direction: 'debit' },
  });

  // The deduction is committed; a failed alert must not look like a failed debit.
  (async () => {
    const [player] = await query(
      `SELECT name, phone FROM users WHERE id = :id LIMIT 1`,
      { id: userId }
    );
    const who = player?.phone ? `${player.name} (${player.phone})` : player?.name || `User #${userId}`;
    await alertAdmins({
      title: 'Fund deducted by support',
      body: `${staffName} deducted ${inr(out.amount)} from ${who}. New balance: ${inr(out.balance)}`,
      data: {
        type: 'fund_deducted',
        userId: String(userId),
        amount: String(out.amount),
        ledgerId: String(out.ledgerId),
      },
      excludeUserId: staff.id,
    });
  })().catch((err) => console.error('[staff-funds] admin alert:', err.message));

  return { ...out, staffName };
}

module.exports = { addFundByStaff, deductFundByStaff };
