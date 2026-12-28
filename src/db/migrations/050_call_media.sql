-- Voice transport chosen by the caller's app: 'agora' for current builds,
-- NULL for older builds that still use peer-to-peer WebRTC.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'call_invites' AND COLUMN_NAME = 'media') = 0,
    'ALTER TABLE call_invites ADD COLUMN media VARCHAR(12) NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
