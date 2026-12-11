-- Daily aggregate rollups for Apex public telemetry.
-- No identifiers, no IPs, no user content. Retention: 25 months.

CREATE TABLE IF NOT EXISTS daily_rollups (
  day TEXT NOT NULL,          -- YYYY-MM-DD (UTC)
  metric TEXT NOT NULL,       -- e.g. 'dau', 'wau', 'mau', 'version', 'module', 'provider', 'cohort'
  bucket TEXT NOT NULL,       -- enum value or semver, never free text
  count INTEGER NOT NULL,
  PRIMARY KEY (day, metric, bucket)
);

CREATE INDEX IF NOT EXISTS idx_daily_rollups_day ON daily_rollups (day);
CREATE INDEX IF NOT EXISTS idx_daily_rollups_metric ON daily_rollups (metric, day);
