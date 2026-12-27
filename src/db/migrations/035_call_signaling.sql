-- HTTP WebRTC signaling fallback + connected status for voice calls
SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'call_invites'
       AND COLUMN_NAME = 'offer_sdp') = 0,
    'ALTER TABLE call_invites ADD COLUMN offer_sdp MEDIUMTEXT NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'call_invites'
       AND COLUMN_NAME = 'answer_sdp') = 0,
    'ALTER TABLE call_invites ADD COLUMN answer_sdp MEDIUMTEXT NULL',
    'SELECT 1'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

ALTER TABLE call_invites
  MODIFY COLUMN status ENUM('ringing', 'accepted', 'connected', 'rejected', 'ended')
  NOT NULL DEFAULT 'ringing';

CREATE TABLE IF NOT EXISTS call_ice_candidates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  call_id VARCHAR(32) NOT NULL,
  uid VARCHAR(32) NOT NULL,
  candidate TEXT NOT NULL,
  sdp_mid VARCHAR(64) NULL,
  sdp_mline_index INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_call_ice_call_id (call_id, id)
);
