-- Per-session declare timestamps so late bids after result cannot win.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'market_daily' AND COLUMN_NAME = 'open_declared_at') = 0,
    'ALTER TABLE market_daily ADD COLUMN open_declared_at DATETIME NULL AFTER result_updated_at',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'market_daily' AND COLUMN_NAME = 'close_declared_at') = 0,
    'ALTER TABLE market_daily ADD COLUMN close_declared_at DATETIME NULL AFTER open_declared_at',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE market_daily
SET open_declared_at = COALESCE(open_declared_at, result_updated_at)
WHERE result_declared = 1
  AND result IS NOT NULL
  AND result <> '';

UPDATE market_daily
SET close_declared_at = COALESCE(close_declared_at, result_updated_at)
WHERE result_declared = 1
  AND result LIKE '%-%-%';
