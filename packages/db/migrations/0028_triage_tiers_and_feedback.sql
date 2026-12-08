-- Triage tiering on digests and low-friction triage feedback telemetry on events.
ALTER TABLE digests ADD COLUMN triage_plan TEXT NOT NULL DEFAULT '{}';
ALTER TABLE digests ADD COLUMN preference_version TEXT;

ALTER TABLE events ADD COLUMN triage_tier TEXT;
ALTER TABLE events ADD COLUMN reason_tag TEXT;
ALTER TABLE events ADD COLUMN meta TEXT;

CREATE INDEX events_triage_feedback ON events(user_id, day, kind, source)
  WHERE source='triage' OR kind IN ('skip','unskip','save','library_transition');

UPDATE litscout_schema SET version=27;
