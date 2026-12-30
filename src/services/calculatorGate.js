const { query } = require('../config/db');
const cache = require('../config/redis');

const DEFAULTS = {
  gateEnabled: false,
  triggerValue: 16,
  unlockAction: 'app',
  allowAdd: true,
  allowSub: true,
  allowMul: false,
  allowDiv: false,
  maxAttempts: 0,
  lockMinutes: 5,
  showOnResume: true,
  superadminOnly: false,
  visualTheme: 'neon',
  displayMode: 'fullscreen',
};

function rowId(target) {
  return String(target || '').toLowerCase() === 'provider' ? 2 : 1;
}

function cacheKey(target) {
  return `calculator:gate:v2:${rowId(target)}`;
}

function mapRow(row) {
  if (!row) return { ...DEFAULTS };
  return {
    gateEnabled: !!row.gate_enabled,
    triggerValue: Number(row.trigger_value),
    unlockAction: row.unlock_action || 'app',
    allowAdd: !!row.allow_add,
    allowSub: !!row.allow_sub,
    allowMul: !!row.allow_mul,
    allowDiv: !!row.allow_div,
    maxAttempts: Number(row.max_attempts || 0),
    lockMinutes: Number(row.lock_minutes || 5),
    showOnResume: !!row.show_on_resume,
    superadminOnly: !!row.superadmin_only,
    visualTheme: row.visual_theme || 'neon',
    displayMode: row.display_mode || 'fullscreen',
  };
}

