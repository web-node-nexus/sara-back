-- Call lifecycle: ring timeout bookkeeping, call events in chat, native call UI devices.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'call_invites' AND COLUMN_NAME = 'end_reason') = 0,
    'ALTER TABLE call_invites
       ADD COLUMN end_reason VARCHAR(16) NULL,
       ADD COLUMN connected_at DATETIME NULL,
       ADD COLUMN ended_at DATETIME NULL,
       ADD COLUMN logged_at DATETIME NULL,
       ADD KEY idx_call_invites_status_created (status, created_at)',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'chat_messages' AND COLUMN_NAME = 'kind') = 0,
    'ALTER TABLE chat_messages
       ADD COLUMN kind ENUM(''message'',''call'') NOT NULL DEFAULT ''message'' AFTER sender_id,
       ADD COLUMN call_id VARCHAR(32) NULL,
       ADD COLUMN call_outcome VARCHAR(16) NULL,
       ADD COLUMN call_duration_sec INT UNSIGNED NULL,
       ADD UNIQUE KEY uq_messages_call_id (call_id)',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'device_tokens' AND COLUMN_NAME = 'call_ui') = 0,
    'ALTER TABLE device_tokens ADD COLUMN call_ui TINYINT(1) NOT NULL DEFAULT 0',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
