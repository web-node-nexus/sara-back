-- User Support screen: WhatsApp chat + in-app support chat. At least one stays on.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'whatsapp_chat_status') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN whatsapp_chat_status TINYINT(1) NOT NULL DEFAULT 1 AFTER whatsapp_number",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'support_chat_status') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN support_chat_status TINYINT(1) NOT NULL DEFAULT 1 AFTER whatsapp_chat_status",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
