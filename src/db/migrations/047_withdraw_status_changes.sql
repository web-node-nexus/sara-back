-- Admin status changes on decided withdrawals (Approved <-> Pending <-> Rejected).
-- Wallet effects are booked in wallet_ledger (ref_type 'withdraw_request');
-- this table keeps who changed what and why.
CREATE TABLE IF NOT EXISTS withdraw_status_changes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  withdraw_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  from_status VARCHAR(20) NOT NULL,
  to_status VARCHAR(20) NOT NULL,
  reason VARCHAR(255) NULL,
  ledger_id BIGINT UNSIGNED NULL,
  changed_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_withdraw_status_changes_wr (withdraw_id, id),
  KEY idx_withdraw_status_changes_user (user_id, created_at),
  CONSTRAINT fk_withdraw_status_change_wr FOREIGN KEY (withdraw_id)
    REFERENCES withdraw_requests(id) ON DELETE CASCADE,
  CONSTRAINT fk_withdraw_status_change_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
