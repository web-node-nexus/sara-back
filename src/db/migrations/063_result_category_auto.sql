-- Per-category auto-result toggles for All Result (dpboss / personal / other).
-- Also created at runtime by app settings, so live does not need a migrate run.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'dpboss_auto_result') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN dpboss_auto_result TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'personal_auto_result') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN personal_auto_result TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'other_auto_result') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN other_auto_result TINYINT(1) NOT NULL DEFAULT 1",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
