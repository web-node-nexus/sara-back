const { query } = require('../config/db');
const cache = require('../config/redis');
const { columnExists, memoizeSchema } = require('./schemaUtils');

const CACHE_KEY = 'app:settings';

const DEFAULTS = {
  callNumber: '',
  whatsappNumber: '',
  whatsappChatStatus: true,
  supportChatStatus: true,
  telegramLink: '',
  website: '',
  howToPlayVideoUrl: '',
  welcomeBonus: 0,
  gameStatus: true,
  gamePlayOff: false,
  autoApprove: true,
  registrationOpen: true,
  autoResult: true,
  disawarAutoResult: true,
  starlineAutoResult: true,
  jackpotAutoResult: true,
  dpbossAutoResult: true,
  personalAutoResult: true,
  otherAutoResult: true,
  autoDepositStatus: true,
  autoDepositText: '',
  minDeposit: 200,
  maxDeposit: 100000,
  merchantCode: '',
  merchantName: '',
  offlinePaymentStatus: false,
  offlineUpiId: '',
  offlineInstructions: '',
  offlineQrUrl: '',
  offlineTips: '',
  withdrawStatus: true,
  withdrawAllowedPerDay: 1,
  withdrawMinAmount: 1000,
  withdrawMaxAmount: 100000,
  withdrawOpenTime: '10:00:00',
  withdrawCloseTime: '18:00:00',
  withdrawInstruction: '',
  withdrawCloseText: 'Cannot withdraw at this time',
  withdrawUpiStatus: true,
  withdrawPaymentMethods: {
    bank: true,
    upi: true,
    gpay: true,
    phonepe: true,
    paytm: true,
  },
  withdrawTerms: '',
  depositGateway: 'imb',
  depositApiToken: '',
  depositRedirectUrl: '',
  depositMerchantUpi: '',
  depositMerchantUpiEnabled: false,
  depositGpayIntent: true,
  depositPhonepeIntent: true,
  depositPaytmIntent: true,
  withdrawGateway: 'imb',
  withdrawApiToken: '',
  withdrawPlayDays: 'Mon,Tue,Wed,Thu,Fri,Sat,Sun',
  bidStatus: true,
  minBid: 5,
  maxBid: 100000,
};

const DEFAULT_WITHDRAW_METHODS = {
  bank: true,
  upi: true,
  gpay: true,
  phonepe: true,
  paytm: true,
};

function mapPaymentMethods(raw) {
  if (!raw) return { ...DEFAULT_WITHDRAW_METHODS };
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_WITHDRAW_METHODS };
    }
  }
  return {
    bank: obj.bank !== false,
    upi: obj.upi !== false,
    gpay: obj.gpay !== false,
    phonepe: obj.phonepe !== false,
    paytm: obj.paytm !== false,
  };
}

const GATEWAYS = ['imb', 'merchant_upi', 'nxt', 'primepay', 'zakopay', 'tpipay', 'webit'];
const ALL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function normalizeGateway(val) {
  const key = String(val || 'imb').trim().toLowerCase();
  return GATEWAYS.includes(key) ? key : 'imb';
}

function normalizePlayDays(val) {
  const raw = Array.isArray(val) ? val.join(',') : String(val || '');
  const days = raw
    .split(',')
    .map((d) => d.trim())
    .filter((d) => ALL_DAYS.includes(d));
  return (days.length ? days : ALL_DAYS).join(',');
}

function formatTimeVal(val) {
  if (!val) return '10:00:00';
  const s = String(val);
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    return s.length === 5 ? `${s}:00` : s;
  }
  return '10:00:00';
}

