const { query } = require('../config/db');

async function columnExists(table, column) {
  const rows = await query(
    `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND COLUMN_NAME = :column`,
    { table, column }
  );
  return Number(rows[0]?.n || 0) > 0;
}

/**
 * Memoize an async schema guard; a failed attempt is retried on the next call.
 */
function memoizeSchema(apply) {
  let pending = null;
  return function ensure() {
    if (!pending) {
      pending = apply().catch((err) => {
        pending = null;
        throw err;
      });
    }
    return pending;
  };
}

module.exports = { columnExists, memoizeSchema };
