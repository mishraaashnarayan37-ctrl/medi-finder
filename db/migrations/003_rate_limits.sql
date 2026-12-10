-- MedFinder: fixed-window rate-limit counters.
-- key = "<bucket>:<hashed visitor id>"; raw IP addresses are never stored.

CREATE TABLE rate_limits (
  key           text NOT NULL,
  window_start  timestamptz NOT NULL,
  hits          integer NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);
