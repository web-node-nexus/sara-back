/**
 * Keep passbook bid rows in sync with the live bids table.
 * After an admin bid update, the original debit row must show the new
 * number and points — no leftover "Bid update" adjust line.
 */

const { query, withTransaction } = require('../config/db');
const { buildBidLedgerNote } = require('./bidLedgerNote');

const SAME_SUBMIT_MS = 15_000;

function lineFromMarketId(marketId) {
  const id = String(marketId || '');
  if (id.startsWith('starline-')) return 'starline';
  if (id.startsWith('jackpot-')) return 'jackpot';
  return 'main';
}

function sessionOf(bid) {
  if (bid.session === 'close' || bid.session === 'open') return bid.session;
  return 'jodi';
}

function noteForBid(bid, numbers) {
  return buildBidLedgerNote({
    marketName: bid.marketName || bid.market_name,
    gameName: bid.gameName || bid.game_name,
    session: sessionOf(bid),
    numbers: numbers || [String(bid.number || bid.number_value || '')],
    line: lineFromMarketId(bid.marketId || bid.market_id),
  });
}

function parseNote(note) {
  const raw = String(note || '').trim();
  if (!raw.startsWith('#bid|')) return null;
  const parts = raw.split('|');
  if (parts.length < 6) return null;
  return {
    marketName: parts[1] || '',
    gameName: parts[2] || '',
    session: parts[3] || '',
    numbers: String(parts[4] || '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean),
    line: parts[5] || 'main',
  };
}

function isCombinedBidRow(row) {
  if (String(row.type) !== 'bid') return false;
  if (row.ref_id || row.refId) return false;
  const parsed = parseNote(row.note);
  if (!parsed) return false;
  if (parsed.numbers.length > 1) return true;
  return parsed.numbers.some((n) => /^\+\d+$/.test(n));
}

function signedDelta(type, amount) {
  const n = Number(amount) || 0;
  if (type === 'deposit' || type === 'win') return Math.abs(n);
  if (type === 'withdraw' || type === 'bid') return -Math.abs(n);
  if (type === 'adjust') return n;
  return n;
}

function isBidUpdateAdjust(row) {
  if (String(row.type) !== 'adjust') return false;
  if (String(row.ref_type || row.refType || '') === 'bid_update') return true;
  return /^Bid update #\d+/i.test(String(row.note || '').trim());
}

async function rebuildBalances(conn, userId) {
  const [wallets] = await conn.execute(
    `SELECT balance FROM wallets WHERE user_id = ? LIMIT 1`,
    [userId]
  );
  let after = Number(wallets[0]?.balance || 0);
  const [rows] = await conn.execute(
    `SELECT id, type, amount FROM wallet_ledger WHERE user_id = ? ORDER BY id DESC`,
    [userId]
  );
  for (const row of rows) {
    const rounded = Math.round(after * 100) / 100;
    await conn.execute(
      `UPDATE wallet_ledger SET balance_after = ? WHERE id = ?`,
      [rounded, row.id]
    );
    after = Math.round((after - signedDelta(row.type, row.amount)) * 100) / 100;
  }
}

function mapBid(row) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id || row.userId),
    marketId: row.market_id || row.marketId,
    marketName: row.market_name || row.marketName,
    gameName: row.game_name || row.gameName,
    number: String(row.number_value || row.number || ''),
    points: Math.round(Number(row.points) * 100) / 100,
    session: row.session,
    createdAt: row.created_at || row.createdAt,
  };
}

async function loadBid(conn, bidId) {
  const [rows] = await conn.execute(
    `SELECT id, user_id, market_id, market_name, game_name,
            number_value, points, session, created_at
     FROM bids WHERE id = ? LIMIT 1`,
    [bidId]
  );
  return rows[0] ? mapBid(rows[0]) : null;
}

async function findSingleLedgerRow(conn, bid) {
  const [byRef] = await conn.execute(
    `SELECT id, amount, note, ref_id, created_at
     FROM wallet_ledger
     WHERE user_id = ? AND type = 'bid'
       AND ref_type = 'bids' AND ref_id = ?
     ORDER BY id ASC
     LIMIT 1`,
    [bid.userId, String(bid.id)]
  );
  if (byRef[0]) return byRef[0];

  const created = bid.createdAt ? new Date(bid.createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) return null;
  const from = new Date(created.getTime() - SAME_SUBMIT_MS);
  const to = new Date(created.getTime() + SAME_SUBMIT_MS);
  const [near] = await conn.execute(
    `SELECT id, amount, note, ref_id, created_at
     FROM wallet_ledger
     WHERE user_id = ? AND type = 'bid'
       AND created_at >= ? AND created_at <= ?
     ORDER BY id ASC`,
    [bid.userId, from, to]
  );
  const singles = near.filter((row) => !isCombinedBidRow(row));
  const sameGame = singles.filter((row) => {
    if (row.ref_id && String(row.ref_id) !== String(bid.id)) return false;
    const parsed = parseNote(row.note);
    if (!parsed) return true;
    return (
      parsed.marketName.toLowerCase() ===
        String(bid.marketName || '').toLowerCase() &&
      parsed.gameName.toLowerCase() === String(bid.gameName || '').toLowerCase()
    );
  });
  if (sameGame.length === 1) return sameGame[0];
  const byAmount = sameGame.find(
    (row) => Math.abs(Number(row.amount) - Number(bid.points)) < 0.01
  );
  if (byAmount) return byAmount;
  const parsedMatch = sameGame.find((row) => {
    const parsed = parseNote(row.note);
    return parsed && parsed.numbers.includes(String(bid.number));
  });
  return parsedMatch || null;
}

