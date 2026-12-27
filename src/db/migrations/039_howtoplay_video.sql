-- How to Play tutorial video URL + media kind for uploaded videos
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'app_settings'
       AND COLUMN_NAME = 'how_to_play_video_url') = 0,
    "ALTER TABLE app_settings
       ADD COLUMN how_to_play_video_url VARCHAR(500) NULL AFTER website",
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @kind := (
  SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'media_files' AND COLUMN_NAME = 'kind'
  LIMIT 1
);
SET @sql := IF(
  @kind IS NOT NULL AND @kind NOT LIKE '%video%',
  "ALTER TABLE media_files MODIFY kind ENUM('image','file','audio','video') NOT NULL",
  'SELECT 1'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
