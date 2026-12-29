-- 批量预处理的持久队列。
--
-- 同时最多跑两个视频，其余按入队顺序等待。队列写在库里，是为了进程被杀掉、
-- 应用崩溃或关机之后还能按原来的顺序接着跑。已经完成的阶段留在 processing_jobs
-- 里，恢复时不会重做。
CREATE TABLE processing_queue (
  video_id TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  enqueued_at INTEGER NOT NULL
);

CREATE INDEX processing_queue_position ON processing_queue(position, enqueued_at);
