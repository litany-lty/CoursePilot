use crate::db::Db;
use crate::error::AppResult;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

// 流水线阶段顺序：探测黑边 → 抽音频 → 语音识别 → 提取课件 → 课件文字 → 章节 → 摘要 → 笔记 → 出题 → 脑图。
// 字幕之后的 AI 产物全部由流水线自动生成，用户无需手动点「生成」。
// 课件两步与音频/识别并行跑（一个啃视频画面、一个啃音轨），但都在 AI 步骤之前收口，
// 好让总结、出题这些看得到课件页上的板书文字。
// 「crop」排最前：课件提取要按裁完的几何降采样采样帧，黑边探测必须在它之前收口。
// 探测平时在导入后由后台任务完成，流水线里这一步通常只是确认缓存已就绪。
pub const STAGES: &[&str] = &[
    "crop",
    "audio",
    "asr",
    "slides",
    "slides_ocr",
    "chapters",
    "summary",
    "notes",
    "quiz",
    "mindmap",
];

/// 业务跳过的文案。跳过不是「没做完」：这些阶段没干活，但也不欠活（自带字幕、没课件页、
/// 没配大模型…）。汇总完成度时必须与 done 同等看待，否则一条早就处理到头的视频会被算成
/// 9/10「部分完成」，卡片劝用户继续处理——点下去只是把整条捷径再空跑一遍。
///
/// 文案与前端 `src/lib/pipelineProgress.ts` 的 `SKIPPED_STAGE_MESSAGES` 必须逐条一致：
/// 两边各有一份「算不算完成」的判断，文案对不上就会同一条视频两个结论。
pub const SKIP_SUBTITLE_AUDIO: &str = "自带字幕，无需抽音轨";
pub const SKIP_RESUME_AUDIO: &str = "已有文稿，无需抽音轨";
pub const SKIP_SLIDES_DISABLED: &str = "已在设置里关闭自动提取课件";
pub const SKIP_NO_VIDEO_STREAM: &str = "音频没有画面，已跳过课件";
pub const SKIP_NO_SLIDES: &str = "没有找到课件页，已跳过";
pub const SKIP_NO_LLM: &str = "未配置大模型，已跳过自动生成（可在设置→大模型配置后手动生成）";
pub const SKIP_ACCOUNT_HALTED: &str =
    "已跳过：上一步因账号问题失败（余额、密钥或权限），接着跑也是同样结果。处理好之后，可在各面板右下角手动生成。";
pub const SKIP_DEPENDENCY_HALTED: &str =
    "已跳过：生成讲稿提要的模型因账号问题失败，后续任务依赖同一份提要。处理好该 Profile 后，可在各面板右下角手动生成。";

pub const SKIPPED_STAGE_MESSAGES: &[&str] = &[
    SKIP_SUBTITLE_AUDIO,
    SKIP_RESUME_AUDIO,
    SKIP_SLIDES_DISABLED,
    SKIP_NO_VIDEO_STREAM,
    SKIP_NO_SLIDES,
    SKIP_NO_LLM,
    SKIP_ACCOUNT_HALTED,
    SKIP_DEPENDENCY_HALTED,
];

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Job {
    pub id: String,
    pub video_id: String,
    pub stage: String,
    pub status: String,
    pub progress: f64,
    pub message: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
}

pub async fn ensure_jobs(db: &Db, video_id: &str) -> AppResult<Vec<Job>> {
    let mut tx = db.pool.begin().await?;
    let mut output = Vec::new();
    for stage in STAGES {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO processing_jobs(id,video_id,stage,status,progress)
             VALUES (?,?,?,?,?)
             ON CONFLICT(video_id,stage) DO NOTHING",
        )
        .bind(&id)
        .bind(video_id)
        .bind(stage)
        .bind("pending")
        .bind(0.0)
        .execute(&mut *tx)
        .await?;
        let job = sqlx::query_as("SELECT * FROM processing_jobs WHERE video_id=? AND stage=?")
            .bind(video_id)
            .bind(stage)
            .fetch_one(&mut *tx)
            .await?;
        output.push(job);
    }
    tx.commit().await?;
    Ok(output)
}

