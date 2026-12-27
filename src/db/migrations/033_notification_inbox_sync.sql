-- Keep player inbox in sync with admin notification history.
-- Safe to re-run: migrate.js applies every file on each migrate.

DELETE un FROM user_notifications un
LEFT JOIN notification_history nh ON nh.id = un.history_id
WHERE un.history_id IS NOT NULL AND nh.id IS NULL;

-- Already-read admin messages should not stay on the player list.
DELETE FROM user_notifications
WHERE kind = 'admin' AND is_read = 1;

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'user_notifications'
       AND INDEX_NAME = 'idx_user_notifications_history') = 0,
    'ALTER TABLE user_notifications ADD INDEX idx_user_notifications_history (history_id)',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'user_notifications'
       AND CONSTRAINT_NAME = 'fk_user_notifications_history') = 0,
    'ALTER TABLE user_notifications
       ADD CONSTRAINT fk_user_notifications_history
       FOREIGN KEY (history_id) REFERENCES notification_history(id)
       ON DELETE CASCADE',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
