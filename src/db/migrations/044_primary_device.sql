-- Single ringing device per account: the device that logged in last owns pushes and calls.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'device_tokens' AND COLUMN_NAME = 'device_id') = 0,
    'ALTER TABLE device_tokens ADD COLUMN device_id VARCHAR(64) NULL, ADD KEY idx_device_tokens_user_device (user_id, device_id)',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'primary_device_id') = 0,
    'ALTER TABLE users ADD COLUMN primary_device_id VARCHAR(64) NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
