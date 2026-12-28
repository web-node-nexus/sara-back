const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');
const { ensureCallSchema } = require('./callSchema');

/** Mirrors migration 044 so a deploy without `migrate` still gets single-device ringing. */
async function applyDeviceSchema() {
  await ensureCallSchema();
  if (!(await columnExists('device_tokens', 'device_id'))) {
    await query(
      `ALTER TABLE device_tokens
         ADD COLUMN device_id VARCHAR(64) NULL,
         ADD KEY idx_device_tokens_user_device (user_id, device_id)`
    );
  }
  if (!(await columnExists('users', 'primary_device_id'))) {
    await query(`ALTER TABLE users ADD COLUMN primary_device_id VARCHAR(64) NULL`);
  }
}

const ensureDeviceSchema = memoizeSchema(applyDeviceSchema);

module.exports = { ensureDeviceSchema };
