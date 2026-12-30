-- Game Play Off toggle: when on, the player app shows only a wait screen.
-- Also created at runtime by appSettings, so live does not need a migrate run.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'game_play_off') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN game_play_off TINYINT(1) NOT NULL DEFAULT 0",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