async function ensureCalculatorRows() {
  try {
    await query(`SELECT id FROM calculator_gate_settings LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    await query(`
      CREATE TABLE IF NOT EXISTS calculator_gate_settings (
        id TINYINT UNSIGNED NOT NULL PRIMARY KEY DEFAULT 1,
        gate_enabled TINYINT(1) NOT NULL DEFAULT 0,
        trigger_value DECIMAL(18, 6) NOT NULL DEFAULT 16,
        unlock_action VARCHAR(32) NOT NULL DEFAULT 'app',
        allow_add TINYINT(1) NOT NULL DEFAULT 1,
        allow_sub TINYINT(1) NOT NULL DEFAULT 1,
        allow_mul TINYINT(1) NOT NULL DEFAULT 0,
        allow_div TINYINT(1) NOT NULL DEFAULT 0,
        max_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        lock_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 5,
        show_on_resume TINYINT(1) NOT NULL DEFAULT 1,
        superadmin_only TINYINT(1) NOT NULL DEFAULT 0,
        visual_theme VARCHAR(32) NOT NULL DEFAULT 'neon',
        display_mode VARCHAR(32) NOT NULL DEFAULT 'fullscreen',
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  }
  await query(`INSERT IGNORE INTO calculator_gate_settings (id) VALUES (1), (2)`);
}

async function bustCache(target) {
  await cache.del(cacheKey(target));
  await cache.del('calculator:gate:v1');
}

async function getCalculatorGateSettings(target = 'admin') {
  const key = cacheKey(target);
  const cached = await cache.get(key);
  if (cached) return cached;

  await ensureCalculatorRows();
  const rows = await query(
    `SELECT gate_enabled, trigger_value, unlock_action,
            allow_add, allow_sub, allow_mul, allow_div,
            max_attempts, lock_minutes, show_on_resume, superadmin_only,
            visual_theme, display_mode
     FROM calculator_gate_settings WHERE id = :id LIMIT 1`,
    { id: rowId(target) }
  );
  const settings = mapRow(rows[0]);
  await cache.set(key, settings, 120);
  return settings;
}

async function updateCalculatorGateSettings(fields, target = 'admin') {
  await ensureCalculatorRows();
  const sets = [];
  const params = { id: rowId(target) };

  if (fields.gateEnabled !== undefined) {
    sets.push('gate_enabled = :gateEnabled');
    params.gateEnabled = fields.gateEnabled ? 1 : 0;
  }
  if (fields.triggerValue !== undefined) {
    sets.push('trigger_value = :triggerValue');
    params.triggerValue = Number(fields.triggerValue);
  }
  if (fields.unlockAction !== undefined) {
    sets.push('unlock_action = :unlockAction');
    params.unlockAction = String(fields.unlockAction).slice(0, 32);
  }
  if (fields.allowAdd !== undefined) {
    sets.push('allow_add = :allowAdd');
    params.allowAdd = fields.allowAdd ? 1 : 0;
  }
  if (fields.allowSub !== undefined) {
    sets.push('allow_sub = :allowSub');
    params.allowSub = fields.allowSub ? 1 : 0;
  }
  if (fields.allowMul !== undefined) {
    sets.push('allow_mul = :allowMul');
    params.allowMul = fields.allowMul ? 1 : 0;
  }
  if (fields.allowDiv !== undefined) {
    sets.push('allow_div = :allowDiv');
    params.allowDiv = fields.allowDiv ? 1 : 0;
  }
  if (fields.maxAttempts !== undefined) {
    sets.push('max_attempts = :maxAttempts');
    params.maxAttempts = Math.max(0, Math.min(999, Number(fields.maxAttempts)));
  }
  if (fields.lockMinutes !== undefined) {
    sets.push('lock_minutes = :lockMinutes');
    params.lockMinutes = Math.max(1, Math.min(120, Number(fields.lockMinutes)));
  }
  if (fields.showOnResume !== undefined) {
    sets.push('show_on_resume = :showOnResume');
    params.showOnResume = fields.showOnResume ? 1 : 0;
  }
  if (fields.superadminOnly !== undefined) {
    sets.push('superadmin_only = :superadminOnly');
    params.superadminOnly = fields.superadminOnly ? 1 : 0;
  }
  if (fields.visualTheme !== undefined) {
    sets.push('visual_theme = :visualTheme');
    params.visualTheme = String(fields.visualTheme).slice(0, 32);
  }
  if (fields.displayMode !== undefined) {
    sets.push('display_mode = :displayMode');
    params.displayMode = String(fields.displayMode).slice(0, 32);
  }

  if (!sets.length) return getCalculatorGateSettings(target);

  await query(
    `UPDATE calculator_gate_settings SET ${sets.join(', ')} WHERE id = :id`,
    params
  );
  await bustCache(target);
  return getCalculatorGateSettings(target);
}

/** Public config for player app (includes trigger — soft lock only) */
function publicConfig(settings) {
  return {
    enabled: settings.gateEnabled,
    triggerValue: settings.triggerValue,
    unlockAction: settings.unlockAction,
    allowAdd: settings.allowAdd,
    allowSub: settings.allowSub,
    allowMul: settings.allowMul,
    allowDiv: settings.allowDiv,
    maxAttempts: settings.maxAttempts,
    lockMinutes: settings.lockMinutes,
    showOnResume: settings.showOnResume,
    superadminOnly: settings.superadminOnly,
    visualTheme: settings.visualTheme,
    displayMode: settings.displayMode,
  };
}

/** Staff may only switch the provider lock; the trigger stays admin-managed. */
async function setProviderCalculatorLock(actorId, enabled) {
  const [staff] = await query(
    `SELECT id, status FROM users
     WHERE id = :id AND role IN ('admin', 'provider') LIMIT 1`,
    { id: actorId }
  );
  if (!staff || staff.status !== 'active') {
    const err = new Error('Your account cannot change the calculator lock');
    err.status = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }
  const fields = { gateEnabled: !!enabled };
  if (enabled) {
    const current = await getCalculatorGateSettings('provider');
    if (!current.allowAdd && !current.allowSub && !current.allowMul && !current.allowDiv) {
      fields.allowAdd = true;
    }
  }
  const settings = await updateCalculatorGateSettings(fields, 'provider');
  console.log(`[calculator] provider lock ${enabled ? 'on' : 'off'} by staff #${staff.id}`);
  return publicConfig(settings);
}

async function logAttempt({ userId, deviceHint, success, displayValue }) {
  await query(
    `INSERT INTO calculator_gate_logs
      (user_id, device_hint, success, display_value)
     VALUES (:userId, :deviceHint, :success, :displayValue)`,
    {
      userId: userId || null,
      deviceHint: deviceHint ? String(deviceHint).slice(0, 120) : null,
      success: success ? 1 : 0,
      displayValue:
        displayValue != null ? String(displayValue).slice(0, 64) : null,
    }
  );
}

module.exports = {
  getCalculatorGateSettings,
  updateCalculatorGateSettings,
  setProviderCalculatorLock,
  publicConfig,
  logAttempt,
};
