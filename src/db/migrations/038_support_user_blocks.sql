-- Providers can block a player from support chat and calls.
CREATE TABLE IF NOT EXISTS support_user_blocks (
  user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  blocked_by BIGINT UNSIGNED NOT NULL,
  reason VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_support_blocks_by (blocked_by),
  CONSTRAINT fk_support_block_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_support_block_provider FOREIGN KEY (blocked_by) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