/// 再次入队时清除上一次停止/失败的状态，保留已完成和正在运行的步骤。
pub async fn prepare_retry(db: &Db, video_id: &str) -> AppResult<Vec<Job>> {
    ensure_jobs(db, video_id).await?;
    sqlx::query(
        "UPDATE processing_jobs
         SET status='pending', progress=0, message=NULL, started_at=NULL, finished_at=NULL
         WHERE video_id=? AND status IN ('failed','canceled')",
    )
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    let mut jobs = list_for_video(db, video_id).await?;
    jobs.sort_by_key(|job| STAGES.iter().position(|stage| *stage == job.stage).unwrap_or(STAGES.len()));
    Ok(jobs)
}

/// 只确保「黑边探测」这一行任务存在（导入后后台探测用）。
/// 与 [`ensure_jobs`] 不同：不建整条流水线的全部阶段，只建 crop 一个。
pub async fn ensure_crop_job(db: &Db, video_id: &str) -> AppResult<()> {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO processing_jobs(id,video_id,stage,status,progress)
         VALUES (?,?,?,?,?)
         ON CONFLICT(video_id,stage) DO NOTHING",
    )
    .bind(&id)
    .bind(video_id)
    .bind("crop")
    .bind("pending")
    .bind(0.0)
    .execute(&db.pool)
    .await?;
    Ok(())
}

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_ATTEMPT_ROWS: i64 = 100;
const MAX_ATTEMPT_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const EVENT_COALESCE_INTERVAL: Duration = Duration::from_millis(150);
const EVENT_COALESCE_MIN_DELTA: f64 = 0.02;

struct ActiveAttemptTimer {
    attempt_id: String,
    started_instant: Instant,
}

fn active_timers() -> &'static Mutex<HashMap<String, ActiveAttemptTimer>> {
    static TIMERS: OnceLock<Mutex<HashMap<String, ActiveAttemptTimer>>> = OnceLock::new();
    TIMERS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct LastEmittedJobEvent {
    at: Instant,
    status: String,
    progress: f64,
    message: Option<String>,
}

fn emitted_cache() -> &'static Mutex<HashMap<(String, String), LastEmittedJobEvent>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), LastEmittedJobEvent>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn start(db: &Db, job_id: &str) -> AppResult<()> {
    let now = Utc::now().timestamp_millis();
    sqlx::query(
        "UPDATE processing_jobs
         SET status='running', progress=0.0, message=NULL, started_at=?, finished_at=NULL
         WHERE id=?",
    )
    .bind(now)
    .bind(job_id)
    .execute(&db.pool)
    .await?;

    if let Ok(Some((video_id, stage))) = sqlx::query_as::<_, (String, String)>(
        "SELECT video_id, stage FROM processing_jobs WHERE id=?",
    )
    .bind(job_id)
    .fetch_optional(&db.pool)
    .await
    {
        let prev_attempts: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM processing_attempts WHERE video_id=? AND stage=?",
        )
        .bind(&video_id)
        .bind(&stage)
        .fetch_one(&db.pool)
        .await
        .unwrap_or(0);
        let attempt_id = Uuid::new_v4().to_string();
        let node_key = format!("{video_id}:{stage}");
        let _ = sqlx::query(
            "INSERT INTO processing_attempts(
               id, run_id, video_id, node_key, stage, generation, attempt, status,
               queued_at, wall_start
             ) VALUES (?,?,?,?,?,1,?,'running',?,?)",
        )
        .bind(&attempt_id)
        .bind(job_id)
        .bind(&video_id)
        .bind(&node_key)
        .bind(&stage)
        .bind(prev_attempts + 1)
        .bind(now)
        .bind(now)
        .execute(&db.pool)
        .await;
        active_timers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                job_id.to_string(),
                ActiveAttemptTimer {
                    attempt_id,
                    started_instant: Instant::now(),
                },
            );
    }
    Ok(())
}