function timeToMinutes(timeStr) {
  const s = formatTimeVal(timeStr);
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function mapRow(row) {
  if (!row) return { ...DEFAULTS };
  return {
    callNumber: row.call_number || '',
    whatsappNumber: row.whatsapp_number || '',
    whatsappChatStatus:
      row.whatsapp_chat_status == null ? true : !!row.whatsapp_chat_status,
    supportChatStatus:
      row.support_chat_status == null ? true : !!row.support_chat_status,
    telegramLink: row.telegram_link || '',
    website: row.website || '',
    howToPlayVideoUrl: row.how_to_play_video_url || '',
    welcomeBonus: Number(row.welcome_bonus || 0),
    gameStatus: !!row.game_status,
    gamePlayOff: !!row.game_play_off,
    autoApprove: !!row.auto_approve,
    registrationOpen:
      row.registration_open == null ? true : !!row.registration_open,
    autoResult: !!row.auto_result,
    disawarAutoResult: !!row.disawar_auto_result,
    starlineAutoResult:
      row.starline_auto_result == null ? true : !!row.starline_auto_result,
    jackpotAutoResult:
      row.jackpot_auto_result == null ? true : !!row.jackpot_auto_result,
    dpbossAutoResult:
      row.dpboss_auto_result == null ? true : !!row.dpboss_auto_result,
    personalAutoResult:
      row.personal_auto_result == null ? true : !!row.personal_auto_result,
    otherAutoResult:
      row.other_auto_result == null ? true : !!row.other_auto_result,
    autoDepositStatus: row.auto_deposit_status == null ? true : !!row.auto_deposit_status,
    autoDepositText: row.auto_deposit_text || '',
    minDeposit: Number(row.min_deposit ?? 200),
    maxDeposit: Number(row.max_deposit ?? 100000),
    merchantCode: row.merchant_code || '',
    merchantName: row.merchant_name || '',
    offlinePaymentStatus: !!row.offline_payment_status,
    offlineUpiId: row.offline_upi_id || '',
    offlineInstructions: row.offline_instructions || '',
    offlineQrUrl: row.offline_qr_url || '',
    offlineTips: row.offline_tips || '',
    withdrawStatus: row.withdraw_status == null ? true : !!row.withdraw_status,
    withdrawAllowedPerDay: Number(row.withdraw_allowed_per_day ?? 1),
    withdrawMinAmount: Number(row.withdraw_min_amount ?? 1000),
    withdrawMaxAmount: Number(row.withdraw_max_amount ?? 100000),
    withdrawOpenTime: formatTimeVal(row.withdraw_open_time || '10:00:00'),
    withdrawCloseTime: formatTimeVal(row.withdraw_close_time || '18:00:00'),
    withdrawInstruction: row.withdraw_instruction || '',
    withdrawCloseText: row.withdraw_close_text || 'Cannot withdraw at this time',
    withdrawUpiStatus: row.withdraw_upi_status == null ? true : !!row.withdraw_upi_status,
    withdrawPaymentMethods: mapPaymentMethods(row.withdraw_payment_methods),
    withdrawTerms: row.withdraw_terms || '',
    depositGateway: normalizeGateway(row.deposit_gateway),
    depositApiToken: row.deposit_api_token || '',
    depositRedirectUrl: row.deposit_redirect_url || '',
    depositMerchantUpi: row.deposit_merchant_upi || '',
    depositMerchantUpiEnabled:
      !!row.deposit_merchant_upi_enabled ||
      normalizeGateway(row.deposit_gateway) === 'merchant_upi',
    depositGpayIntent:
      row.deposit_gpay_intent == null ? true : !!row.deposit_gpay_intent,
    depositPhonepeIntent:
      row.deposit_phonepe_intent == null ? true : !!row.deposit_phonepe_intent,
    depositPaytmIntent:
      row.deposit_paytm_intent == null ? true : !!row.deposit_paytm_intent,
    withdrawGateway: normalizeGateway(row.withdraw_gateway),
    withdrawApiToken: row.withdraw_api_token || '',
    withdrawPlayDays: normalizePlayDays(row.withdraw_play_days),
    bidStatus: row.bid_status == null ? true : !!row.bid_status,
    minBid: Number(row.min_bid ?? 5),
    maxBid: Number(row.max_bid ?? 100000),
    updatedAt: row.updated_at || null,
  };
}

async function invalidateCache() {
  await cache.del(CACHE_KEY);
}

async function ensureJackpotAutoColumn() {
  try {
    await query(`SELECT jackpot_auto_result FROM app_settings LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await query(
      `ALTER TABLE app_settings
         ADD COLUMN jackpot_auto_result TINYINT(1) NOT NULL DEFAULT 1`
    );
  }
}

const RESULT_CATEGORY_AUTO_COLUMNS = [
  ['dpboss_auto_result', 'dpbossAutoResult'],
  ['personal_auto_result', 'personalAutoResult'],
  ['other_auto_result', 'otherAutoResult'],
];

const ensureResultCategoryAutoColumns = memoizeSchema(async () => {
  for (const [column] of RESULT_CATEGORY_AUTO_COLUMNS) {
    if (await columnExists('app_settings', column)) continue;
    try {
      await query(
        `ALTER TABLE app_settings
           ADD COLUMN ${column} TINYINT(1) NOT NULL DEFAULT 1`
      );
    } catch (err) {
      if (err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
});

async function ensurePaymentSettingColumns() {
  const columns = [
    ['deposit_gateway', `VARCHAR(32) NOT NULL DEFAULT 'imb'`],
    ['deposit_api_token', 'VARCHAR(255) NULL'],
    ['deposit_redirect_url', 'VARCHAR(500) NULL'],
    ['deposit_merchant_upi', 'VARCHAR(120) NULL'],
    ['deposit_merchant_upi_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['deposit_gpay_intent', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['deposit_phonepe_intent', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['deposit_paytm_intent', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['withdraw_gateway', `VARCHAR(32) NOT NULL DEFAULT 'imb'`],
    ['withdraw_api_token', 'VARCHAR(255) NULL'],
    ['withdraw_play_days', `VARCHAR(64) NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat,Sun'`],
  ];
  for (const [name, def] of columns) {
    try {
      await query(`SELECT ${name} FROM app_settings LIMIT 1`);
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      await query(`ALTER TABLE app_settings ADD COLUMN ${name} ${def}`);
    }
  }
}

async function ensureHowToPlayColumn() {
  try {
    await query(`SELECT how_to_play_video_url FROM app_settings LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await query(
      `ALTER TABLE app_settings
         ADD COLUMN how_to_play_video_url VARCHAR(500) NULL`
    );
  }
}

async function ensureSupportChatColumns() {
  try {
    await query(
      `SELECT whatsapp_chat_status, support_chat_status FROM app_settings LIMIT 1`
    );
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    try {
      await query(
        `ALTER TABLE app_settings
           ADD COLUMN whatsapp_chat_status TINYINT(1) NOT NULL DEFAULT 1`
      );
    } catch (alterErr) {
      if (alterErr.code !== 'ER_DUP_FIELDNAME') throw alterErr;
    }
    try {
      await query(
        `ALTER TABLE app_settings
           ADD COLUMN support_chat_status TINYINT(1) NOT NULL DEFAULT 1`
      );
    } catch (alterErr) {
      if (alterErr.code !== 'ER_DUP_FIELDNAME') throw alterErr;
    }
  }
}

const ensureGamePlayOffColumn = memoizeSchema(async () => {
  if (await columnExists('app_settings', 'game_play_off')) return;
  try {
    await query(
      `ALTER TABLE app_settings
         ADD COLUMN game_play_off TINYINT(1) NOT NULL DEFAULT 0`
    );
  } catch (err) {
    if (err.code !== 'ER_DUP_FIELDNAME') throw err;
  }
});

const ensureRegistrationOpenColumn = memoizeSchema(async () => {
  if (await columnExists('app_settings', 'registration_open')) return;
  try {
    await query(
      `ALTER TABLE app_settings
         ADD COLUMN registration_open TINYINT(1) NOT NULL DEFAULT 1`
    );
  } catch (err) {
    if (err.code !== 'ER_DUP_FIELDNAME') throw err;
  }
});

async function getAppSettings() {
  const cached = await cache.get(CACHE_KEY);
  if (cached) return cached;

  try {
    await ensureJackpotAutoColumn();
  } catch (err) {
    console.error('[settings] jackpot_auto_result column:', err.message);
  }
  try {
    await ensureResultCategoryAutoColumns();
  } catch (err) {
    console.error('[settings] result category auto columns:', err.message);
  }
  try {
    await ensureSupportChatColumns();
  } catch (err) {
    console.error('[settings] support chat columns:', err.message);
  }
  try {
    await ensureHowToPlayColumn();
  } catch (err) {
    console.error('[settings] how_to_play_video_url column:', err.message);
  }
  try {
    await ensurePaymentSettingColumns();
  } catch (err) {
    console.error('[settings] payment columns:', err.message);
  }

  try {
    await ensureGamePlayOffColumn();
  } catch (err) {
    console.error('[settings] game_play_off column:', err.message);
  }
  try {
    await ensureRegistrationOpenColumn();
  } catch (err) {
    console.error('[settings] registration_open column:', err.message);
  }

  const rows = await query(`SELECT * FROM app_settings WHERE id = 1 LIMIT 1`);
  const settings = mapRow(rows[0]);
  await cache.set(CACHE_KEY, settings, 60);
  return settings;
}

async function updateProfile(fields) {
  await query(
    `UPDATE app_settings SET
       call_number = :callNumber,
       whatsapp_number = :whatsappNumber,
       telegram_link = :telegramLink,
       website = :website
     WHERE id = 1`,
    {
      callNumber: fields.callNumber?.trim() || null,
      whatsappNumber: fields.whatsappNumber?.trim() || null,
      telegramLink: fields.telegramLink?.trim() || null,
      website: fields.website?.trim() || null,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateHowToPlayVideo(videoUrl) {
  await ensureHowToPlayColumn();
  const url = String(videoUrl || '').trim();
  await query(
    `UPDATE app_settings SET how_to_play_video_url = :url WHERE id = 1`,
    { url: url || null }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateAppSettings(fields) {
  const sets = [];
  const params = {};

  if (fields.welcomeBonus !== undefined) {
    sets.push('welcome_bonus = :welcomeBonus');
    params.welcomeBonus = Math.max(0, Number(fields.welcomeBonus) || 0);
  }
  if (fields.gameStatus !== undefined) {
    sets.push('game_status = :gameStatus');
    params.gameStatus = fields.gameStatus ? 1 : 0;
  }
  if (fields.gamePlayOff !== undefined) {
    await ensureGamePlayOffColumn();
    await query(`INSERT IGNORE INTO app_settings (id) VALUES (1)`);
    sets.push('game_play_off = :gamePlayOff');
    params.gamePlayOff = fields.gamePlayOff ? 1 : 0;
  }
  if (fields.autoApprove !== undefined) {
    sets.push('auto_approve = :autoApprove');
    params.autoApprove = fields.autoApprove ? 1 : 0;
  }
  if (fields.registrationOpen !== undefined) {
    await ensureRegistrationOpenColumn();
    await query(`INSERT IGNORE INTO app_settings (id) VALUES (1)`);
    sets.push('registration_open = :registrationOpen');
    params.registrationOpen = fields.registrationOpen ? 1 : 0;
  }
  if (fields.autoResult !== undefined) {
    sets.push('auto_result = :autoResult');
    params.autoResult = fields.autoResult ? 1 : 0;
  }
  if (fields.disawarAutoResult !== undefined) {
    sets.push('disawar_auto_result = :disawarAutoResult');
    params.disawarAutoResult = fields.disawarAutoResult ? 1 : 0;
  }
  if (fields.starlineAutoResult !== undefined) {
    sets.push('starline_auto_result = :starlineAutoResult');
    params.starlineAutoResult = fields.starlineAutoResult ? 1 : 0;
  }
  if (fields.jackpotAutoResult !== undefined) {
    await ensureJackpotAutoColumn();
    sets.push('jackpot_auto_result = :jackpotAutoResult');
    params.jackpotAutoResult = fields.jackpotAutoResult ? 1 : 0;
  }
  if (
    fields.dpbossAutoResult !== undefined ||
    fields.personalAutoResult !== undefined ||
    fields.otherAutoResult !== undefined
  ) {
    await ensureResultCategoryAutoColumns();
    await query(`INSERT IGNORE INTO app_settings (id) VALUES (1)`);
  }
  if (fields.dpbossAutoResult !== undefined) {
    sets.push('dpboss_auto_result = :dpbossAutoResult');
    params.dpbossAutoResult = fields.dpbossAutoResult ? 1 : 0;
  }
  if (fields.personalAutoResult !== undefined) {
    sets.push('personal_auto_result = :personalAutoResult');
    params.personalAutoResult = fields.personalAutoResult ? 1 : 0;
  }
  if (fields.otherAutoResult !== undefined) {
    sets.push('other_auto_result = :otherAutoResult');
    params.otherAutoResult = fields.otherAutoResult ? 1 : 0;
  }

  if (!sets.length) return getAppSettings();

  await query(`UPDATE app_settings SET ${sets.join(', ')} WHERE id = 1`, params);
  await invalidateCache();
  return getAppSettings();
}

async function updateDepositAuto(fields) {
  await query(
    `UPDATE app_settings SET
       auto_deposit_status = :status,
       auto_deposit_text = :text
     WHERE id = 1`,
    {
      status: fields.autoDepositStatus ? 1 : 0,
      text: fields.autoDepositText?.trim() || null,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateDepositLimits(fields) {
  const min = Math.max(1, Number(fields.minDeposit) || 1);
  const max = Math.max(min, Number(fields.maxDeposit) || min);
  await query(
    `UPDATE app_settings SET min_deposit = :min, max_deposit = :max WHERE id = 1`,
    { min, max }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateDepositGateway(fields) {
  await ensurePaymentSettingColumns();
  const current = await getAppSettings();
  const token =
    fields.depositApiToken != null && String(fields.depositApiToken).trim()
      ? String(fields.depositApiToken).trim()
      : current.depositApiToken || null;
  const merchantUpi =
    fields.depositMerchantUpi != null
      ? String(fields.depositMerchantUpi).trim()
      : current.depositMerchantUpi || '';
  await query(
    `UPDATE app_settings SET
       deposit_gateway = :gateway,
       deposit_api_token = :token,
       deposit_redirect_url = :redirect,
       deposit_merchant_upi = :merchantUpi
     WHERE id = 1`,
    {
      gateway: normalizeGateway(fields.depositGateway),
      token,
      redirect: fields.depositRedirectUrl?.trim() || null,
      merchantUpi: merchantUpi || null,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateDepositIntents(fields) {
  await ensurePaymentSettingColumns();
  const current = await getAppSettings();
  const gpay =
    fields.depositGpayIntent != null
      ? !!fields.depositGpayIntent
      : current.depositGpayIntent !== false;
  const phonepe =
    fields.depositPhonepeIntent != null
      ? !!fields.depositPhonepeIntent
      : current.depositPhonepeIntent !== false;
  const paytm =
    fields.depositPaytmIntent != null
      ? !!fields.depositPaytmIntent
      : current.depositPaytmIntent !== false;
  await query(
    `UPDATE app_settings SET
       deposit_gpay_intent = :gpay,
       deposit_phonepe_intent = :phonepe,
       deposit_paytm_intent = :paytm
     WHERE id = 1`,
    {
      gpay: gpay ? 1 : 0,
      phonepe: phonepe ? 1 : 0,
      paytm: paytm ? 1 : 0,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateDepositMerchantUpi(fields) {
  await ensurePaymentSettingColumns();
  const current = await getAppSettings();
  const merchantUpi =
    fields.depositMerchantUpi != null
      ? String(fields.depositMerchantUpi).trim()
      : current.depositMerchantUpi || '';
  const enabled =
    fields.depositMerchantUpiEnabled != null
      ? !!fields.depositMerchantUpiEnabled
      : !!current.depositMerchantUpiEnabled;
  await query(
    `UPDATE app_settings SET
       deposit_merchant_upi = :merchantUpi,
       deposit_merchant_upi_enabled = :enabled
     WHERE id = 1`,
    {
      merchantUpi: merchantUpi || null,
      enabled: enabled ? 1 : 0,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateWithdrawGateway(fields) {
  await ensurePaymentSettingColumns();
  const current = await getAppSettings();
  const token =
    fields.withdrawApiToken != null && String(fields.withdrawApiToken).trim()
      ? String(fields.withdrawApiToken).trim()
      : current.withdrawApiToken || null;
  await query(
    `UPDATE app_settings SET
       withdraw_gateway = :gateway,
       withdraw_api_token = :token
     WHERE id = 1`,
    {
      gateway: normalizeGateway(fields.withdrawGateway),
      token,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateMerchant(fields) {
  await query(
    `UPDATE app_settings SET
       merchant_code = :code,
       merchant_name = :name
     WHERE id = 1`,
    {
      code: fields.merchantCode?.trim() || null,
      name: fields.merchantName?.trim() || null,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateOfflinePayment(fields) {
  await query(
    `UPDATE app_settings SET
       offline_payment_status = :status,
       offline_upi_id = :upiId,
       offline_instructions = :instructions,
       offline_qr_url = :qrUrl,
       offline_tips = :tips
     WHERE id = 1`,
    {
      status: fields.offlinePaymentStatus ? 1 : 0,
      upiId: fields.offlineUpiId?.trim() || null,
      instructions: fields.offlineInstructions?.trim() || null,
      qrUrl: fields.offlineQrUrl?.trim() || null,
      tips: fields.offlineTips?.trim() || null,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

function validateDepositAmount(settings, amount) {
  const n = Number(amount);
  const min = Number(settings.minDeposit || 200);
  const max = Number(settings.maxDeposit || 100000);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, message: 'Enter a valid amount' };
  }
  if (n < min || n > max) {
    return {
      ok: false,
      message: `Amount must be between ₹${min} and ₹${max}`,
      min,
      max,
    };
  }
  return { ok: true, min, max };
}

async function updateWithdrawSettings(fields) {
  await ensurePaymentSettingColumns();
  const min = Math.max(1, Number(fields.withdrawMinAmount) || 1);
  const max = Math.max(min, Number(fields.withdrawMaxAmount) || min);
  let playDays;
  if (fields.withdrawPlayDays != null) {
    playDays = normalizePlayDays(fields.withdrawPlayDays);
  } else {
    const current = await getAppSettings();
    playDays = current.withdrawPlayDays;
  }
  await query(
    `UPDATE app_settings SET
       withdraw_status = :status,
       withdraw_allowed_per_day = :allowed,
       withdraw_min_amount = :min,
       withdraw_max_amount = :max,
       withdraw_open_time = :openTime,
       withdraw_close_time = :closeTime,
       withdraw_instruction = :instruction,
       withdraw_close_text = :closeText,
       withdraw_upi_status = :upiStatus,
       withdraw_play_days = :playDays
     WHERE id = 1`,
    {
      status: fields.withdrawStatus ? 1 : 0,
      allowed: Math.max(1, Math.min(20, Number(fields.withdrawAllowedPerDay) || 1)),
      min,
      max,
      openTime: formatTimeVal(fields.withdrawOpenTime),
      closeTime: formatTimeVal(fields.withdrawCloseTime),
      instruction: fields.withdrawInstruction?.trim() || null,
      closeText: fields.withdrawCloseText?.trim() || null,
      upiStatus: fields.withdrawUpiStatus ? 1 : 0,
      playDays,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

function istDayKey(date = new Date()) {
  const { todayStrIST } = require('../utils/istTime');
  const [year, month, day] = todayStrIST(date).split('-').map(Number);
  return ALL_DAYS[(new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7];
}

function isWithdrawDayOpen(settings, now = new Date()) {
  const days = normalizePlayDays(settings.withdrawPlayDays).split(',');
  return days.includes(istDayKey(now));
}

async function updateWithdrawPaymentMethods(methods) {
  const payload = mapPaymentMethods(methods);
  await query(
    `UPDATE app_settings SET withdraw_payment_methods = :json WHERE id = 1`,
    { json: JSON.stringify(payload) }
  );
  await invalidateCache();
  return getAppSettings();
}

async function updateWithdrawTerms(terms) {
  await query(`UPDATE app_settings SET withdraw_terms = :terms WHERE id = 1`, {
    terms: terms?.trim() || null,
  });
  await invalidateCache();
  return getAppSettings();
}

function isWithdrawTimeOpen(settings, now = new Date()) {
  const { nowMinutesIST } = require('../utils/istTime');
  const nowM = nowMinutesIST(now);
  const openM = timeToMinutes(settings.withdrawOpenTime);
  const closeM = timeToMinutes(settings.withdrawCloseTime);
  if (closeM > openM) return nowM >= openM && nowM < closeM;
  return nowM >= openM || nowM < closeM;
}

function withdrawPublicConfig(settings) {
  return {
    allowedPerDay: settings.withdrawAllowedPerDay,
    minAmount: settings.withdrawMinAmount,
    maxAmount: settings.withdrawMaxAmount,
    openTime: settings.withdrawOpenTime,
    closeTime: settings.withdrawCloseTime,
    instruction: settings.withdrawInstruction,
    closeText: settings.withdrawCloseText,
    upiStatus: settings.withdrawUpiStatus,
    paymentMethods: settings.withdrawPaymentMethods,
    terms: settings.withdrawTerms,
    playDays: normalizePlayDays(settings.withdrawPlayDays).split(','),
    status: settings.withdrawStatus && isWithdrawDayOpen(settings),
    masterStatus: settings.withdrawStatus,
    isOpenNow:
      settings.withdrawStatus &&
      isWithdrawDayOpen(settings) &&
      isWithdrawTimeOpen(settings),
  };
}

async function countUserWithdrawsToday(userId) {
  const { todayStrIST } = require('../utils/istTime');
  const today = todayStrIST();
  const rows = await query(
    `SELECT COUNT(*) AS cnt FROM withdraw_requests
     WHERE user_id = :userId
       AND DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) = :today
       AND status <> 'rejected'`,
    { userId, today }
  );
  return Number(rows[0]?.cnt || 0);
}

async function validateWithdrawRequest(settings, input, userId) {
  const closeMsg =
    settings.withdrawCloseText || 'Cannot withdraw at this time';

  if (!settings.withdrawStatus || !isWithdrawDayOpen(settings)) {
    return { ok: false, message: closeMsg, code: 'WITHDRAW_DISABLED' };
  }
  if (!isWithdrawTimeOpen(settings)) {
    return {
      ok: false,
      message: closeMsg,
      code: 'WITHDRAW_CLOSED_HOURS',
    };
  }

  const todayCount = await countUserWithdrawsToday(userId);
  if (todayCount >= Number(settings.withdrawAllowedPerDay || 1)) {
    return {
      ok: false,
      message: `Daily limit reached (${settings.withdrawAllowedPerDay} per day)`,
      code: 'WITHDRAW_DAILY_LIMIT',
      todayCount,
    };
  }

  const amount = Number(input.amount);
  const min = Number(settings.withdrawMinAmount || 1000);
  const max = Number(settings.withdrawMaxAmount || 100000);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: 'Enter a valid amount', code: 'INVALID_AMOUNT' };
  }
  if (amount < min || amount > max) {
    return {
      ok: false,
      message: `Amount must be between ₹${min} and ₹${max}`,
      code: 'AMOUNT_OUT_OF_RANGE',
    };
  }

  const methods = settings.withdrawPaymentMethods || DEFAULT_WITHDRAW_METHODS;
  const upi = (input.upiId || '').trim();
  const hasBank =
    (input.accountNumber || '').trim() &&
    (input.ifsc || '').trim() &&
    (input.accountName || '').trim();

  if (upi) {
    const upiAllowed =
      settings.withdrawUpiStatus &&
      (methods.upi || methods.gpay || methods.phonepe || methods.paytm);
    if (!upiAllowed) {
      return {
        ok: false,
        message: 'UPI withdrawal is not available',
        code: 'UPI_DISABLED',
      };
    }
  } else if (hasBank) {
    if (!methods.bank) {
      return {
        ok: false,
        message: 'Bank withdrawal is not available',
        code: 'BANK_DISABLED',
      };
    }
  } else {
    return {
      ok: false,
      message: 'Provide UPI ID or bank account details',
      code: 'PAYOUT_DETAILS_REQUIRED',
    };
  }

  return { ok: true, todayCount };
}

async function updateSupportChatSettings(fields) {
  await ensureSupportChatColumns();
  await invalidateCache();
  const current = await getAppSettings();
  const whatsappChatStatus =
    fields.whatsappChatStatus !== undefined
      ? !!fields.whatsappChatStatus
      : current.whatsappChatStatus !== false;
  const supportChatStatus =
    fields.supportChatStatus !== undefined
      ? !!fields.supportChatStatus
      : current.supportChatStatus !== false;

  if (!whatsappChatStatus && !supportChatStatus) {
    const err = new Error(
      'WhatsApp Chat and Support Chat cannot both be off'
    );
    err.status = 400;
    err.code = 'SUPPORT_CHANNEL_REQUIRED';
    throw err;
  }

  await query(
    `UPDATE app_settings SET
       whatsapp_chat_status = :whatsappChatStatus,
       support_chat_status = :supportChatStatus
     WHERE id = 1`,
    {
      whatsappChatStatus: whatsappChatStatus ? 1 : 0,
      supportChatStatus: supportChatStatus ? 1 : 0,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

function supportPublicConfig(settings) {
  const whatsappChat = settings.whatsappChatStatus !== false;
  const supportChat = settings.supportChatStatus !== false;
  return {
    whatsappChat: whatsappChat || !supportChat,
    supportChat: supportChat || !whatsappChat,
  };
}

async function updateBidSettings(fields) {
  const min = Math.max(1, Number(fields.minBid) || 1);
  const max = Math.max(min, Number(fields.maxBid) || min);
  await query(
    `UPDATE app_settings SET
       bid_status = :status,
       min_bid = :min,
       max_bid = :max
     WHERE id = 1`,
    {
      status: fields.bidStatus ? 1 : 0,
      min,
      max,
    }
  );
  await invalidateCache();
  return getAppSettings();
}

function bidPublicConfig(settings) {
  const gamesOpen = !!settings.gameStatus && !settings.gamePlayOff;
  const canBid = !!settings.bidStatus && gamesOpen;
  return {
    status: settings.bidStatus,
    minBid: settings.minBid,
    maxBid: settings.maxBid,
    canBid,
    gameStatus: gamesOpen,
  };
}

function validateBidPoints(settings, points) {
  if (!settings.bidStatus) {
    return {
      ok: false,
      message: 'Bidding is currently disabled',
      code: 'BIDS_DISABLED',
    };
  }
  if (!settings.gameStatus || settings.gamePlayOff) {
    return {
      ok: false,
      message: 'Games are temporarily disabled',
      code: 'GAMES_DISABLED',
    };
  }
  const min = Number(settings.minBid || 5);
  const max = Number(settings.maxBid || 100000);
  const n = Number(points);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, message: 'Enter valid bid points', code: 'INVALID_BID' };
  }
  if (n < min || n > max) {
    return {
      ok: false,
      message: `Each bid must be between ₹${min} and ₹${max}`,
      code: 'BID_AMOUNT_OUT_OF_RANGE',
      min,
      max,
    };
  }
  return { ok: true, min, max };
}

function validateBidsPayload(settings, bids) {
  if (!Array.isArray(bids) || !bids.length) {
    return { ok: false, message: 'No bids to place', code: 'NO_BIDS' };
  }
  for (const b of bids) {
    const check = validateBidPoints(settings, b.points);
    if (!check.ok) return check;
  }
  return { ok: true };
}

function isDisawarMarket(nameOrId) {
  return String(nameOrId || '')
    .toLowerCase()
    .includes('disawar');
}

function canAutoResultForMarket(settings, marketName, marketId, category) {
  if (!settings.autoResult) return false;
  if (category === 'dpboss' && settings.dpbossAutoResult === false) return false;
  if (category === 'personal' && settings.personalAutoResult === false) {
    return false;
  }
  if (category === 'other' && settings.otherAutoResult === false) return false;
  if (isDisawarMarket(marketName) || isDisawarMarket(marketId)) {
    return settings.disawarAutoResult;
  }
  return true;
}

module.exports = {
  getAppSettings,
  updateProfile,
  updateAppSettings,
  updateDepositAuto,
  updateDepositLimits,
  updateMerchant,
  updateDepositGateway,
  updateDepositMerchantUpi,
  updateDepositIntents,
  updateWithdrawGateway,
  updateOfflinePayment,
  updateWithdrawSettings,
  updateWithdrawPaymentMethods,
  updateWithdrawTerms,
  updateBidSettings,
  updateSupportChatSettings,
  updateHowToPlayVideo,
  supportPublicConfig,
  validateDepositAmount,
  validateWithdrawRequest,
  validateBidPoints,
  validateBidsPayload,
  bidPublicConfig,
  countUserWithdrawsToday,
  isWithdrawTimeOpen,
  isWithdrawDayOpen,
  withdrawPublicConfig,
  GATEWAYS,
  mapPaymentMethods,
  invalidateCache,
  isDisawarMarket,
  canAutoResultForMarket,
  DEFAULTS,
};
