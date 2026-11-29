-- Hard monthly software-enforced resource usage counters (<= $10/month per resource).
CREATE TABLE IF NOT EXISTS resource_usage_monthly (
  month TEXT NOT NULL,
  resource TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (month, resource)
);
