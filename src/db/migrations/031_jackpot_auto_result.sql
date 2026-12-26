-- Jackpot auto-result toggle (extends app_settings single row)
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'jackpot_auto_result') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN jackpot_auto_result TINYINT(1) NOT NULL DEFAULT 1 AFTER starline_auto_result",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
