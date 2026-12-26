-- Starline result stores the opened pana along with the ank
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'starline_results'
       AND COLUMN_NAME = 'open_pana') = 0,
    "ALTER TABLE starline_results
       ADD COLUMN open_pana CHAR(3) NULL AFTER open_digit",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
