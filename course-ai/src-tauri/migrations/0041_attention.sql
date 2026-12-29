-- 注意力节省：机器标记的来源与理由、用户手动纠正、大模型逐段判断的缓存。

-- heuristic = 本地规则；llm = 大模型逐段判断（前端优先采用）。reason 是大模型给的一句理由。
ALTER TABLE playback_marks ADD COLUMN source TEXT NOT NULL DEFAULT 'heuristic';
ALTER TABLE playback_marks ADD COLUMN reason TEXT NOT NULL DEFAULT '';

-- 用户手动纠正：这段是重点 / 按原速 / 可略。与机器标记分开存，重新标记不会冲掉。
CREATE TABLE attention_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('key', 'normal', 'filler')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_attention_overrides_video ON attention_overrides(video_id, start_ms);

-- 大模型逐段判断的结果缓存。transcript_sig 是文稿指纹：文稿改了缓存自动作废，
-- 没改时摘要/章节更新触发的重新标记直接复用，不再花钱重跑。
CREATE TABLE attention_blocks (
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  transcript_sig TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('key', 'normal', 'filler')),
  label TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_attention_blocks_video ON attention_blocks(video_id, start_ms);
