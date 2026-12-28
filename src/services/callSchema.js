const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');

/** Mirrors migration 043 so a deploy without `migrate` cannot break calls. */
async function applyCallSchema() {
  if (!(await columnExists('call_invites', 'end_reason'))) {
    await query(
      `ALTER TABLE call_invites
         ADD COLUMN end_reason VARCHAR(16) NULL,
         ADD COLUMN connected_at DATETIME NULL,
         ADD COLUMN ended_at DATETIME NULL,
         ADD COLUMN logged_at DATETIME NULL,
         ADD KEY idx_call_invites_status_created (status, created_at)`
    );
  }
  if (!(await columnExists('chat_messages', 'kind'))) {
    await query(
      `ALTER TABLE chat_messages
         ADD COLUMN kind ENUM('message','call') NOT NULL DEFAULT 'message' AFTER sender_id,
         ADD COLUMN call_id VARCHAR(32) NULL,
         ADD COLUMN call_outcome VARCHAR(16) NULL,
         ADD COLUMN call_duration_sec INT UNSIGNED NULL,
         ADD UNIQUE KEY uq_messages_call_id (call_id)`
    );
  }
  if (!(await columnExists('call_invites', 'media'))) {
    await query(`ALTER TABLE call_invites ADD COLUMN media VARCHAR(12) NULL`);
  }
  if (!(await columnExists('call_invites', 'caller_seen_at'))) {
    await query(
      `ALTER TABLE call_invites
         ADD COLUMN caller_seen_at DATETIME NULL,
         ADD COLUMN callee_seen_at DATETIME NULL`
    );
  }
  if (!(await columnExists('device_tokens', 'call_ui'))) {
    await query(
      `ALTER TABLE device_tokens ADD COLUMN call_ui TINYINT(1) NOT NULL DEFAULT 0`
    );
  }
}

const ensureCallSchema = memoizeSchema(applyCallSchema);

module.exports = { ensureCallSchema };
