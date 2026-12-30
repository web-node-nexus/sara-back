-- Merchant UPI deposit gateway. Also created at runtime by app settings,
-- so live does not need a migrate run.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'deposit_merchant_upi') = 0,
    'ALTER TABLE app_settings ADD COLUMN deposit_merchant_upi VARCHAR(120) NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
