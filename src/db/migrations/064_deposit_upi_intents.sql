-- Per-app UPI intent toggles for Add Money. Also created at runtime.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'deposit_gpay_intent') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN deposit_gpay_intent TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'deposit_phonepe_intent') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN deposit_phonepe_intent TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'deposit_paytm_intent') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN deposit_paytm_intent TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
