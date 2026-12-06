-- Separate from the generic request limiter, which clears its own fixed windows.
CREATE TABLE login_ip_lockouts (
  ip_key TEXT PRIMARY KEY,
  failures TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(failures)),
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX login_ip_lockouts_updated ON login_ip_lockouts(updated_at);
