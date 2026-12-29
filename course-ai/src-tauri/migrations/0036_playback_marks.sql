CREATE TABLE playback_marks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('filler', 'key')),
  label TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_playback_marks_video ON playback_marks(video_id, start_ms);
