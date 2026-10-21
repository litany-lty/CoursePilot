CREATE TABLE transcript_reviews (
  video_id TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  content_type TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  replacement_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