async fn finish_attempt_row(db: &Db, job_id: &str, status: &str, error_class: Option<&str>) {
    let timer = active_timers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(job_id);
    let Some(timer) = timer else {
        return;
    };
    let active_ms = timer.started_instant.elapsed().as_millis() as i64;
    let now = Utc::now().timestamp_millis();
    let _ = sqlx::query(
        "UPDATE processing_attempts
         SET status=?, wall_end=?, active_duration_ms=?, error_class=?
         WHERE id=?",
    )
    .bind(status)
    .bind(now)
    .bind(active_ms)
    .bind(error_class)
    .bind(&timer.attempt_id)
    .execute(&db.pool)
    .await;

    // 有界保留：最近 100 条且不超过 30 天。
    let cutoff = now - MAX_ATTEMPT_AGE_MS;
    let _ = sqlx::query(
        "DELETE FROM processing_attempts
         WHERE queued_at < ?
            OR id NOT IN (
              SELECT id FROM processing_attempts ORDER BY queued_at DESC LIMIT ?
            )",
    )
    .bind(cutoff)
    .bind(MAX_ATTEMPT_ROWS)
    .execute(&db.pool)
    .await;
}

pub async fn update_progress(
    db: &Db,
    job_id: &str,
    progress: f64,
    msg: Option<&str>,
) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET progress=?, message=? WHERE id=?")
        .bind(progress)
        .bind(msg)
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn finish(db: &Db, job_id: &str) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET status='done', progress=1.0, finished_at=? WHERE id=?")
        .bind(Utc::now().timestamp_millis())
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    finish_attempt_row(db, job_id, "succeeded", None).await;
    Ok(())
}

pub async fn fail(db: &Db, job_id: &str, err: &str) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET status='failed', message=?, finished_at=? WHERE id=?")
        .bind(err)
        .bind(Utc::now().timestamp_millis())
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    finish_attempt_row(db, job_id, "failed", Some("pipeline_error")).await;
    Ok(())
}

/// 跳过/取消某步（如未配置大模型）：用 canceled 而非 failed，避免红色报错与触发整条重试。
pub async fn cancel(db: &Db, job_id: &str, msg: &str) -> AppResult<()> {
    sqlx::query(
        "UPDATE processing_jobs SET status='canceled', message=?, finished_at=? WHERE id=?",
    )
    .bind(msg)
    .bind(Utc::now().timestamp_millis())
    .bind(job_id)
    .execute(&db.pool)
    .await?;
    finish_attempt_row(db, job_id, "canceled", None).await;
    Ok(())
}

pub async fn list_for_video(db: &Db, video_id: &str) -> AppResult<Vec<Job>> {
    Ok(
        sqlx::query_as("SELECT * FROM processing_jobs WHERE video_id=? ORDER BY stage")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?,
    )
}

#[derive(Serialize, Clone)]
pub struct JobEvent {
    pub video_id: String,
    pub job_id: String,
    pub stage: String,
    pub status: String,
    pub progress: f64,
    pub message: Option<String>,
}

/// 判断高频进度事件是否应发送（终态/状态跳变立即发，运行中按 150ms 或 >=2% 变化合并）。
pub fn should_emit_job_event(event: &JobEvent) -> bool {
    let now = Instant::now();
    let key = (event.video_id.clone(), event.stage.clone());
    let mut guard = emitted_cache().lock().unwrap_or_else(|e| e.into_inner());
    if event.status != "running" || event.progress <= 0.02 || event.progress >= 0.99 {
        guard.insert(
            key,
            LastEmittedJobEvent {
                at: now,
                status: event.status.clone(),
                progress: event.progress,
                message: event.message.clone(),
            },
        );
        return true;
    }
    if let Some(prev) = guard.get(&key) {
        let same_status = prev.status == event.status;
        let same_msg = prev.message == event.message;
        let recent = now.duration_since(prev.at) < EVENT_COALESCE_INTERVAL;
        let small_delta = (event.progress - prev.progress).abs() < EVENT_COALESCE_MIN_DELTA;
        if same_status && same_msg && recent && small_delta {
            return false;
        }
    }
    guard.insert(
        key,
        LastEmittedJobEvent {
            at: now,
            status: event.status.clone(),
            progress: event.progress,
            message: event.message.clone(),
        },
    );
    true
}

pub fn emit_update(app: &AppHandle, event: JobEvent) {
    if should_emit_job_event(&event) {
        app.emit("job:update", event).ok();
    }
}

