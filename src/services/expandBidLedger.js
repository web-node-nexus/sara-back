/**
 * Old bulk submits wrote one wallet_ledger row for many bids.
 * Passbook should show each bid separately, including those older rows.
 */

const { query } = require('../config/db');
const { buildBidLedgerNote } = require('./bidLedgerNote');

function parseNote(note) {
  const raw = String(note || '').trim();
  if (!raw.startsWith('#bid|')) return null;
  const parts = raw.split('|');
  if (parts.length < 6) return null;
  return {
    marketName: parts[1] || '',
    gameName: parts[2] || '',
    session: parts[3] === 'close' ? 'close' : 'open',
    numbers: String(parts[4] || '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean),
    line: parts[5] || 'main',
  };
}

function isCombinedBidRow(row) {
  if (String(row.type) !== 'bid') return false;
  if (row.refId) return false;
  const parsed = parseNote(row.note);
  if (!parsed) return false;
  if (parsed.numbers.length > 1) return true;
  return parsed.numbers.some((n) => /^\+\d+$/.test(n));
}

function lineFromMarketId(marketId) {
  const id = String(marketId || '');
  if (id.startsWith('starline-')) return 'starline';
  if (id.startsWith('jackpot-')) return 'jackpot';
  return 'main';
}

async function expandBidLedgerRows(userId, rows) {
  const combined = rows.filter(isCombinedBidRow);
  if (!combined.length) return rows;

  const times = combined
    .map((r) => new Date(r.createdAt).getTime())
    .filter((n) => Number.isFinite(n));
  if (!times.length) return rows;

  const minTs = new Date(Math.min(...times) - 2 * 60 * 1000);
  const maxTs = new Date(Math.max(...times) + 2 * 60 * 1000);
  const bids = await query(
    `SELECT id, market_id AS marketId, market_name AS marketName,
            game_id AS gameId, game_name AS gameName,
            number_value AS number, points, session, created_at AS createdAt
     FROM bids
     WHERE user_id = :userId
       AND created_at >= :fromTs
       AND created_at <= :toTs
     ORDER BY id ASC`,
    {
      userId,
      fromTs: minTs.toISOString().slice(0, 19).replace('T', ' '),
      toTs: maxTs.toISOString().slice(0, 19).replace('T', ' '),
    }
  );

  const used = new Set();
  const out = [];

  for (const row of rows) {
    if (!isCombinedBidRow(row)) {
      out.push(row);
      continue;
    }

    const parsed = parseNote(row.note);
    const rowTs = new Date(row.createdAt).getTime();
    const amount = Math.abs(Number(row.amount) || 0);
    const candidates = bids.filter((b) => {
      if (used.has(b.id)) return false;
      const ts = new Date(b.createdAt).getTime();
      if (Math.abs(ts - rowTs) > 15_000) return false;
      if (
        parsed.gameName &&
        String(b.gameName || '').toLowerCase() !== parsed.gameName.toLowerCase()
      ) {
        return false;
      }
      if (
        parsed.marketName &&
        String(b.marketName || '').toLowerCase() !==
          parsed.marketName.toLowerCase()
      ) {
        return false;
      }
      return true;
    });

    const sum = candidates.reduce((s, b) => s + Number(b.points || 0), 0);
    if (candidates.length < 2 || Math.abs(sum - amount) > 0.009) {
      out.push(row);
      continue;
    }

    for (const b of candidates) used.add(b.id);

    // Newest bid first, matching passbook order. Walk balances backward
    // from the combined row's balance_after.
    const newestFirst = [...candidates].sort((a, b) => Number(b.id) - Number(a.id));
    let after = Number(row.balanceAfter);
    const expanded = newestFirst.map((b) => {
      const points = Math.round(Number(b.points || 0) * 100) / 100;
      const item = {
        id: `${row.id}-${b.id}`,
        type: 'bid',
        amount: points,
        balanceAfter: Math.round(after * 100) / 100,
        note: buildBidLedgerNote({
          marketName: b.marketName,
          gameName: b.gameName,
          session:
            b.session === 'close'
              ? 'close'
              : b.session === 'open'
                ? 'open'
                : 'jodi',
          numbers: [b.number],
          line: lineFromMarketId(b.marketId),
        }),
        refType: 'bids',
        refId: String(b.id),
        createdAt: b.createdAt || row.createdAt,
      };
      after = Math.round((after + points) * 100) / 100;
      return item;
    });
    out.push(...expanded);
  }

  return out;
}

module.exports = { expandBidLedgerRows };
