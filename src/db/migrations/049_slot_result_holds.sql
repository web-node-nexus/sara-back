-- Starline / jackpot slots whose result was reversed by the admin for a day.
-- The auto-result jobs skip held slots until the admin declares them again.
CREATE TABLE IF NOT EXISTS slot_result_holds (
  market_id VARCHAR(64) NOT NULL,
  result_date DATE NOT NULL,
  held_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (market_id, result_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
