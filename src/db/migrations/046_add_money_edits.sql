-- Admin corrections to manual Add Money credits. The original ledger row stays
-- untouched; each edit books a separate wallet adjustment (ref_type 'add_money_edit').
CREATE TABLE IF NOT EXISTS add_money_edits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ledger_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  old_amount DECIMAL(14,2) NOT NULL,
  new_amount DECIMAL(14,2) NOT NULL,
  delta DECIMAL(14,2) NOT NULL,
  correction_ledger_id BIGINT UNSIGNED NULL,
  edited_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_add_money_edits_ledger (ledger_id),
  KEY idx_add_money_edits_user (user_id, created_at),
  CONSTRAINT fk_add_money_edit_ledger FOREIGN KEY (ledger_id)
    REFERENCES wallet_ledger(id) ON DELETE CASCADE,
  CONSTRAINT fk_add_money_edit_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
