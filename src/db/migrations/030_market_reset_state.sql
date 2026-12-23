-- Tracks the last 02:00 IST live-board reset for main markets.
CREATE TABLE IF NOT EXISTS market_reset_state (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  last_game_date DATE NOT NULL,
  reset_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
