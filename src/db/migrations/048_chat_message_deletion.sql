-- Chat message deletion: "delete for everyone" keeps the row (masked in the API),
-- "delete for me" hides a message for one account only. Call history lists
-- call events by kind, newest first.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'chat_messages' AND COLUMN_NAME = 'deleted_at') = 0,
    'ALTER TABLE chat_messages
       ADD COLUMN deleted_at DATETIME NULL,
       ADD COLUMN deleted_by BIGINT UNSIGNED NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'chat_messages' AND INDEX_NAME = 'idx_messages_kind_id') = 0,
    'ALTER TABLE chat_messages ADD KEY idx_messages_kind_id (kind, id)',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS chat_message_hidden (
  user_id BIGINT UNSIGNED NOT NULL,
  message_id BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, message_id),
  KEY idx_hidden_message (message_id),
  CONSTRAINT fk_hidden_message FOREIGN KEY (message_id)
    REFERENCES chat_messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_hidden_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