async function findCombinedLedgerRow(conn, bid) {
  const created = bid.createdAt ? new Date(bid.createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) return null;
  const from = new Date(created.getTime() - SAME_SUBMIT_MS);
  const to = new Date(created.getTime() + SAME_SUBMIT_MS);
  const [near] = await conn.execute(
    `SELECT id, amount, note, ref_id, created_at
     FROM wallet_ledger
     WHERE user_id = ? AND type = 'bid'
       AND (ref_id IS NULL OR ref_id = '')
       AND created_at >= ? AND created_at <= ?
     ORDER BY id ASC`,
    [bid.userId, from, to]
  );
  return near.find((row) => isCombinedBidRow(row)) || null;
}

async function siblingBids(conn, bid) {
  const created = bid.createdAt ? new Date(bid.createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) return [bid];
  const from = new Date(created.getTime() - SAME_SUBMIT_MS);
  const to = new Date(created.getTime() + SAME_SUBMIT_MS);
  const [rows] = await conn.execute(
    `SELECT id, user_id, market_id, market_name, game_name,
            number_value, points, session, created_at
     FROM bids
     WHERE user_id = ?
       AND market_id = ?
       AND game_name = ?
       AND created_at >= ? AND created_at <= ?
     ORDER BY id ASC`,
    [bid.userId, bid.marketId, bid.gameName, from, to]
  );
  return rows.map(mapBid);
}

async function deleteBidUpdateAdjusts(conn, userId, bidId) {
  await conn.execute(
    `DELETE FROM wallet_ledger
     WHERE user_id = ?
       AND type = 'adjust'
       AND (
         (ref_type = 'bid_update' AND ref_id = ?)
         OR note = ?
       )`,
    [userId, String(bidId), `Bid update #${bidId}`]
  );
}

/**
 * Rewrite the original bid ledger row(s) to the live bid values.
 * Call inside the same transaction as the bid UPDATE.
 */
async function syncBidLedgerAfterUpdate(conn, bidId) {
  const bid = await loadBid(conn, bidId);
  if (!bid) return { synced: false };

  await deleteBidUpdateAdjusts(conn, bid.userId, bid.id);

  const single = await findSingleLedgerRow(conn, bid);
  if (single && !isCombinedBidRow(single)) {
    await conn.execute(
      `UPDATE wallet_ledger
       SET amount = ?, note = ?, ref_type = 'bids', ref_id = ?
       WHERE id = ?`,
      [bid.points, noteForBid(bid), String(bid.id), single.id]
    );
  } else {
    const combined = single && isCombinedBidRow(single)
      ? single
      : await findCombinedLedgerRow(conn, bid);
    if (combined) {
      const siblings = await siblingBids(conn, bid);
      const total = siblings.reduce((sum, b) => sum + Number(b.points), 0);
      await conn.execute(
        `UPDATE wallet_ledger SET amount = ?, note = ? WHERE id = ?`,
        [
          Math.round(total * 100) / 100,
          noteForBid(
            bid,
            siblings.map((b) => b.number)
          ),
          combined.id,
        ]
      );
    }
  }

  await rebuildBalances(conn, bid.userId);
  return { synced: true, userId: bid.userId };
}