#[tauri::command]
pub async fn cmd_list_jobs(
    state: tauri::State<'_, crate::commands::courses::AppState>,
    video_id: String,
) -> AppResult<Vec<Job>> {
    list_for_video(&state.db, &video_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use tempfile::tempdir;

    #[tokio::test]
    async fn lifecycle_transitions() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        let jobs = ensure_jobs(&db, &video.id).await.unwrap();
        assert_eq!(jobs.len(), STAGES.len());
        for job in &jobs {
            assert_eq!(job.status, "pending");
        }

        let audio = jobs.iter().find(|job| job.stage == "audio").unwrap();
        start(&db, &audio.id).await.unwrap();
        update_progress(&db, &audio.id, 0.5, Some("halfway"))
            .await
            .unwrap();
        finish(&db, &audio.id).await.unwrap();

        let after = list_for_video(&db, &video.id).await.unwrap();
        let after_audio = after.iter().find(|job| job.stage == "audio").unwrap();
        assert_eq!(after_audio.status, "done");
        assert!((after_audio.progress - 1.0).abs() < 1e-6);

        start(&db, &audio.id).await.unwrap();
        let restarted = list_for_video(&db, &video.id).await.unwrap();
        let restarted_audio = restarted.iter().find(|job| job.stage == "audio").unwrap();
        assert_eq!(restarted_audio.status, "running");
        assert_eq!(restarted_audio.finished_at, None);
        assert!(restarted_audio.progress < 1e-6);
    }

    #[tokio::test]
    async fn retry_resets_stopped_steps_but_preserves_completed_work() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db")).await.unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into()).await.unwrap();
        let path = dir.path().join("v.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, path, None).await.unwrap();
        let original = ensure_jobs(&db, &video.id).await.unwrap();
        for job in &original {
            if job.stage == "audio" { finish(&db, &job.id).await.unwrap(); }
            else if job.stage == "crop" { start(&db, &job.id).await.unwrap(); }
            else if job.stage == "chapters" { fail(&db, &job.id, "model failed").await.unwrap(); }
            else { cancel(&db, &job.id, "已取消").await.unwrap(); }
        }
        let retried = prepare_retry(&db, &video.id).await.unwrap();
        assert_eq!(retried.iter().map(|job| job.stage.as_str()).collect::<Vec<_>>(), STAGES);
        for job in retried {
            match job.stage.as_str() {
                "audio" => { assert_eq!(job.status, "done"); assert_eq!(job.progress, 1.0); }
                "crop" => assert_eq!(job.status, "running"),
                _ => {
                    assert_eq!(job.status, "pending");
                    assert_eq!(job.progress, 0.0);
                    assert!(job.message.is_none());
                    assert!(job.finished_at.is_none());
                }
            }
        }
    }

    #[tokio::test]
    async fn concurrent_ensure_jobs_reuses_one_row_per_stage() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        let (first, second) =
            tokio::join!(ensure_jobs(&db, &video.id), ensure_jobs(&db, &video.id));
        let first = first.unwrap();
        let second = second.unwrap();

        assert_eq!(first.len(), STAGES.len());
        assert_eq!(second.len(), STAGES.len());
        for stage in STAGES {
            let first_id = &first.iter().find(|job| &job.stage == stage).unwrap().id;
            let second_id = &second.iter().find(|job| &job.stage == stage).unwrap().id;
            assert_eq!(first_id, second_id);
        }
        let row_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM processing_jobs WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(row_count.0, STAGES.len() as i64);
    }

    #[tokio::test]
    async fn ensure_crop_job_creates_only_the_crop_stage() {
        // 导入后后台探测只建 crop 一行，不提前把整条流水线的阶段都排上。
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        ensure_crop_job(&db, &video.id).await.unwrap();
        let jobs = list_for_video(&db, &video.id).await.unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].stage, "crop");

        // 幂等：再调一次不重复建行。
        ensure_crop_job(&db, &video.id).await.unwrap();
        assert_eq!(list_for_video(&db, &video.id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn ensure_jobs_rolls_back_partial_initialization() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TRIGGER reject_chapters
             BEFORE INSERT ON processing_jobs
             WHEN NEW.stage = 'chapters'
             BEGIN
               SELECT RAISE(ABORT, 'test failure');
             END;",
        )
        .execute(&db.pool)
        .await
        .unwrap();

        assert!(ensure_jobs(&db, &video.id).await.is_err());
        let row_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM processing_jobs WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(row_count.0, 0);
    }
}
