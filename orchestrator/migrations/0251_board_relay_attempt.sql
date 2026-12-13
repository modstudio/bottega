CREATE TABLE board_relay_attempt (
  record_id TEXT NOT NULL PRIMARY KEY,
  emission_id TEXT NOT NULL,
  reader_session TEXT NOT NULL,
  message_source TEXT NOT NULL CHECK (message_source IN ('local','hosted')),
  message_record_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered','held','denied','expired','no-status','socket-error')),
  recorded_at TEXT NOT NULL
);
CREATE UNIQUE INDEX board_relay_attempt_emission_message
ON board_relay_attempt(emission_id,message_source,message_record_id);
CREATE INDEX board_relay_attempt_recorded ON board_relay_attempt(recorded_at);