async function userHasStaleBidLedger(userId) {
  const adjusts = await query(
    `SELECT id FROM wallet_ledger
     WHERE user_id = :userId AND type = 'adjust'
       AND (ref_type = 'bid_update' OR note LIKE 'Bid update #%')
     LIMIT 1`,
    { userId }
  );
  if (adjusts.length) return true;

  const rows = await query(
    `SELECT l.id, l.amount, l.note, l.ref_id AS refId,
            b.number_value AS number, b.points, b.market_id AS marketId,
            b.market_name AS marketName, b.game_name AS gameName, b.session
     FROM wallet_ledger l
     INNER JOIN bids b
       ON l.ref_type = 'bids' AND l.ref_id = CAST(b.id AS CHAR) AND l.type = 'bid'
     WHERE l.user_id = :userId
     LIMIT 400`,
    { userId }
  );
  for (const row of rows) {
    const points = Math.round(Number(row.points) * 100) / 100;
    if (Math.abs(Number(row.amount) - points) > 0.009) return true;
    const parsed = parseNote(row.note);
    if (!parsed || parsed.numbers.join(',') !== String(row.number)) return true;
  }

  const combined = await query(
    `SELECT id, amount, note, created_at AS createdAt
     FROM wallet_ledger
     WHERE user_id = :userId AND type = 'bid'
       AND (ref_id IS NULL OR ref_id = '')
     LIMIT 200`,
    { userId }
  );
  for (const row of combined) {
    if (!isCombinedBidRow(row)) continue;
    const parsed = parseNote(row.note);
    if (!parsed) continue;
    const created = new Date(row.createdAt).getTime();
    if (!Number.isFinite(created)) continue;
    const from = new Date(created - SAME_SUBMIT_MS)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const to = new Date(created + SAME_SUBMIT_MS)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const siblings = await query(
      `SELECT number_value AS number, points
       FROM bids
       WHERE user_id = :userId
         AND market_name = :marketName
         AND game_name = :gameName
         AND created_at >= :fromTs AND created_at <= :toTs
       ORDER BY id ASC`,
      {
        userId,
        marketName: parsed.marketName,
        gameName: parsed.gameName,
        fromTs: from,
        toTs: to,
      }
    );
    if (siblings.length < 2) continue;
    const sum = siblings.reduce((s, b) => s + Number(b.points || 0), 0);
    if (Math.abs(sum - Number(row.amount)) > 0.009) return true;
    const live = siblings.map((b) => String(b.number)).join(',');
    if (
      !parsed.numbers.some((n) => n.startsWith('+')) &&
      parsed.numbers.join(',') !== live
    ) {
      return true;
    }
  }
  return false;
}

async function repairCombinedRows(conn, userId) {
  const [rows] = await conn.execute(
    `SELECT id, amount, note, created_at, ref_id, type
     FROM wallet_ledger
     WHERE user_id = ? AND type = 'bid'
       AND (ref_id IS NULL OR ref_id = '')`,
    [userId]
  );
  for (const row of rows) {
    if (!isCombinedBidRow(row)) continue;
    const parsed = parseNote(row.note);
    if (!parsed) continue;
    const created = row.created_at ? new Date(row.created_at) : null;
    if (!created || Number.isNaN(created.getTime())) continue;
    const from = new Date(created.getTime() - SAME_SUBMIT_MS);
    const to = new Date(created.getTime() + SAME_SUBMIT_MS);
    const [siblings] = await conn.execute(
      `SELECT id, user_id, market_id, market_name, game_name,
              number_value, points, session, created_at
       FROM bids
       WHERE user_id = ?
         AND market_name = ?
         AND game_name = ?
         AND created_at >= ? AND created_at <= ?
       ORDER BY id ASC`,
      [userId, parsed.marketName, parsed.gameName, from, to]
    );
    if (siblings.length < 2) continue;
    const mapped = siblings.map(mapBid);
    const total = mapped.reduce((sum, b) => sum + Number(b.points), 0);
    await conn.execute(
      `UPDATE wallet_ledger SET amount = ?, note = ? WHERE id = ?`,
      [
        Math.round(total * 100) / 100,
        noteForBid(
          mapped[0],
          mapped.map((b) => b.number)
        ),
        row.id,
      ]
    );
  }
}

async function repairUserBidLedger(userId) {
  const stale = await userHasStaleBidLedger(userId);
  if (!stale) return false;

  await withTransaction(async (conn) => {
    const [adjusts] = await conn.execute(
      `SELECT id, note, ref_id FROM wallet_ledger
       WHERE user_id = ? AND type = 'adjust'
         AND (ref_type = 'bid_update' OR note LIKE 'Bid update #%')`,
      [userId]
    );
    const bidIds = new Set();
    for (const row of adjusts) {
      const fromRef = Number(row.ref_id);
      if (fromRef) bidIds.add(fromRef);
      const m = String(row.note || '').match(/Bid update #(\d+)/i);
      if (m) bidIds.add(Number(m[1]));
    }

    const [staleBids] = await conn.execute(
      `SELECT b.id
       FROM bids b
       INNER JOIN wallet_ledger l
         ON l.user_id = b.user_id AND l.type = 'bid'
        AND l.ref_type = 'bids' AND l.ref_id = CAST(b.id AS CHAR)
       WHERE b.user_id = ?
         AND (l.amount <> b.points OR l.note NOT LIKE CONCAT('%|', b.number_value, '|%'))`,
      [userId]
    );
    for (const row of staleBids) bidIds.add(Number(row.id));

    if (!bidIds.size && adjusts.length) {
      await conn.execute(
        `DELETE FROM wallet_ledger
         WHERE user_id = ? AND type = 'adjust'
           AND (ref_type = 'bid_update' OR note LIKE 'Bid update #%')`,
        [userId]
      );
    }

    for (const id of bidIds) {
      await syncBidLedgerAfterUpdate(conn, id);
    }

    await repairCombinedRows(conn, userId);
    await rebuildBalances(conn, userId);
  });

  return true;
}

module.exports = {
  syncBidLedgerAfterUpdate,
  repairUserBidLedger,
  isBidUpdateAdjust,
};
