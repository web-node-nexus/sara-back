-- Who declared the daily result: scrape | admin. Admin result is never overwritten by scrape.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'market_daily'
       AND COLUMN_NAME = 'result_source') = 0,
    "ALTER TABLE market_daily ADD COLUMN result_source ENUM('scrape','admin') NULL DEFAULT NULL AFTER result_declared",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
