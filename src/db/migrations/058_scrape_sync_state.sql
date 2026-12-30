-- Once-a-day market scrape: saved website catalog and last completed sync.
-- Also created at runtime by scrapeSyncStore, so live does not need a migrate run.
CREATE TABLE IF NOT EXISTS scrape_sync_state (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  last_sync_date DATE NOT NULL,
  synced_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS scrape_market_catalog (
  name_key VARCHAR(120) NOT NULL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  timing VARCHAR(255) NULL,
  chart_slug VARCHAR(160) NULL,
  updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
