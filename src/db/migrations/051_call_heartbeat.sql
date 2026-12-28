-- Last time each participant's app checked in during a call. A live call whose
-- other side stops checking in (app killed, phone offline) is ended for both.
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'call_invites' AND COLUMN_NAME = 'caller_seen_at') = 0,
    'ALTER TABLE call_invites
       ADD COLUMN caller_seen_at DATETIME NULL,
       ADD COLUMN callee_seen_at DATETIME NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
