ALTER TABLE history ADD COLUMN cat_id TEXT;
--> statement-breakpoint
ALTER TABLE history ADD COLUMN presence_seconds REAL;
--> statement-breakpoint
CREATE TABLE cats (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  age REAL,
  breed TEXT NOT NULL DEFAULT '',
  photo TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX history_cat_id ON history(cat_id, captured_at);
