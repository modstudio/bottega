CREATE TEMP TABLE board_reach_delivery_before_socket_relay AS
SELECT * FROM board_reach_delivery;
--> statement-breakpoint
DROP TABLE board_reach_delivery;
--> statement-breakpoint
CREATE TABLE board_reach_delivery (
  record_id TEXT NOT NULL PRIMARY KEY,
  message_source TEXT NOT NULL CHECK (message_source IN ('local','hosted')),
  message_record_id TEXT NOT NULL,
  reader_session TEXT NOT NULL,
  reader_project TEXT NOT NULL,
  delivery_point TEXT NOT NULL CHECK (delivery_point IN ('session-start','after-tool-call','stop','heartbeat-monitor','socket-relay')),
  blocked_stop INTEGER NOT NULL CHECK (blocked_stop IN (0,1)),
  audience TEXT NOT NULL,
  acknowledgement_required INTEGER NOT NULL CHECK (acknowledgement_required IN (0,1)),
  posted_at TEXT NOT NULL,
  expires_at TEXT,
  session_started_at TEXT NOT NULL,
  posting_timing TEXT NOT NULL CHECK (posting_timing IN ('before-session','after-session')),
  concern TEXT NOT NULL CHECK (concern IN ('concerned','not-concerned','unqualified')),
  recorded_at TEXT NOT NULL,
  emission_id TEXT,
  purpose TEXT NOT NULL DEFAULT 'information' CHECK (purpose IN ('information','request','standing'))
);
INSERT INTO board_reach_delivery SELECT * FROM board_reach_delivery_before_socket_relay;
CREATE INDEX board_reach_delivery_recorded ON board_reach_delivery(recorded_at);
CREATE INDEX board_reach_delivery_message ON board_reach_delivery(message_record_id);
CREATE UNIQUE INDEX board_reach_delivery_emission_message
ON board_reach_delivery(emission_id,message_source,message_record_id) WHERE emission_id IS NOT NULL;
--> statement-breakpoint
DROP TABLE board_reach_delivery_before_socket_relay;
