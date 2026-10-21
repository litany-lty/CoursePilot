-- 快学播放器性能、内存与 AI 处理架构升级 v1 (2026-10-19)
-- 1. attempt 分项计量表（有界保留：最近 100 次或 30 天，5 MiB 上限）
CREATE TABLE IF NOT EXISTS processing_attempts (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  video_id           TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  node_key           TEXT NOT NULL,
  stage              TEXT NOT NULL,
  generation         INTEGER NOT NULL DEFAULT 1,
  attempt            INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL,
  queued_at          INTEGER NOT NULL,
  wall_start         INTEGER,
  wall_end           INTEGER,
  active_duration_ms INTEGER NOT NULL DEFAULT 0,
  wait_duration_ms   INTEGER NOT NULL DEFAULT 0,
  error_class        TEXT,
  usage_available    INTEGER NOT NULL DEFAULT 0,
  input_bytes        INTEGER NOT NULL DEFAULT 0,
  output_bytes       INTEGER NOT NULL DEFAULT 0,
  cache_hit          INTEGER NOT NULL DEFAULT 0,
  cancel_latency_ms  INTEGER
);

CREATE INDEX IF NOT EXISTS ix_processing_attempts_video
  ON processing_attempts(video_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS ix_processing_attempts_queued
  ON processing_attempts(queued_at DESC);

-- 2. 版本化产物清单（ArtifactStore 原子发布与依赖失效契约）
CREATE TABLE IF NOT EXISTS artifact_manifest (
  artifact_id    TEXT PRIMARY KEY,
  video_id       TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  source_version TEXT NOT NULL,
  kind           TEXT NOT NULL,
  recipe_version TEXT NOT NULL,
  model_identity TEXT NOT NULL,
  input_digest   TEXT NOT NULL,
  generation     INTEGER NOT NULL DEFAULT 1,
  state          TEXT NOT NULL,
  location       TEXT NOT NULL,
  byte_size      INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  UNIQUE(video_id, kind)
);

CREATE INDEX IF NOT EXISTS ix_artifact_manifest_video_kind
  ON artifact_manifest(video_id, kind);

-- 旧结果登记为 legacy manifest（§10 迁移切换步骤：后续由 is_artifact_manifest_ready 结合真实输入版本与业务表内容校验后复用）
INSERT OR IGNORE INTO artifact_manifest (
  artifact_id, video_id, source_version, kind, recipe_version, model_identity,
  input_digest, generation, state, location, byte_size, updated_at
)
SELECT
  video_id || ':' || artifact,
  video_id,
  fingerprint,
  artifact,
  'legacy',
  '',
  fingerprint,
  1,
  'ready',
  'db:' || artifact,
  0,
  generated_at
FROM ai_artifact_sources;

-- 3. 长稿提要 / 复查分块缓存结果（中断只补缺块，避免整份重跑）
CREATE TABLE IF NOT EXISTS chunk_results (
  video_id     TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  node_key     TEXT NOT NULL,
  chunk_key    TEXT NOT NULL,
  source_range TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  payload_ref  TEXT NOT NULL,
  validated_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, node_key, chunk_key)
);

CREATE INDEX IF NOT EXISTS ix_chunk_results_lookup
  ON chunk_results(video_id, node_key, input_digest);

-- 4. 外部源访问状态与租约元数据（仅本地保留，不进 CloudKit 同步）
CREATE TABLE IF NOT EXISTS source_access_records (
  source_id       TEXT PRIMARY KEY,
  video_id        TEXT REFERENCES videos(id) ON DELETE CASCADE,
  course_id       TEXT REFERENCES courses(id) ON DELETE CASCADE,
  original_path   TEXT NOT NULL,
  file_identity   TEXT,
  volume_identity TEXT,
  auth_origin     TEXT NOT NULL DEFAULT 'path',
  bookmark_blob   BLOB,
  access_state    TEXT NOT NULL DEFAULT 'ok',
  last_error      TEXT,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_source_access_video
  ON source_access_records(video_id);
CREATE INDEX IF NOT EXISTS ix_source_access_course
  ON source_access_records(course_id);

-- 5. 本地增量稀疏检索索引（FTS5 承载预分词二字词元 + CJK 单字 + 拉丁词）
CREATE TABLE IF NOT EXISTS search_index_meta (
  video_id       TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  course_id      TEXT NOT NULL,
  source_version TEXT NOT NULL,
  segment_count  INTEGER NOT NULL DEFAULT 0,
  slide_count    INTEGER NOT NULL DEFAULT 0,
  indexed_at     INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  doc_key UNINDEXED,
  video_id UNINDEXED,
  course_id UNINDEXED,
  source_kind UNINDEXED,
  source_id UNINDEXED,
  start_ms UNINDEXED,
  end_ms UNINDEXED,
  slide_page UNINDEXED,
  slide_image UNINDEXED,
  raw_text UNINDEXED,
  tokens,
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS tr_videos_delete_search_fts
AFTER DELETE ON videos
BEGIN
  DELETE FROM search_fts WHERE video_id = OLD.id;
END;
