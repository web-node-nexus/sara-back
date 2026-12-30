const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { getAppSettings } = require('./appSettings');

async function walletBalance(userId) {
  const rows = await query(
    `SELECT balance FROM wallets WHERE user_id = :userId LIMIT 1`,
    { userId }
  );
  return Number(rows[0]?.balance || 0);
}

async function creditWelcomeBonus(userId) {
  const settings = await getAppSettings();
  const amount = Math.max(0, Number(settings.welcomeBonus || 0));
  if (!(amount > 0)) {
    await query(
      `INSERT INTO wallets (user_id, balance) VALUES (:userId, 0)
       ON DUPLICATE KEY UPDATE user_id = user_id`,
      { userId }
    );
    return { amount: 0, balance: await walletBalance(userId) };
  }

  const out = await withTransaction(async (conn) => {
    const [existing] = await conn.execute(
      `SELECT id FROM wallet_ledger
       WHERE user_id = ? AND ref_type = 'welcome_bonus'
       LIMIT 1`,
      [userId]
    );
    if (existing[0]) {
      const [wallets] = await conn.execute(
        `SELECT balance FROM wallets WHERE user_id = ? LIMIT 1`,
        [userId]
      );
      return {
        amount: 0,
        balance: Number(wallets[0]?.balance || 0),
        skipped: true,
      };
    }

    await conn.execute(
      `INSERT INTO wallets (user_id, balance) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance)`,
      [userId, amount]
    );
    const [wallets] = await conn.execute(
      `SELECT balance FROM wallets WHERE user_id = ? LIMIT 1`,
      [userId]
    );
    const balance = Number(wallets[0]?.balance || amount);
    await conn.execute(
      `INSERT INTO wallet_ledger
        (user_id, type, amount, balance_after, note, ref_type)
       VALUES (?, 'deposit', ?, ?, 'Welcome bonus', 'welcome_bonus')`,
      [userId, amount, balance]
    );
    return { amount, balance };
  });

  try {
    await cache.del(`wallet:${userId}`);
  } catch {
    // Cache is optional; ledger credit already committed.
  }
  return out;
}

module.exports = { creditWelcomeBonus };
