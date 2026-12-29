-- Provider "clear chat": hide a thread and its current messages for that staff
-- account only. The player and other providers keep the conversation.
CREATE TABLE IF NOT EXISTS chat_thread_clears (
  user_id BIGINT UNSIGNED NOT NULL,
  thread_id BIGINT UNSIGNED NOT NULL,
  cleared_message_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cleared_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, thread_id),
  KEY idx_thread_clears_thread (thread_id),
  CONSTRAINT fk_thread_clear_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_thread_clear_thread FOREIGN KEY (thread_id)
    REFERENCES chat_threads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
