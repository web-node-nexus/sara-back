-- Shared support greeting sent automatically after a player's first chat message.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings' AND COLUMN_NAME = 'support_welcome_message') = 0,
    'ALTER TABLE app_settings
       ADD COLUMN support_welcome_enabled TINYINT(1) NOT NULL DEFAULT 1,
       ADD COLUMN support_welcome_message VARCHAR(1000) NULL,
       ADD COLUMN support_welcome_updated_by BIGINT UNSIGNED NULL,
       ADD COLUMN support_welcome_updated_at DATETIME NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'chat_messages' AND COLUMN_NAME = 'is_auto') = 0,
    'ALTER TABLE chat_messages ADD COLUMN is_auto TINYINT(1) NOT NULL DEFAULT 0',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
