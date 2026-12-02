CREATE TABLE history (
  id TEXT PRIMARY KEY NOT NULL,
  captured_at TEXT NOT NULL,
  waste_detected INTEGER NOT NULL,
  analysis_status TEXT,
  observation TEXT
);
--> statement-breakpoint
CREATE INDEX history_captured_at ON history(captured_at DESC);
