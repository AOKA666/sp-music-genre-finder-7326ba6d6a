-- Additive schema for shipsite_events (Shipsite measurement plan, "Events").
-- Table and indexes only. No deletion trigger, no seeding, no cleanup:
-- removing rows older than 90 days requires separate owner authorization.
CREATE TABLE IF NOT EXISTS shipsite_events (
  id TEXT PRIMARY KEY CHECK (
    length(id) = 20
    AND id LIKE 'evt_%'
    AND id GLOB 'evt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
  ),
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  props TEXT,
  occurred_at TEXT NOT NULL,
  sid TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_shipsite_events_occurred_at
  ON shipsite_events (occurred_at);

CREATE INDEX IF NOT EXISTS idx_shipsite_events_sid
  ON shipsite_events (sid);
