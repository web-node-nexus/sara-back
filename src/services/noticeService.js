const { query } = require('../config/db');
const cache = require('../config/redis');

const CACHE_KEY = 'app:notices:v1';

const DEFAULTS = {
  flashTitle: '',
  flashMessage: '',
  flashEnabled: false,
  marqueeTitle: '',
  marqueeDescription: '',
  updatedAt: null,
  flashRev: 0,
};

async function ensureFlashRevColumn() {
  try {
    await query(`SELECT flash_rev FROM notice_settings LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await query(
      `ALTER TABLE notice_settings
         ADD COLUMN flash_rev INT UNSIGNED NOT NULL DEFAULT 0`
    );
  }
}

function mapSettings(row) {
  if (!row) return { ...DEFAULTS };
  return {
    flashTitle: row.flash_title || '',
    flashMessage: row.flash_message || '',
    flashEnabled: !!row.flash_enabled,
    marqueeTitle: row.marquee_title || '',
    marqueeDescription: row.marquee_description || '',
    updatedAt: row.updated_at || null,
    flashRev: Number(row.flash_rev || 0),
  };
}

function mapBoardRow(r) {
  return {
    id: Number(r.id),
    title: r.title,
    content: r.content,
    sortOrder: Number(r.sort_order),
    isActive: !!r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function bustCache() {
  await cache.del(CACHE_KEY);
}

async function getSettingsRow() {
  const rows = await query(
    `SELECT flash_title, flash_message, flash_enabled, flash_rev,
            marquee_title, marquee_description, updated_at
     FROM notice_settings WHERE id = 1 LIMIT 1`
  );
  return rows[0] || null;
}

async function getNoticeSettings() {
  await ensureFlashRevColumn();
  return mapSettings(await getSettingsRow());
}

async function updateFlash({ title, message, enabled }) {
  await ensureFlashRevColumn();
  await query(
    `UPDATE notice_settings SET
       flash_title = :title,
       flash_message = :message,
       flash_enabled = :enabled,
       flash_rev = flash_rev + 1,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = 1`,
    {
      title: String(title || '').slice(0, 255),
      message: String(message || ''),
      enabled: enabled ? 1 : 0,
    }
  );
  await bustCache();
  pingPlayersFlashUpdated().catch((err) =>
    console.error('[notices] flash ping failed:', err.message)
  );
  return getNoticeSettings();
}

async function pingPlayersFlashUpdated() {
  const { getFirebaseAdmin } = require('./pushNotifications');
  const admin = getFirebaseAdmin();
  if (!admin) return { sent: 0, skipped: 'no_firebase' };
  const rows = await query(
    `SELECT DISTINCT dt.token
     FROM device_tokens dt
     INNER JOIN users u ON u.id = dt.user_id
     WHERE dt.is_active = 1
       AND u.role = 'player'
       AND u.status = 'active'`
  );
  const tokens = rows.map((r) => r.token).filter(Boolean);
  if (!tokens.length) return { sent: 0, skipped: 'no_tokens' };

  let sent = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    try {
      const result = await admin.messaging().sendEachForMulticast({
        tokens: chunk,
        data: { type: 'flash_notice' },
        android: { priority: 'high', ttl: 60 * 1000 },
        apns: {
          headers: { 'apns-priority': '10', 'apns-push-type': 'background' },
          payload: { aps: { contentAvailable: true } },
        },
      });
      sent += result.successCount;
    } catch (err) {
      console.error('[notices] flash ping multicast:', err.message);
    }
  }
  return { sent };
}

async function updateMarquee({ title, description }) {
  await query(
    `UPDATE notice_settings SET
       marquee_title = :title,
       marquee_description = :description
     WHERE id = 1`,
    {
      title: String(title || '').slice(0, 255),
      description: String(description || ''),
    }
  );
  await bustCache();
  return getNoticeSettings();
}

async function listBoardItems(activeOnly = false) {
  const rows = await query(
    `SELECT id, title, content, sort_order, is_active, created_at, updated_at
     FROM notice_board
     WHERE (:activeOnly = 0 OR is_active = 1)
     ORDER BY sort_order ASC, id ASC`,
    { activeOnly: activeOnly ? 1 : 0 }
  );
  return rows.map(mapBoardRow);
}

async function createBoardItem({ title, content, sortOrder }) {
  const maxRows = await query(
    `SELECT COALESCE(MAX(sort_order), 0) AS mx FROM notice_board`
  );
  const sort =
    sortOrder != null ? sortOrder : Number(maxRows[0]?.mx || 0) + 1;
  const result = await query(
    `INSERT INTO notice_board (title, content, sort_order) VALUES (:title, :content, :sort)`,
    {
      title: String(title || '').trim().slice(0, 255),
      content: String(content || ''),
      sort,
    }
  );
  await bustCache();
  const rows = await query(
    `SELECT id, title, content, sort_order, is_active, created_at, updated_at
     FROM notice_board WHERE id = :id LIMIT 1`,
    { id: result.insertId }
  );
  return mapBoardRow(rows[0]);
}

async function updateBoardItem(id, { title, content, sortOrder, isActive }) {
  const rows = await query(
    `SELECT id FROM notice_board WHERE id = :id LIMIT 1`,
    { id }
  );
  if (!rows[0]) {
    const err = new Error('Notice not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }
  await query(
    `UPDATE notice_board SET
       title = COALESCE(:title, title),
       content = COALESCE(:content, content),
       sort_order = COALESCE(:sort, sort_order),
       is_active = COALESCE(:active, is_active)
     WHERE id = :id`,
    {
      id,
      title: title != null ? String(title).trim().slice(0, 255) : null,
      content: content != null ? String(content) : null,
      sort: sortOrder != null ? sortOrder : null,
      active: isActive == null ? null : isActive ? 1 : 0,
    }
  );
  await bustCache();
  const updated = await query(
    `SELECT id, title, content, sort_order, is_active, created_at, updated_at
     FROM notice_board WHERE id = :id LIMIT 1`,
    { id }
  );
  return mapBoardRow(updated[0]);
}

async function deleteBoardItem(id) {
  const rows = await query(
    `SELECT id FROM notice_board WHERE id = :id LIMIT 1`,
    { id }
  );
  if (!rows[0]) {
    const err = new Error('Notice not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }
  await query(`DELETE FROM notice_board WHERE id = :id`, { id });
  await bustCache();
  return { deleted: true, id };
}

async function getPublicNotices() {
  const cached = await cache.get(CACHE_KEY);
  if (cached) return cached;

  const settings = await getNoticeSettings();
  const board = await listBoardItems(true);
  const payload = {
    flash: {
      enabled: settings.flashEnabled,
      title: settings.flashTitle,
      message: settings.flashMessage,
      updatedAt: settings.updatedAt,
      rev: settings.flashRev,
    },
    marquee: {
      title: settings.marqueeTitle,
      description: settings.marqueeDescription,
    },
    board,
  };
  await cache.set(CACHE_KEY, payload, 4);
  return payload;
}

async function getAdminNotices() {
  const settings = await getNoticeSettings();
  const board = await listBoardItems(false);
  return { settings, board };
}

module.exports = {
  getNoticeSettings,
  updateFlash,
  updateMarquee,
  listBoardItems,
  createBoardItem,
  updateBoardItem,
  deleteBoardItem,
  getPublicNotices,
  getAdminNotices,
};
