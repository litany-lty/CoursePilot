pub mod ai;
pub mod aliyun_asr;
pub mod aliyun_ocr;
pub mod bilibili_extra;
pub mod deepseek_ocr;
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub mod apple_vision;
pub mod asr;
pub mod asr_cache;
pub mod assistant;
pub mod audio;
pub mod concepts;
pub mod crop_detect;
pub mod download;
pub mod ocr;
pub mod playable;
pub mod rag;
pub mod search_terms;
pub mod silence;
pub mod handout;
pub mod subscriptions;
pub mod translate;
pub mod media_kind;
pub mod slides;
pub mod subtitle;
pub mod transcript_correction;
pub mod transcript_review;
pub mod volcengine_asr;
pub mod volcengine_auc;

use crate::commands::courses::AppState;
use crate::commands::videos::Video;
use crate::error::{AppError, AppResult};
use crate::jobs::{self, emit_update, JobEvent};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AsrBackend {
    Whisper,
    Volcengine,
    Aliyun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TranscriptCorrectionOutcome {
    Applied,
    NoProvider,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VolcengineUploadMode {
    WholeFile,
    Chunked,
}

fn asr_done_message(count: usize, outcome: TranscriptCorrectionOutcome) -> String {
    match outcome {
        TranscriptCorrectionOutcome::Applied => format!("{count} segments"),
        TranscriptCorrectionOutcome::NoProvider => {
            format!("{count} segments；未配置大模型，当前为原始文稿")
        }
        TranscriptCorrectionOutcome::Failed => {
            format!("{count} segments；AI 纠错失败，已保留原始文稿")
        }
    }
}

/// 把用户填的热词（按行，或中英文逗号、顿号分隔）切成去空、去重的词表。
fn split_terms(raw: &str) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    raw.split(['\n', '\r', ',', '，', '、'])
        .map(str::trim)
        .filter(|term| !term.is_empty())
        .filter(|term| seen.insert(term.to_string()))
        .map(str::to_string)
        .collect()
}

fn asr_backend_or_default(value: Option<String>) -> AsrBackend {
    asr_backend_for_os(value, std::env::consts::OS)
}

fn asr_backend_for_os(value: Option<String>, os: &str) -> AsrBackend {
    match value.as_deref().map(str::trim) {
        Some("volcengine") => AsrBackend::Volcengine,
        Some("aliyun") => AsrBackend::Aliyun,
        Some("whisper") if !is_mobile_os(os) => AsrBackend::Whisper,
        _ => default_asr_backend_for_os(os),
    }
}

fn default_asr_backend_for_os(os: &str) -> AsrBackend {
    if is_mobile_os(os) {
        AsrBackend::Aliyun
    } else {
        AsrBackend::Whisper
    }
}

fn is_mobile_os(os: &str) -> bool {
    os == "android" || os == "ios"
}

fn volcengine_upload_mode_for_os(os: &str) -> VolcengineUploadMode {
    if is_mobile_os(os) {
        VolcengineUploadMode::WholeFile
    } else {
        VolcengineUploadMode::Chunked
    }
}

fn select_whisper_model(app_data: &Path, preferred_id: &str) -> Option<(String, PathBuf)> {
    let preferred_path = crate::commands::whisper::model_path(app_data, preferred_id);
    if crate::commands::whisper::is_model_available(&preferred_path) {
        return Some((preferred_id.to_string(), preferred_path));
    }
    crate::commands::whisper::MODELS.iter().find_map(|model| {
        let path = crate::commands::whisper::model_path(app_data, model.id);
        crate::commands::whisper::is_model_available(&path).then(|| (model.id.to_string(), path))
    })
}

fn whisper_language_or_default(value: Option<String>) -> String {
    value
        .filter(|language| !language.trim().is_empty())
        .unwrap_or_else(|| "zh".into())
}

/// 这次处理能不能直接用自带字幕，从而整个跳过语音识别。
///
/// **必须在抽音轨之前调用。** 原来的顺序是先抽再判：一节一小时的课要把整个文件解码
/// 一遍、写出约 115MB 的 WAV，然后才走进这个分支——那份音频一次都没被读过，
/// 用户白等那几十秒。
///
/// 只登记了路径不算数，文件得真的在：字幕是导入时下载到磁盘上的，用户可能把它删了
/// 或者搬走了。那种情况下老老实实去识别，而不是抱着一个不存在的路径往下走。
fn subtitle_shortcut(subtitle_path: Option<&str>) -> Option<std::path::PathBuf> {
    let path = std::path::PathBuf::from(subtitle_path?);
    path.is_file().then_some(path)
}

/// 断点续跑时不必重做抽音轨的说明：文稿已经在库里，这一步的用途（喂给识别）已经满足。
const TRANSCRIPT_RESUME_SKIP_AUDIO: &str = jobs::SKIP_RESUME_AUDIO;

async fn run_all(
    app: AppHandle,
    video_id: String,
    slides_cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    slides_done: tokio::sync::oneshot::Sender<()>,
) -> AppResult<()> {
    let state = app.state::<AppState>();
    let db = state.db.clone();
    let video: Video = sqlx::query_as("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(&video_id)
        .fetch_one(&db.pool)
        .await?;

    sqlx::query("UPDATE videos SET processed_status='processing' WHERE id=?")
        .bind(&video_id)
        .execute(&db.pool)
        .await?;

    let jobs_list = jobs::ensure_jobs(&db, &video_id).await?;
    for job in &jobs_list {
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: job.id.clone(),
                stage: job.stage.clone(),
                status: job.status.clone(),
                progress: job.progress,
                message: job.message.clone(),
            },
        );
    }

    // 黑边探测排最前：课件提取要按裁完的几何降采样采样帧，必须在它之前收口。
    // 平时导入后的后台任务已写好缓存，这一步通常只是标 done 跳过。
    run_crop_stage(&app, &db, &video_id, &jobs_list).await;

    // 课件提取与语音识别并行：一个啃画面、一个啃音轨，互不抢资源。句柄留到 AI 步骤前收口。
    let slides_task = {
        let app = app.clone();
        let db = db.clone();
        let video_id = video_id.clone();
        let jobs_list = jobs_list.clone();
        tauri::async_runtime::spawn(async move {
            run_slides_stage(&app, &db, &video_id, &jobs_list, &slides_cancel).await;
            let _ = slides_done.send(());
        })
    };

    let backend = asr_backend_or_default(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='asr_backend'")
            .fetch_optional(&db.pool)
            .await?,
    );
    let audio_purpose = match backend {
        AsrBackend::Whisper => audio::AudioPurpose::Whisper,
        AsrBackend::Volcengine => {
            audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Volcengine)
        }
        AsrBackend::Aliyun => audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Aliyun),
    };

    let audio_job = jobs_list
        .iter()
        .find(|job| job.stage == "audio")
        .ok_or_else(|| AppError::Pipeline("missing audio job".into()))?
        .clone();
    let asr_job = jobs_list
        .iter()
        .find(|job| job.stage == "asr")
        .ok_or_else(|| AppError::Pipeline("missing asr job".into()))?
        .clone();

    // 断点续跑：识别已完成，或文稿已经落库（识别写完、纠错还没标完成），
    // 都跳过抽音频和 Whisper。已经认过的内容不重跑。
    let transcript_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM transcripts WHERE video_id=?")
            .bind(&video_id)
            .fetch_one(&db.pool)
            .await?;
    if asr_job.status == "done" || transcript_count > 0 {
        // 入队时 mark_pipeline_starting 已经把首个待办阶段标成 running（1%「正在准备处理」），
        // 而这条捷径之后不会再碰抽音轨。这里以前只给界面发了个 done 事件、没落库：事件
        // 到得了界面，落不了盘，下次读回 processing_jobs 仍是那条 running，于是一个早就
        // 处理完的视频会永远显示「处理中 · 提取音频 1%」，界面还会一直把它留在队列里。
        // 音频的用途（喂给识别）已经由现有文稿满足，按「跳过」落库，与自带字幕那条分支一致。
        if audio_job.status == "done" {
            emit_update(
                &app,
                JobEvent {
                    video_id: video_id.clone(),
                    job_id: audio_job.id.clone(),
                    stage: "audio".into(),
                    status: "done".into(),
                    progress: 1.0,
                    message: None,
                },
            );
        } else {
            jobs::cancel(&db, &audio_job.id, TRANSCRIPT_RESUME_SKIP_AUDIO).await?;
            emit_update(
                &app,
                JobEvent {
                    video_id: video_id.clone(),
                    job_id: audio_job.id.clone(),
                    stage: "audio".into(),
                    status: "canceled".into(),
                    progress: 0.0,
                    message: Some(TRANSCRIPT_RESUME_SKIP_AUDIO.into()),
                },
            );
        }
        if asr_job.status != "done" {
            jobs::start(&db, &asr_job.id).await?;
            emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.90, "正在 AI 纠正文稿").await?;
            if let Ok(Some((provider, model))) = crate::commands::ai::provider_for_db(
                &db,
                crate::llm::profiles::AiTask::Correction,
            )
            .await
            {
                let sink = {
                    let app = app.clone();
                    let db = db.clone();
                    let video_id = video_id.clone();
                    let job_id = asr_job.id.clone();
                    move |at: f64, message: &str| {
                        let progress = 0.90 + 0.09 * at;
                        let db_clone = db.clone();
                        let job_clone = job_id.clone();
                        let msg_owned = message.to_string();
                        tauri::async_runtime::spawn(async move {
                            let _ = jobs::update_progress(&db_clone, &job_clone, progress, Some(&msg_owned)).await;
                        });
                        emit_stage(&app, &video_id, &job_id, "asr", "running", progress, Some(message));
                    }
                };
                if let Err(error) = transcript_correction::autocorrect_transcript(
                    &db,
                    &provider,
                    &model,
                    &video_id,
                    Some(&sink),
                )
                .await
                {
                    tracing::warn!("中断后续跑纠错失败，保留已有文稿: {error}");
                }
                let _ = emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.99, "正在复查整篇字幕").await;
                let review_sink = {
                    let app = app.clone();
                    let db = db.clone();
                    let video_id = video_id.clone();
                    let job_id = asr_job.id.clone();
                    move |at: f64, message: &str| {
                        let progress = 0.99 + 0.009 * at;
                        let db_clone = db.clone();
                        let job_clone = job_id.clone();
                        let msg_owned = message.to_string();
                        tauri::async_runtime::spawn(async move {
                            let _ = jobs::update_progress(&db_clone, &job_clone, progress, Some(&msg_owned)).await;
                        });
                        emit_stage(&app, &video_id, &job_id, "asr", "running", progress, Some(message));
                    }
                };
                let _ = transcript_review::review_transcript(
                    &db,
                    &provider,
                    &model,
                    &video_id,
                    &review_sink,
                )
                .await;
            }
            let _ = jobs::finish(&db, &asr_job.id).await;
        }
        let _ = crate::commands::playback_marks::generate_playback_marks_fast(&db, &video_id).await;
        let _ = app.emit("playback-marks:updated", &video_id);
        sqlx::query("UPDATE videos SET processed_status='done' WHERE id=?")
            .bind(&video_id)
            .execute(&db.pool)
            .await?;
        // 抽音轨这一行上面已经按 done / 跳过分别落库并推送，别再统一改写成 done：
        // 界面说完成、库里说跳过，两边又对不上了。
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: asr_job.id.clone(),
                stage: asr_job.stage.clone(),
                status: "done".into(),
                progress: 1.0,
                message: None,
            },
        );
        // AI 步骤要看到板书文字，等课件那条支线收口再开始。
        let _ = slides_task.await;
        run_ai_followups(&app, &db, &video_id, &jobs_list).await;
        return Ok(());
    }

    // 自带字幕的视频根本不用识别，这一判断必须排在抽音轨**之前**。
    //
    // 原来的顺序是先抽再判：一节一小时的课要把整个文件解码一遍、写出约 115MB 的 WAV，
    // 然后走进这个分支，那份音频一次都没被读过。用户等的那几十秒纯属白等。
    const SUBTITLE_SKIP_AUDIO: &str = jobs::SKIP_SUBTITLE_AUDIO;
    if let Some(sub_path) = subtitle_shortcut(video.subtitle_path.as_deref()) {
        // 抽音轨这一步没失败，是压根不需要——标成「已跳过」而不是「完成」。
        let _ = jobs::cancel(&db, &audio_job.id, SUBTITLE_SKIP_AUDIO).await;
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: audio_job.id.clone(),
                stage: "audio".into(),
                status: "canceled".into(),
                progress: 0.0,
                message: Some(SUBTITLE_SKIP_AUDIO.into()),
            },
        );

        jobs::start(&db, &asr_job.id).await?;
        emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.3, "导入 B站自带字幕").await?;
        let srt_text = tokio::fs::read_to_string(&sub_path).await?;

        // 是否对字幕走 AI 纠错：视频级偏好（导入时勾选）> 全局开关，再要求有可用大模型。
        let autocorrect = subtitle::autocorrect_enabled(&db, &video_id).await?;
        let correct = if autocorrect {
            crate::commands::ai::provider_for_db(&db, crate::llm::profiles::AiTask::Correction)
                .await?
        } else {
            None
        };
        if correct.is_some() {
            emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.6, "正在 AI 纠正字幕")
                .await?;
        }

        let count = subtitle::ingest_subtitle(&db, &video_id, &srt_text, correct).await?;
        let review_note = if autocorrect {
            match crate::commands::ai::provider_for_db(
                &db,
                crate::llm::profiles::AiTask::Correction,
            )
            .await?
            {
                Some((provider, model)) => {
                    emit_running_progress(
                        &app,
                        &db,
                        &video_id,
                        &asr_job.id,
                        0.85,
                        "正在复查整篇字幕",
                    )
                    .await?;
                    match transcript_review::review_transcript(
                        &db,
                        &provider,
                        &model,
                        &video_id,
                        &|_, _| {},
                    )
                    .await
                    {
                        Ok(review) => {
                            format!(" · 复查：{}（{}）", review.topic, review.content_type)
                        }
                        Err(error) => {
                            eprintln!("transcript review skipped after failure: {error}");
                            String::new()
                        }
                    }
                }
                None => String::new(),
            }
        } else {
            String::new()
        };

        // 消化完成：清空 path（保留 lang 作来源展示），标记完成。
        sqlx::query("UPDATE videos SET subtitle_path=NULL, processed_status='done' WHERE id=?")
            .bind(&video_id)
            .execute(&db.pool)
            .await?;
        let _ = crate::commands::playback_marks::generate_playback_marks_fast(&db, &video_id).await;
        let _ = app.emit("playback-marks:updated", &video_id);
        let msg = format!("{count} segments（来源：B站字幕）{review_note}");
        jobs::update_progress(&db, &asr_job.id, 1.0, Some(&msg)).await?;
        jobs::finish(&db, &asr_job.id).await?;
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: asr_job.id.clone(),
                stage: "asr".into(),
                status: "done".into(),
                progress: 1.0,
                message: Some(msg),
            },
        );
        // AI 步骤要看到板书文字，等课件那条支线收口再开始。
        let _ = slides_task.await;
        run_ai_followups(&app, &db, &video_id, &jobs_list).await;
        return Ok(());
    }

    let data_dir = std::path::PathBuf::from(&video.data_dir);
    let existing_wav = data_dir.join("audio.wav");
    let prepared_audio = if audio_job.status == "done"
        && existing_wav.is_file()
        && existing_wav.metadata().map(|meta| meta.len() > 44).unwrap_or(false)
    {
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: audio_job.id.clone(),
                stage: "audio".into(),
                status: "done".into(),
                progress: 1.0,
                message: None,
            },
        );
        audio::PreparedAudio::new(existing_wav, "audio/wav", "wav")
    } else {
        jobs::start(&db, &audio_job.id).await?;
        emit_update(
            &app,
            JobEvent {
                video_id: video_id.clone(),
                job_id: audio_job.id.clone(),
                stage: "audio".into(),
                status: "running".into(),
                progress: 0.0,
                message: None,
            },
        );
        match audio::prepare_for_asr(
        &app,
        std::path::Path::new(&video.file_path),
        &data_dir,
        audio_purpose,
    )
    .await
    {
        Ok(audio) => {
            jobs::finish(&db, &audio_job.id).await?;
            emit_update(
                &app,
                JobEvent {
                    video_id: video_id.clone(),
                    job_id: audio_job.id.clone(),
                    stage: "audio".into(),
                    status: "done".into(),
                    progress: 1.0,
                    message: None,
                },
            );
            audio
        }
        Err(error) => {
            mark_failed(&db, &video_id).await?;
            jobs::fail(&db, &audio_job.id, &error.to_string()).await?;
            emit_update(
                &app,
                JobEvent {
                    video_id,
                    job_id: audio_job.id,
                    stage: "audio".into(),
                    status: "failed".into(),
                    progress: 0.0,
                    message: Some(error.to_string()),
                },
            );
            return Err(error);
        }
    }
    };

    // 音频先留着。文稿落库之后才删。中途崩溃或退出时，下次直接用这份 WAV 接着识别。
    jobs::start(&db, &asr_job.id).await?;
    emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.05, "准备识别引擎").await?;

    let audio_path = prepared_audio.path.clone();

    let asr_result = match backend {
        AsrBackend::Whisper => {
            let model_id: String =
                sqlx::query_scalar("SELECT value FROM settings WHERE key='whisper_model'")
                    .fetch_optional(&db.pool)
                    .await?
                    .unwrap_or_else(|| "large-v3-turbo".into());
            let app_data = app.path().app_data_dir().expect("app_data_dir");
            let Some((active_model_id, model_path)) = select_whisper_model(&app_data, &model_id)
            else {
                return fail_asr(
                    &app,
                    &db,
                    &video_id,
                    &asr_job.id,
                    "no valid whisper model installed. Open Settings -> Whisper to download one."
                        .to_string(),
                )
                .await;
            };
            if active_model_id != model_id {
                emit_running_progress(
                    &app,
                    &db,
                    &video_id,
                    &asr_job.id,
                    0.08,
                    &format!("使用可用模型：{active_model_id}"),
                )
                .await?;
            }

            let lang = whisper_language_or_default(
                sqlx::query_scalar::<_, String>(
                    "SELECT value FROM settings WHERE key='asr_language'",
                )
                .fetch_optional(&db.pool)
                .await?,
            );
            emit_running_progress(
                &app,
                &db,
                &video_id,
                &asr_job.id,
                0.18,
                &format!("Whisper 识别中（{lang}）"),
            )
            .await?;
            let progress_app = app.clone();
            let progress_db = db.clone();
            let progress_video = video_id.clone();
            let progress_job = asr_job.id.clone();
            asr::run_whisper_resumable(
                &db,
                &video_id,
                &audio_path,
                &model_path,
                Some(&lang),
                move |done, total| {
                    let progress = 0.18 + 0.68 * (done as f64 / total.max(1) as f64);
                    let msg = format!("Whisper 识别 {done}/{total} 段");
                    let db_clone = progress_db.clone();
                    let job_clone = progress_job.clone();
                    let msg_clone = msg.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = jobs::update_progress(&db_clone, &job_clone, progress, Some(&msg_clone)).await;
                    });
                    emit_stage(
                        &progress_app,
                        &progress_video,
                        &progress_job,
                        "asr",
                        "running",
                        progress,
                        Some(&msg),
                    );
                },
            )
            .await
        }
        AsrBackend::Volcengine => {
            let app_id = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_app_id'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_default();
            let access_token =
                crate::llm::keychain::get_secret_or_legacy(&db, "volcengine_asr_access_token")
                    .await?
                    .unwrap_or_default();
            emit_running_progress(
                &app,
                &db,
                &video_id,
                &asr_job.id,
                0.16,
                "切分音频，准备分段上传",
            )
            .await?;
            // 分段并行上传：把长音频切成多段 MP3 分别提交、并行识别，再按时间偏移合并，
            // 比整段上传快很多（服务端并行处理 + 单段体积小，避免 413）。段长/并发可在
            // 设置里覆盖；默认 5 分钟一段、4 路并发，每段指数回退重试两次。
            let chunk_secs = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_chunk_secs'",
            )
            .fetch_optional(&db.pool)
            .await?
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(volcengine_auc::DEFAULT_CHUNK_SECS);
            let concurrency = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_concurrency'",
            )
            .fetch_optional(&db.pool)
            .await?
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(volcengine_auc::DEFAULT_CONCURRENCY);

            // 热词 + 上下文：默认把「标题 / 课程名」放进上下文，再追加用户在设置里填的
            // 自定义上下文与热词，拼成 request.context 一起下发，帮助模型转录更准。
            let hotwords: Vec<String> = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_hotwords'",
            )
            .fetch_optional(&db.pool)
            .await?
            .map(|raw| split_terms(&raw))
            .unwrap_or_default();
            let course_name =
                sqlx::query_scalar::<_, String>("SELECT name FROM courses WHERE id=?")
                    .bind(&video.course_id)
                    .fetch_optional(&db.pool)
                    .await?
                    .unwrap_or_default();
            let custom_context = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_context'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_default();
            let mut context_lines: Vec<String> = Vec::new();
            if !video.title.trim().is_empty() {
                context_lines.push(format!("标题：{}", video.title.trim()));
            }
            if !course_name.trim().is_empty() {
                context_lines.push(format!("课程：{}", course_name.trim()));
            }
            context_lines.extend(
                custom_context
                    .lines()
                    .map(|line| line.trim().to_string())
                    .filter(|line| !line.is_empty()),
            );
            let context = volcengine_auc::build_context_json(&hotwords, &context_lines);

            match volcengine_upload_mode_for_os(std::env::consts::OS) {
                VolcengineUploadMode::WholeFile => {
                    let _ = (chunk_secs, concurrency);
                    emit_running_progress(
                        &app,
                        &db,
                        &video_id,
                        &asr_job.id,
                        0.28,
                        "云端识别中（火山引擎）",
                    )
                    .await?;
                    volcengine_auc::run_volcengine_file(
                        &audio_path,
                        &app_id,
                        &access_token,
                        context.as_deref(),
                        &prepared_audio.format,
                    )
                    .await
                }
                VolcengineUploadMode::Chunked => {
                    emit_running_progress(
                        &app,
                        &db,
                        &video_id,
                        &asr_job.id,
                        0.28,
                        "云端分段识别中（火山引擎）",
                    )
                    .await?;
                    // 断点续跑：分片认完就落库，中途退出（点停、崩溃、关机）时
                    // 已经付过钱的那些分片下次直接取回，不用从第一片重来。
                    // 识别参数拌进键里，改了热词/上下文就不会命中。
                    let cache = asr_cache::ChunkCache {
                        db: &db,
                        video_id: &video_id,
                        params: format!(
                            "volcengine-auc|{}",
                            context.as_deref().unwrap_or_default()
                        ),
                    };
                    volcengine_auc::run_volcengine_file_chunked(
                        &audio_path,
                        &app_id,
                        &access_token,
                        chunk_secs,
                        concurrency,
                        context.clone(),
                        Some(&cache),
                    )
                    .await
                }
            }
        }
        AsrBackend::Aliyun => {
            let api_key = crate::llm::keychain::get_secret_or_legacy(&db, "dashscope_api_key")
                .await?
                .unwrap_or_default();
            let model = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='aliyun_asr_model'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_else(|| aliyun_asr::DEFAULT_MODEL.to_string());
            let language = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='asr_language'",
            )
            .fetch_optional(&db.pool)
            .await?;
            // 「自动检测」或未设置时不传语言提示，让模型自动识别。
            let language = language
                .as_deref()
                .map(str::trim)
                .filter(|l| !l.is_empty() && *l != "auto");
            emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.16, "准备上传音频").await?;
            emit_running_progress(
                &app,
                &db,
                &video_id,
                &asr_job.id,
                0.28,
                &format!("云端识别中（阿里云 {model}）"),
            )
            .await?;
            aliyun_asr::run_aliyun(
                &audio_path,
                &prepared_audio.mime,
                &api_key,
                &model,
                language,
            )
            .await
        }
    };

    match asr_result {
        Ok(json) => {
            emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.88, "解析识别结果").await?;
            emit_running_progress(&app, &db, &video_id, &asr_job.id, 0.89, "写入原始文稿").await?;
            let count = asr::store_transcripts_with_raw_backup(&db, &video_id, &json).await?;
            prepared_audio.cleanup();
            // 整份文稿已经落库，分片断点缓存的使命就结束了。留着的话，用户明确要求
            // 「重新处理」时会静默拿回旧结果——那时他要的恰恰是重认一遍。
            // 清理失败只是留下一点垃圾，不该让这一步失败。
            if let Err(error) = asr_cache::clear(&db, &video_id).await {
                tracing::warn!(%error, "清理分片识别缓存失败");
            }
            let final_message = match crate::commands::ai::provider_for_db(
                &db,
                crate::llm::profiles::AiTask::Correction,
            )
            .await?
            {
                Some((provider, model)) => {
                    emit_running_progress(
                        &app,
                        &db,
                        &video_id,
                        &asr_job.id,
                        0.90,
                        "正在 AI 纠正文稿",
                    )
                    .await?;
                    // 纠错分批跑，每批一次模型往返。把批进度铺进 0.90–0.99：
                    // 长课要纠十几批，此前整段都压在一个静止的 98% 下面。
                    let sink = {
                        let app = app.clone();
                        let db = db.clone();
                        let video_id = video_id.clone();
                        let job_id = asr_job.id.clone();
                        move |at: f64, message: &str| {
                            let progress = 0.90 + 0.09 * at;
                            let db_clone = db.clone();
                            let job_clone = job_id.clone();
                            let msg_owned = message.to_string();
                            tauri::async_runtime::spawn(async move {
                                let _ = jobs::update_progress(&db_clone, &job_clone, progress, Some(&msg_owned)).await;
                            });
                            emit_stage(
                                &app,
                                &video_id,
                                &job_id,
                                "asr",
                                "running",
                                progress,
                                Some(message),
                            );
                        }
                    };
                    let correction_message = match transcript_correction::autocorrect_transcript(
                        &db,
                        &provider,
                        &model,
                        &video_id,
                        Some(&sink),
                    )
                    .await
                    {
                        Ok(()) => asr_done_message(count, TranscriptCorrectionOutcome::Applied),
                        Err(error) => {
                            eprintln!("transcript correction skipped after failure: {error}");
                            asr_done_message(count, TranscriptCorrectionOutcome::Failed)
                        }
                    };
                    emit_running_progress(
                        &app,
                        &db,
                        &video_id,
                        &asr_job.id,
                        0.99,
                        "正在复查整篇字幕",
                    )
                    .await?;
                    let review_sink = {
                        let app = app.clone();
                        let db = db.clone();
                        let video_id = video_id.clone();
                        let job_id = asr_job.id.clone();
                        move |at: f64, message: &str| {
                            let progress = 0.99 + 0.009 * at;
                            let db_clone = db.clone();
                            let job_clone = job_id.clone();
                            let msg_owned = message.to_string();
                            tauri::async_runtime::spawn(async move {
                                let _ = jobs::update_progress(&db_clone, &job_clone, progress, Some(&msg_owned)).await;
                            });
                            emit_stage(
                                &app,
                                &video_id,
                                &job_id,
                                "asr",
                                "running",
                                progress,
                                Some(message),
                            );
                        }
                    };
                    match transcript_review::review_transcript(
                        &db,
                        &provider,
                        &model,
                        &video_id,
                        &review_sink,
                    )
                    .await
                    {
                        Ok(review) => format!(
                            "{correction_message} · 复查：{}（{}）",
                            review.topic, review.content_type
                        ),
                        Err(error) => {
                            eprintln!("transcript review skipped after failure: {error}");
                            correction_message
                        }
                    }
                }
                None => asr_done_message(count, TranscriptCorrectionOutcome::NoProvider),
            };
            jobs::update_progress(&db, &asr_job.id, 1.0, Some(&final_message)).await?;
            jobs::finish(&db, &asr_job.id).await?;
            emit_update(
                &app,
                JobEvent {
                    video_id: video_id.clone(),
                    job_id: asr_job.id,
                    stage: "asr".into(),
                    status: "done".into(),
                    progress: 1.0,
                    message: Some(final_message),
                },
            );
            sqlx::query("UPDATE videos SET processed_status='done' WHERE id=?")
                .bind(&video_id)
                .execute(&db.pool)
                .await?;
            let _ = crate::commands::playback_marks::generate_playback_marks_fast(&db, &video_id).await;
            let _ = app.emit("playback-marks:updated", &video_id);
        }
        Err(error) => {
            mark_failed(&db, &video_id).await?;
            jobs::fail(&db, &asr_job.id, &error.to_string()).await?;
            emit_update(
                &app,
                JobEvent {
                    video_id,
                    job_id: asr_job.id,
                    stage: "asr".into(),
                    status: "failed".into(),
                    progress: 0.0,
                    message: Some(error.to_string()),
                },
            );
            return Err(error);
        }
    }

    // 字幕就绪后自动续跑「章节 → 笔记」。这些是增值步骤，失败不影响视频已 done 的状态。
    // AI 步骤要看到板书文字，等课件那条支线收口再开始。
    let _ = slides_task.await;
    run_ai_followups(&app, &db, &video_id, &jobs_list).await;

    Ok(())
}

/// 自动提取课件是否开启。默认开；设置里显式关掉的课程/用户才跳过。
async fn slides_auto_enabled(db: &crate::db::Db) -> bool {
    let value: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key='slides_auto_extract'")
            .fetch_optional(&db.pool)
            .await
            .ok()
            .flatten();
    !matches!(value.as_deref().map(str::trim), Some("off") | Some("false"))
}

/// 导入后自动跑「提取课件 → 识别课件文字」。与抽音频/语音识别并行（一个啃画面、一个啃音轨），
/// 但在 AI 步骤之前收口，好让总结、出题看得到板书。尽力而为：失败只标记该 job，
/// 不影响字幕与后续 AI。
async fn run_slides_stage(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
    jobs_list: &[jobs::Job],
    cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    let (Some(extract_job), Some(ocr_job)) = (
        jobs_list.iter().find(|job| job.stage == "slides"),
        jobs_list.iter().find(|job| job.stage == "slides_ocr"),
    ) else {
        return;
    };

    if !slides_auto_enabled(db).await {
        for job in [extract_job, ocr_job] {
            let msg = jobs::SKIP_SLIDES_DISABLED;
            let _ = jobs::cancel(db, &job.id, msg).await;
            emit_stage(
                app,
                video_id,
                &job.id,
                &job.stage,
                "canceled",
                0.0,
                Some(msg),
            );
        }
        return;
    }

    // 播客、录音等纯音频没有画面，课件两步直接跳过（不当成失败标红）。
    if extract_job.status != "done" {
        let path: String = sqlx::query_scalar("SELECT file_path FROM videos WHERE id=?")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await
            .unwrap_or_default();
        if !path.is_empty() && !media_kind::has_video_stream(std::path::Path::new(&path)).await {
            let msg = jobs::SKIP_NO_VIDEO_STREAM;
            for job in [extract_job, ocr_job] {
                let _ = jobs::cancel(db, &job.id, msg).await;
                emit_stage(app, video_id, &job.id, &job.stage, "canceled", 0.0, Some(msg));
            }
            return;
        }
    }

    let state = app.state::<AppState>();

    // 断点续跑：已提取过就不重复通读整段视频，直接数库里的页数进 OCR。
    let pages = if extract_job.status == "done" {
        emit_stage(app, video_id, &extract_job.id, "slides", "done", 1.0, None);
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM slides WHERE video_id=?")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await
            .unwrap_or(0) as usize
    } else {
        let _ = jobs::start(db, &extract_job.id).await;
        emit_stage(
            app,
            video_id,
            &extract_job.id,
            "slides",
            "running",
            0.02,
            Some("提取课件页"),
        );
        // 通读整段视频是耗时大头，截图只占尾巴，进度条按这个比例分。
        let mut on_progress = |progress: slides::ExtractProgress| {
            let ratio = if progress.total == 0 {
                0.0
            } else {
                progress.done as f64 / progress.total as f64
            };
            let value = if progress.phase == "sample" {
                0.02 + 0.68 * ratio
            } else {
                0.70 + 0.30 * ratio
            };
            emit_stage(
                app,
                video_id,
                &extract_job.id,
                "slides",
                "running",
                value,
                None,
            );
        };
        match crate::commands::slides::extract_slides_for_video(
            &state,
            video_id,
            None,
            &cancel,
            &mut on_progress,
        )
        .await
        {
            Ok(count) => {
                let msg = format!("提取到 {count} 页课件");
                let _ = jobs::finish(db, &extract_job.id).await;
                emit_stage(
                    app,
                    video_id,
                    &extract_job.id,
                    "slides",
                    "done",
                    1.0,
                    Some(&msg),
                );
                count
            }
            Err(error) => {
                // 用户点了「取消处理」时提取也会报错，但那不是失败，别在界面上标红。
                let stopped = cancel.load(std::sync::atomic::Ordering::SeqCst);
                let msg = if stopped {
                    "已取消".to_string()
                } else {
                    error.to_string()
                };
                let status = if stopped { "canceled" } else { "failed" };
                if stopped {
                    let _ = jobs::cancel(db, &extract_job.id, &msg).await;
                } else {
                    let _ = jobs::fail(db, &extract_job.id, &msg).await;
                }
                emit_stage(
                    app,
                    video_id,
                    &extract_job.id,
                    "slides",
                    status,
                    0.0,
                    Some(&msg),
                );
                return;
            }
        }
    };

    // 没有课件页的视频（纯讲授、口播）不必白跑一遍 OCR。
    if pages == 0 {
        let msg = jobs::SKIP_NO_SLIDES;
        let _ = jobs::cancel(db, &ocr_job.id, msg).await;
        emit_stage(
            app,
            video_id,
            &ocr_job.id,
            "slides_ocr",
            "canceled",
            0.0,
            Some(msg),
        );
        return;
    }

    if ocr_job.status == "done" {
        emit_stage(
            app,
            video_id,
            &ocr_job.id,
            "slides_ocr",
            "done",
            1.0,
            ocr_job.message.as_deref(),
        );
        return;
    }

    let _ = jobs::start(db, &ocr_job.id).await;
    emit_stage(
        app,
        video_id,
        &ocr_job.id,
        "slides_ocr",
        "running",
        0.02,
        Some("识别课件文字"),
    );
    let mut on_progress = |done: usize, total: usize| {
        let value = if total == 0 {
            1.0
        } else {
            done as f64 / total as f64
        };
        emit_stage(
            app,
            video_id,
            &ocr_job.id,
            "slides_ocr",
            "running",
            value,
            None,
        );
    };
    match crate::commands::slides::ocr_slides_for_video(
        &state,
        video_id,
        false,
        &cancel,
        &mut on_progress,
    )
    .await
    {
        // 取消时已认出的页留在库里，标成「已跳过」而不是完成——还有页没认，下次要接着跑。
        Ok(outcome) if outcome.canceled || cancel.load(std::sync::atomic::Ordering::SeqCst) => {
            let msg = format!("已取消，{} 页已认出", outcome.recognized);
            let _ = jobs::cancel(db, &ocr_job.id, &msg).await;
            emit_stage(
                app,
                video_id,
                &ocr_job.id,
                "slides_ocr",
                "canceled",
                0.0,
                Some(&msg),
            );
        }
        // 引擎整体不可用时会止损，不再把同一错误打到剩余几十页。已写库的结果保留，
        // 但作业必须明确失败，不能把未尝试页藏起来再报 done/100%。
        Ok(outcome)
            if outcome.stopped_early
                || (outcome.attempted > 0 && outcome.failed == outcome.attempted) =>
        {
            let remaining = outcome.total.saturating_sub(outcome.attempted);
            let msg = format!(
                "OCR 提前停止：已尝试 {}/{} 页，{} 页认出文字，{} 页失败，剩余 {remaining} 页未尝试：{}",
                outcome.attempted,
                outcome.total,
                outcome.recognized,
                outcome.failed,
                outcome.error.as_deref().unwrap_or("未知错误")
            );
            let _ = jobs::fail(db, &ocr_job.id, &msg).await;
            let progress = if outcome.total == 0 {
                0.0
            } else {
                outcome.attempted as f64 / outcome.total as f64
            };
            emit_stage(
                app,
                video_id,
                &ocr_job.id,
                "slides_ocr",
                "failed",
                progress,
                Some(&msg),
            );
        }
        // 有页失败但不是全军覆没：识别出来的确实写进库了，这一步算完成，
        // 但失败必须写进步骤消息里——不然界面只报「认出 9 页」，另外 90 页的失败无处可查。
        Ok(outcome) if outcome.failed > 0 => {
            let msg = format!(
                "{}/{pages} 页认出文字，{} 页失败：{}",
                outcome.recognized,
                outcome.failed,
                outcome.error.as_deref().unwrap_or("未知错误")
            );
            let _ = jobs::finish(db, &ocr_job.id).await;
            emit_stage(
                app,
                video_id,
                &ocr_job.id,
                "slides_ocr",
                "done",
                1.0,
                Some(&msg),
            );
        }
        Ok(outcome) => {
            let msg = format!("{}/{pages} 页认出文字", outcome.recognized);
            let _ = jobs::finish(db, &ocr_job.id).await;
            emit_stage(
                app,
                video_id,
                &ocr_job.id,
                "slides_ocr",
                "done",
                1.0,
                Some(&msg),
            );
        }
        Err(error) => {
            let msg = error.to_string();
            let _ = jobs::fail(db, &ocr_job.id, &msg).await;
            emit_stage(
                app,
                video_id,
                &ocr_job.id,
                "slides_ocr",
                "failed",
                0.0,
                Some(&msg),
            );
        }
    }
}

/// 是否已有黑边探测结果（crop_top 非空）。
async fn crop_detected(db: &crate::db::Db, video_id: &str) -> bool {
    sqlx::query_scalar::<_, Option<f64>>("SELECT crop_top FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten()
        .flatten()
        .is_some()
}

/// 「黑边探测」这一阶段，排在最前。课件提取要按裁完的几何降采样采样帧，
/// 探测必须在它之前收口。平时导入后的后台任务已把结果写好，这里通常只是确认缓存。
async fn run_crop_stage(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
    jobs_list: &[jobs::Job],
) {
    let Some(crop_job) = jobs_list.iter().find(|job| job.stage == "crop") else {
        return;
    };
    // 已有探测结果：标 done 跳过（导入后台任务可能已测完）。
    if crop_detected(db, video_id).await {
        let _ = jobs::finish(db, &crop_job.id).await;
        emit_stage(app, video_id, &crop_job.id, "crop", "done", 1.0, None);
        return;
    }
    if crop_job.status == "done" {
        return;
    }
    let state = app.state::<AppState>();
    // 用取消登记表去重：导入后台任务（或播放器兜底）可能正在测同一段视频。
    // 已经有人在测就等它收口，别起第二份 ffmpeg。
    let key = crate::pipeline::crop_detect::cancel_key(video_id);
    let Some(cancel) = state.register_cancel_if_free(&key) else {
        for _ in 0..120 {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            if crop_detected(db, video_id).await {
                break;
            }
            let status: Option<String> = sqlx::query_scalar(
                "SELECT status FROM processing_jobs WHERE video_id=? AND stage='crop'",
            )
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await
            .ok()
            .flatten();
            if matches!(status.as_deref(), Some("done" | "failed" | "canceled")) {
                break;
            }
        }
        return;
    };
    // 拿到了探测的独占权：自己测一遍（可被 cmd_cancel_crop_detect 收掉）。
    let _ = jobs::start(db, &crop_job.id).await;
    emit_stage(
        app,
        video_id,
        &crop_job.id,
        "crop",
        "running",
        0.1,
        Some("探测黑边"),
    );
    let path: String = sqlx::query_scalar("SELECT file_path FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_one(&db.pool)
        .await
        .unwrap_or_default();
    let _ =
        crate::pipeline::crop_detect::ensure_crop(db, video_id, PathBuf::from(path), &cancel).await;
    let _ = jobs::finish(db, &crop_job.id).await;
    emit_stage(app, video_id, &crop_job.id, "crop", "done", 1.0, None);
    state.unregister_cancel(&key, &cancel);
}

/// 后台跑一次黑边探测（导入后 / 播放器发现没有记录时触发）。
///
/// 用取消登记表去重：同一视频已有探测在跑就不再起一份，避免两份 ffmpeg 抢同一段
/// 视频。结果写库后，前端轮询 `cmd_ensure_crop` 就能读到。探测期间可被
/// `cmd_cancel_crop_detect` 收掉（切走视频时）。
pub fn spawn_crop_detection(app: AppHandle, video_id: String) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let db = state.db.clone();
        let Some(video) =
            sqlx::query_as::<_, Video>("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
                .bind(&video_id)
                .fetch_optional(&db.pool)
                .await
                .ok()
                .flatten()
        else {
            return;
        };
        if !crate::storage::internal_cover_path(&db, &video_id).is_file() {
            let _ = crate::commands::videos::video_cover_bytes(&db, &video_id).await;
        }
        if video.crop_top.is_some() {
            return; // 已有缓存
        }
        let key = crate::pipeline::crop_detect::cancel_key(&video_id);
        let Some(cancel) = state.register_cancel_if_free(&key) else {
            return; // 已在测
        };
        let _ = jobs::ensure_crop_job(&db, &video_id).await;
        let Some(job) = sqlx::query_as::<_, jobs::Job>(
            "SELECT * FROM processing_jobs WHERE video_id=? AND stage='crop'",
        )
        .bind(&video_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten() else {
            state.unregister_cancel(&key, &cancel);
            return;
        };
        let _ = jobs::start(&db, &job.id).await;
        emit_stage(
            &app,
            &video_id,
            &job.id,
            "crop",
            "running",
            0.1,
            Some("探测黑边"),
        );
        let _ = crate::pipeline::crop_detect::ensure_crop(
            &db,
            &video_id,
            PathBuf::from(&video.file_path),
            &cancel,
        )
        .await;
        let _ = jobs::finish(&db, &job.id).await;
        emit_stage(&app, &video_id, &job.id, "crop", "done", 1.0, None);
        state.unregister_cancel(&key, &cancel);
    });
}

/// 后台抓取 B 站视频的弹幕与评论区并写库（导入后 / 重连时触发）。
///
/// 尽力而为：网络失败只记日志，不影响视频可用。同一个视频重复触发时，
/// `ensure_*` 内部按「库里已有数据就返回」去重，不会重复请求。
pub fn spawn_bilibili_extras(app: AppHandle, video_id: String) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let db = state.db.clone();
        let Some(video) =
            sqlx::query_as::<_, Video>("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
                .bind(&video_id)
                .fetch_optional(&db.pool)
                .await
                .ok()
                .flatten()
        else {
            return;
        };
        if video.source_type != "bilibili" {
            return;
        }
        let cookies = crate::commands::settings::get_setting(&db, "bilibili_cookies")
            .await
            .ok()
            .flatten()
            .and_then(|raw| {
                crate::pipeline::bilibili_extra::cookie_header_from_setting(Some(&raw))
            });
        let (source_type, source_uri, cid) = (
            video.source_type.clone(),
            video.source_uri.clone(),
            video.bilibili_cid.clone(),
        );
        let _ = crate::pipeline::bilibili_extra::ensure_danmaku(
            &db,
            &video.id,
            &source_type,
            source_uri.as_deref(),
            cid.as_deref(),
            cookies.as_deref(),
        )
        .await;
        let _ = crate::pipeline::bilibili_extra::ensure_comments(
            &db,
            &video.id,
            &source_type,
            video.source_uri.as_deref(),
            video.bilibili_cid.as_deref(),
            cookies.as_deref(),
        )
        .await;
    });
}

/// 账号级问题（余额、密钥、权限）把后面几步一并跳过时给出的说明。
const AI_HALTED_MESSAGE: &str = jobs::SKIP_ACCOUNT_HALTED;
const AI_DEPENDENCY_HALTED_MESSAGE: &str = jobs::SKIP_DEPENDENCY_HALTED;

fn remember_failed_profile(
    halted_profiles: &mut HashSet<String>,
    halted_dependency_profile: &mut Option<String>,
    profile_id: &str,
    error: &AppError,
) {
    if error.is_account_failure() {
        let failed_profile = error.account_profile_id().unwrap_or(profile_id);
        halted_profiles.insert(failed_profile.to_string());
        // 只有嵌套路由会给错误附 profile_id；当前唯一的嵌套 LLM 任务是所有产物
        // 共用的讲稿 Digest。它失败后没有缓存，后续任务继续跑只会再次撞同一账号。
        if error.account_profile_id().is_some() {
            *halted_dependency_profile = Some(failed_profile.to_string());
        }
    }
}

/// ASR 之后自动生成章节、笔记。尽力而为：未配置大模型或单步失败都只标记该 job，
/// 不回滚视频状态、不中断其余步骤。
///
/// 唯一的例外是账号级的错误。余额耗尽时，剩下四个任务会各自把讲稿重新分块压缩一遍，
/// 再撞上同一个 402——用户等来的是五条一模一样的报错，和五轮白花的时间。
async fn run_ai_followups(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
    jobs_list: &[jobs::Job],
) {
    use crate::llm::profiles::AiTask;
    use futures_util::stream::StreamExt;

    // 讲稿与课件均已落库，增量同步一次该视频的 FTS5 稀疏检索索引（P09）。
    let _ = rag::ensure_video_search_index(db, video_id).await;

    // 共享只读上下文（P03）：在启动五个产物分支前一次性读取讲稿与板书并算好指纹，
    // 避免五个分支各自查询数据库、合并文本与计算指纹。
    let prepared = ai::prepare_lecture(db, video_id).await.ok();
    let halt_state =
        std::sync::Arc::new(std::sync::Mutex::new((HashSet::<String>::new(), None::<String>)));

    let stages = [
        ("chapters", AiTask::Chapters),
        ("summary", AiTask::Summary),
        ("notes", AiTask::Notes),
        ("quiz", AiTask::Quiz),
        ("mindmap", AiTask::Mindmap),
    ];

    futures_util::stream::iter(stages)
        .for_each_concurrent(crate::scheduler::AI_ARTIFACT_CONCURRENCY, |(stage, task)| {
            let prepared = prepared.clone();
            let halt_state = std::sync::Arc::clone(&halt_state);
            async move {
                let Some(job) = jobs_list.iter().find(|j| j.stage == stage) else {
                    return;
                };
                // 断点续跑：该步骤已完成，或版本化产物清单显示当前讲稿指纹下已有就绪结果，
                // 直接复用已有结果而不重复发起付费模型调用（§4.1, §9.2）。
                if job.status == "done" {
                    emit_stage(app, video_id, &job.id, stage, "done", 1.0, None);
                    return;
                }
                if let Some(prep) = prepared.as_deref() {
                    if ai::is_artifact_manifest_ready(db, video_id, stage, &prep.fingerprint).await {
                        let _ = jobs::finish(db, &job.id).await;
                        emit_stage(app, video_id, &job.id, stage, "done", 1.0, None);
                        return;
                    }
                }
                let dep_halted = halt_state.lock().unwrap().1.is_some();
                if dep_halted {
                    let _ = jobs::cancel(db, &job.id, AI_DEPENDENCY_HALTED_MESSAGE).await;
                    emit_stage(
                        app,
                        video_id,
                        &job.id,
                        stage,
                        "canceled",
                        0.0,
                        Some(AI_DEPENDENCY_HALTED_MESSAGE),
                    );
                    return;
                }
                let resolved = match crate::commands::ai::resolved_provider_for_db(db, task).await {
                    Ok(Some(resolved)) => resolved,
                    Ok(None) => {
                        let msg = jobs::SKIP_NO_LLM;
                        let _ = jobs::cancel(db, &job.id, msg).await;
                        emit_stage(app, video_id, &job.id, stage, "canceled", 0.0, Some(msg));
                        return;
                    }
                    Err(error) => {
                        let msg = error.to_string();
                        let _ = jobs::fail(db, &job.id, &msg).await;
                        emit_stage(app, video_id, &job.id, stage, "failed", 0.0, Some(&msg));
                        return;
                    }
                };
                let profile_halted = {
                    let guard = halt_state.lock().unwrap();
                    guard.1.is_some() || guard.0.contains(&resolved.profile_id)
                };
                if profile_halted {
                    let msg = if halt_state.lock().unwrap().1.is_some() {
                        AI_DEPENDENCY_HALTED_MESSAGE
                    } else {
                        AI_HALTED_MESSAGE
                    };
                    let _ = jobs::cancel(db, &job.id, msg).await;
                    emit_stage(app, video_id, &job.id, stage, "canceled", 0.0, Some(msg));
                    return;
                }
                let _ = jobs::start(db, &job.id).await;
                emit_stage(
                    app,
                    video_id,
                    &job.id,
                    stage,
                    "running",
                    0.02,
                    Some("准备讲稿"),
                );

                let profile_id = resolved.profile_id;
                let provider = resolved.provider;
                let model = resolved.model;

                // 步骤内进度直接转成事件。这里只发事件不落库（与课件提取那条支线一致）：
                // 一次生成会报十几次，每次都写库既无必要又会和 finish 抢同一行。
                let sink = {
                    let app = app.clone();
                    let video_id = video_id.to_string();
                    let job_id = job.id.clone();
                    let stage = stage.to_string();
                    move |at: f64, message: &str| {
                        emit_stage(
                            &app,
                            &video_id,
                            &job_id,
                            &stage,
                            "running",
                            at,
                            Some(message),
                        );
                    }
                };
                let progress: ai::Progress<'_> = Some(&sink);
                let prep_ref = prepared.as_deref();

                let result = match task {
                    AiTask::Chapters => ai::generate_chapters_with_prepared(
                        db, &provider, &model, video_id, prep_ref, progress,
                    )
                    .await
                    .map(|_| ()),
                    AiTask::Summary => {
                        ai::generate_summary_with_prepared(
                            db, &provider, &model, video_id, prep_ref, progress,
                        )
                        .await
                    }
                    AiTask::Notes => {
                        ai::generate_notes_with_prepared(
                            db, &provider, &model, video_id, prep_ref, progress,
                        )
                        .await
                    }
                    AiTask::Quiz => {
                        ai::generate_quiz_with_prepared(
                            db, &provider, &model, video_id, prep_ref, progress,
                        )
                        .await
                    }
                    AiTask::Mindmap => {
                        ai::generate_mindmap_with_prepared(
                            db, &provider, &model, video_id, prep_ref, progress,
                        )
                        .await
                    }
                    _ => Ok(()),
                };
                match result {
                    Ok(()) => {
                        if matches!(task, AiTask::Chapters | AiTask::Summary) {
                            let _ = crate::commands::playback_marks::generate_playback_marks_fast(
                                db, video_id,
                            )
                            .await;
                            let _ = app.emit("playback-marks:updated", video_id);
                        }
                        let _ = jobs::finish(db, &job.id).await;
                        emit_stage(app, video_id, &job.id, stage, "done", 1.0, None);
                    }
                    Err(error) => {
                        let msg = error.to_string();
                        let _ = jobs::fail(db, &job.id, &msg).await;
                        emit_stage(app, video_id, &job.id, stage, "failed", 0.0, Some(&msg));
                        let mut guard = halt_state.lock().unwrap();
                        let (ref mut halted_profiles, ref mut halted_dependency_profile) = *guard;
                        remember_failed_profile(
                            halted_profiles,
                            halted_dependency_profile,
                            &profile_id,
                            &error,
                        );
                    }
                }
            }
        })
        .await;

    // 章节与摘要均已收口后，完整生成并持久化一次无用内容与重点标记（结合结构化启发式、JEV/LLM 与概览要点对齐）。
    if let Err(error) =
        crate::commands::playback_marks::generate_playback_marks(db, video_id, true).await
    {
        tracing::warn!(%error, video_id, "预处理自动生成播放标记失败，回退本地快速标记");
        let _ = crate::commands::playback_marks::generate_playback_marks_fast(db, video_id).await;
    }
    let _ = app.emit("playback-marks:updated", video_id);
}

fn emit_stage(
    app: &AppHandle,
    video_id: &str,
    job_id: &str,
    stage: &str,
    status: &str,
    progress: f64,
    message: Option<&str>,
) {
    emit_update(
        app,
        JobEvent {
            video_id: video_id.to_string(),
            job_id: job_id.to_string(),
            stage: stage.to_string(),
            status: status.to_string(),
            progress,
            message: message.map(str::to_string),
        },
    );
}

async fn fail_asr<T>(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
    job_id: &str,
    message: String,
) -> AppResult<T> {
    mark_failed(db, video_id).await?;
    jobs::fail(db, job_id, &message).await?;
    emit_update(
        app,
        JobEvent {
            video_id: video_id.to_string(),
            job_id: job_id.to_string(),
            stage: "asr".into(),
            status: "failed".into(),
            progress: 0.0,
            message: Some(message.clone()),
        },
    );
    Err(AppError::Pipeline(message))
}

async fn emit_running_progress(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
    job_id: &str,
    progress: f64,
    message: &str,
) -> AppResult<()> {
    jobs::update_progress(db, job_id, progress, Some(message)).await?;
    emit_update(
        app,
        JobEvent {
            video_id: video_id.to_string(),
            job_id: job_id.to_string(),
            stage: "asr".into(),
            status: "running".into(),
            progress,
            message: Some(message.to_string()),
        },
    );
    Ok(())
}

async fn mark_failed(db: &crate::db::Db, video_id: &str) -> AppResult<()> {
    sqlx::query("UPDATE videos SET processed_status='failed' WHERE id=?")
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn recover_interrupted_processing(db: &crate::db::Db) -> AppResult<()> {
    // 先清掉一处历史遗留的脏记录：断点续跑那条捷径曾把「抽音轨」的 done 只发给界面、
    // 不落库，于是早就处理完的视频上，这一行会永远停在 running 1%「正在准备处理」，
    // 详情里一直显示「处理中」。只认这个精确签名（1% + 该文案 + 文稿已在库 + 视频已处理完），
    // 不动其它任何 running/pending 行。
    sqlx::query(
        "UPDATE processing_jobs
         SET status='canceled', message=?, progress=0, finished_at=COALESCE(finished_at, ?)
         WHERE stage='audio' AND status IN ('running','pending')
           AND progress <= 0.02
           AND message='正在准备处理'
           AND EXISTS (
             SELECT 1 FROM transcripts t WHERE t.video_id = processing_jobs.video_id
           )
           AND video_id IN (
             SELECT id FROM videos WHERE processed_status='done' AND deleted_at IS NULL
           )",
    )
    .bind(TRANSCRIPT_RESUME_SKIP_AUDIO)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;

    let mut tx = db.pool.begin().await?;
    // 正在跑的那一步改回待处理。已经完成的阶段保持 done，下次从断点接着做。
    sqlx::query(
        "UPDATE processing_jobs
         SET status='pending', message=NULL, progress=0, finished_at=NULL
         WHERE status='running'",
    )
    .execute(&mut *tx)
    .await?;
    let interrupted: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM videos
         WHERE deleted_at IS NULL AND processed_status='processing'
           AND NOT EXISTS (SELECT 1 FROM processing_queue q WHERE q.video_id=videos.id)
         ORDER BY order_index ASC, created_at ASC, id ASC",
    )
    .fetch_all(&mut *tx)
    .await?;
    let base: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(position), 0) FROM processing_queue")
            .fetch_one(&mut *tx)
            .await?;
    let now = chrono::Utc::now().timestamp_millis();
    for (index, video_id) in interrupted.iter().enumerate() {
        sqlx::query(
            "INSERT INTO processing_queue(video_id, position, enqueued_at) VALUES (?,?,?)
             ON CONFLICT(video_id) DO NOTHING",
        )
        .bind(video_id)
        .bind(base + index as i64 + 1)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 启动后把上次没跑完的队列接着跑。完成的阶段不会重做。
pub async fn resume_persisted_queue(app: &AppHandle) -> AppResult<()> {
    let db = app.state::<AppState>().db.clone();
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT video_id FROM processing_queue ORDER BY position ASC, enqueued_at ASC")
            .fetch_all(&db.pool)
            .await?;
    enqueue_and_pump(app, ids).await
}

/// 同时真正跑流水线的视频上限。多出来的停在排队，等有空位再开始。
const MAX_CONCURRENT_PIPELINES: usize = 2;
const PIPELINE_QUEUE_MESSAGE: &str = "排队中，同时最多处理 2 个";

/// 正在运行的流水线任务句柄，按 video_id 索引，用于取消。
pub struct ProcessingTasks {
    tasks: std::sync::Mutex<std::collections::HashMap<String, ProcessingTask>>,
    transition: tokio::sync::Mutex<()>,
}

impl Default for ProcessingTasks {
    fn default() -> Self {
        Self {
            tasks: std::sync::Mutex::new(std::collections::HashMap::new()),
            transition: tokio::sync::Mutex::new(()),
        }
    }
}

struct ProcessingTask {
    run_id: String,
    handle: tauri::async_runtime::JoinHandle<()>,
    slides_cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    slides_done: tokio::sync::oneshot::Receiver<()>,
    /// 用户点了取消。收尾时不要再把这条标成失败，也不要立刻拉起下一条。
    user_cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl ProcessingTasks {
    fn video_ids(&self) -> Vec<String> {
        let mut tasks = self.tasks.lock().unwrap();
        tasks.retain(|_, task| !task.handle.inner().is_finished());
        tasks.keys().cloned().collect()
    }

    fn take(&self, video_id: &str) -> Option<ProcessingTask> {
        self.tasks.lock().unwrap().remove(video_id)
    }

    fn insert(&self, video_id: String, task: ProcessingTask) {
        self.tasks.lock().unwrap().insert(video_id, task);
    }

    fn remove_if_current(&self, video_id: &str, run_id: &str) {
        let mut tasks = self.tasks.lock().unwrap();
        let is_current = tasks
            .get(video_id)
            .map(|task| task.run_id == run_id)
            .unwrap_or(false);
        if is_current {
            tasks.remove(video_id);
        }
    }
}

async fn stop_processing_task(task: ProcessingTask) {
    let ProcessingTask {
        handle,
        slides_cancel,
        slides_done,
        ..
    } = task;
    slides_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    handle.abort();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), handle).await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), slides_done).await;
}

#[tauri::command]
pub async fn cmd_list_processing_videos(app: AppHandle) -> AppResult<Vec<Video>> {
    let active_ids: HashSet<String> = app
        .state::<ProcessingTasks>()
        .video_ids()
        .into_iter()
        .collect();
    let db = app.state::<AppState>().db.clone();
    list_processing_videos_for_queue(&db, &active_ids).await
}

async fn list_processing_videos_for_queue(
    db: &crate::db::Db,
    active_ids: &HashSet<String>,
) -> AppResult<Vec<Video>> {
    let failed_ai_ids: HashSet<String> = sqlx::query_scalar(
        "SELECT DISTINCT video_id FROM processing_jobs
         WHERE status='failed' AND stage IN ('chapters','summary','notes','quiz','mindmap')",
    )
    .fetch_all(&db.pool)
    .await?
    .into_iter()
    .collect();
    let paused_ids: HashSet<String> = sqlx::query_scalar(
        "SELECT DISTINCT video_id FROM processing_jobs
         WHERE status='canceled' AND message='已暂停'",
    )
    .fetch_all(&db.pool)
    .await?
    .into_iter()
    .collect();
    let mut videos: Vec<Video> =
        sqlx::query_as("SELECT * FROM videos WHERE deleted_at IS NULL ORDER BY created_at DESC")
            .fetch_all(&db.pool)
            .await?;
    videos.retain(|video| {
        active_ids.contains(&video.id)
            || video.processed_status == "processing"
            || video.processed_status == "failed"
            || failed_ai_ids.contains(&video.id)
            || paused_ids.contains(&video.id)
    });
    Ok(videos)
}

/// Hide a failed queue item persistently without deleting the video or its diagnostic jobs.
#[tauri::command]
pub async fn cmd_dismiss_processing_video(app: AppHandle, video_id: String) -> AppResult<()> {
    let db = app.state::<AppState>().db.clone();
    dismiss_processing_video(&db, &video_id).await
}

async fn dismiss_processing_video(db: &crate::db::Db, video_id: &str) -> AppResult<()> {
    forget_queued_video(db, video_id).await?;
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "UPDATE processing_jobs
         SET status='canceled', message=COALESCE(message, '已移出处理列表'),
             finished_at=COALESCE(finished_at, ?)
         WHERE video_id=? AND status='failed'
           AND stage IN ('chapters','summary','notes','quiz','mindmap')",
    )
    .bind(now)
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    sqlx::query(
        "UPDATE processing_jobs
         SET status='canceled', message='已移出处理列表',
             finished_at=COALESCE(finished_at, ?)
         WHERE video_id=? AND status='canceled' AND message='已暂停'",
    )
    .bind(now)
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    let result = sqlx::query(
        "UPDATE videos SET processed_status='pending'
         WHERE id=? AND deleted_at IS NULL AND processed_status IN ('failed','processing')",
    )
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    if result.rows_affected() == 0 {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM videos WHERE id=? AND deleted_at IS NULL)",
        )
        .bind(video_id)
        .fetch_one(&db.pool)
        .await?;
        if !exists {
            return Err(AppError::NotFound(format!("video {video_id}")));
        }
    }
    Ok(())
}

/// 排队标记写在第一个还没做完、而且不会被后台黑边检测提前收掉的步骤上。
fn queue_label_job(jobs_list: &[jobs::Job]) -> Option<&jobs::Job> {
    jobs_list.iter().find(|job| {
        job.stage != "crop" && job.status != "done" && job.status != "canceled"
    })
}

async fn prepare_pipeline_admission(db: &crate::db::Db, video_id: &str) -> AppResult<Vec<jobs::Job>> {
    sqlx::query(
        "UPDATE videos SET processed_status='processing' WHERE id=? AND deleted_at IS NULL",
    )
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    jobs::prepare_retry(db, video_id).await
}

/// 拿到处理空位、即将拉起流水线时，立即把首个待处理阶段标为 running，避免前端短暂或持久看到旧的「排队中」。
async fn mark_pipeline_starting(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
) -> AppResult<()> {
    let jobs_list = jobs::ensure_jobs(db, video_id).await?;
    let Some(job) = queue_label_job(&jobs_list) else {
        return Ok(());
    };
    if job.status != "running" {
        jobs::start(db, &job.id).await?;
        jobs::update_progress(db, &job.id, 0.01, Some("正在准备处理")).await?;
    }
    emit_update(
        app,
        JobEvent {
            video_id: video_id.to_string(),
            job_id: job.id.clone(),
            stage: job.stage.clone(),
            status: "running".into(),
            progress: job.progress.max(0.01),
            message: Some("正在准备处理".into()),
        },
    );
    Ok(())
}

/// 还没拿到处理空位（当前并发已满）时，把等待中的视频标成排队。
async fn mark_pipeline_waiting(
    app: &AppHandle,
    db: &crate::db::Db,
    video_id: &str,
) -> AppResult<()> {
    let jobs_list = jobs::ensure_jobs(db, video_id).await?;
    let Some(job) = queue_label_job(&jobs_list) else {
        return Ok(());
    };
    if job.status == "running" {
        return Ok(());
    }
    sqlx::query(
        "UPDATE processing_jobs SET status='pending', message=?, finished_at=NULL WHERE id=?",
    )
    .bind(PIPELINE_QUEUE_MESSAGE)
    .bind(&job.id)
    .execute(&db.pool)
    .await?;
    emit_update(
        app,
        JobEvent {
            video_id: video_id.to_string(),
            job_id: job.id.clone(),
            stage: job.stage.clone(),
            status: "pending".into(),
            progress: 0.0,
            message: Some(PIPELINE_QUEUE_MESSAGE.into()),
        },
    );
    Ok(())
}

async fn enqueue_pipeline_ids(db: &crate::db::Db, video_ids: &[String]) -> AppResult<()> {
    if video_ids.is_empty() {
        return Ok(());
    }
    let mut tx = db.pool.begin().await?;
    let mut next: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(position), 0) FROM processing_queue")
            .fetch_one(&mut *tx)
            .await?;
    let now = chrono::Utc::now().timestamp_millis();
    for video_id in video_ids {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM videos WHERE id=? AND deleted_at IS NULL)",
        )
        .bind(video_id)
        .fetch_one(&mut *tx)
        .await?;
        if !exists {
            continue;
        }
        let inserted = sqlx::query(
            "INSERT INTO processing_queue(video_id, position, enqueued_at) VALUES (?,?,?)
             ON CONFLICT(video_id) DO NOTHING",
        )
        .bind(video_id)
        .bind(next + 1)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() == 1 {
            next += 1;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn forget_queued_video(db: &crate::db::Db, video_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM processing_queue WHERE video_id=?")
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

async fn enqueue_and_pump(app: &AppHandle, video_ids: Vec<String>) -> AppResult<()> {
    let db = app.state::<AppState>().db.clone();
    if video_ids.len() == 1 {
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM videos WHERE id=? AND deleted_at IS NULL)",
        )
        .bind(&video_ids[0])
        .fetch_one(&db.pool)
        .await?;
        if !active {
            return Err(AppError::NotFound(format!("video {}", video_ids[0])));
        }
    }
    let tasks = app.state::<ProcessingTasks>();
    let _transition = tasks.transition.lock().await;
    enqueue_pipeline_ids(&db, &video_ids).await?;
    let running = tasks.video_ids();
    for video_id in &video_ids {
        if running.iter().any(|id| id == video_id) {
            continue;
        }
        prepare_pipeline_admission(&db, video_id).await?;
    }
    pump_processing_queue_locked(app, &tasks).await
}

async fn pump_processing_queue_locked(app: &AppHandle, tasks: &ProcessingTasks) -> AppResult<()> {
    let db = app.state::<AppState>().db.clone();
    loop {
        if tasks.video_ids().len() >= MAX_CONCURRENT_PIPELINES {
            break;
        }
        let running = tasks.video_ids();
        let queued: Vec<String> = sqlx::query_scalar(
            "SELECT video_id FROM processing_queue ORDER BY position ASC, enqueued_at ASC",
        )
        .fetch_all(&db.pool)
        .await?;
        let Some(video_id) = queued.into_iter().find(|id| !running.contains(id)) else {
            break;
        };
        let _ = mark_pipeline_starting(app, &db, &video_id).await;
        start_pipeline_task(app, tasks, video_id)?;
    }
    // 只有真正因并发上限而留在队列里等待的视频才写入「排队中，同时最多处理 2 个」。
    let active_now = tasks.video_ids();
    if active_now.len() >= MAX_CONCURRENT_PIPELINES {
        let queued: Vec<String> = sqlx::query_scalar(
            "SELECT video_id FROM processing_queue ORDER BY position ASC, enqueued_at ASC",
        )
        .fetch_all(&db.pool)
        .await?;
        for waiting_id in queued.into_iter().filter(|id| !active_now.contains(id)) {
            let _ = mark_pipeline_waiting(app, &db, &waiting_id).await;
        }
    }
    Ok(())
}

fn start_pipeline_task(
    app: &AppHandle,
    tasks: &ProcessingTasks,
    video_id: String,
) -> AppResult<()> {
    let task_app = app.clone();
    let task_video = video_id.clone();
    let run_id = Uuid::new_v4().to_string();
    let task_run_id = run_id.clone();
    let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();
    let slides_cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let task_slides_cancel = slides_cancel.clone();
    let user_cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let task_user_cancelled = user_cancelled.clone();
    let (slides_done_tx, slides_done_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tauri::async_runtime::spawn(async move {
        let _ = start_rx.await;
        let result = run_all(
            task_app.clone(),
            task_video.clone(),
            task_slides_cancel,
            slides_done_tx,
        )
        .await;
        if task_user_cancelled.load(std::sync::atomic::Ordering::SeqCst) {
            task_app
                .state::<ProcessingTasks>()
                .remove_if_current(&task_video, &task_run_id);
            return;
        }
        if let Err(error) = result {
            tracing::error!("pipeline failed: {error:?}");
            let db = task_app.state::<AppState>().db.clone();
            let _ = sqlx::query(
                "UPDATE videos SET processed_status='failed'
                 WHERE id=? AND processed_status='processing'",
            )
            .bind(&task_video)
            .execute(&db.pool)
            .await;
        }
        let db = task_app.state::<AppState>().db.clone();
        let _ = forget_queued_video(&db, &task_video).await;
        task_app
            .state::<ProcessingTasks>()
            .remove_if_current(&task_video, &task_run_id);
        let _ = task_app.emit("pipeline:finished", &task_video);
        // 另开任务去拉下一个，避免「取消方拿着锁等这个任务，这个任务又在等锁」。
        tauri::async_runtime::spawn(async move {
            if let Err(error) = pump_processing_queue(&task_app).await {
                tracing::warn!("继续处理队列失败: {error}");
            }
        });
    });
    tasks.insert(
        video_id,
        ProcessingTask {
            run_id,
            handle,
            slides_cancel,
            slides_done: slides_done_rx,
            user_cancelled,
        },
    );
    let _ = start_tx.send(());
    Ok(())
}

async fn pump_processing_queue(app: &AppHandle) -> AppResult<()> {
    let tasks = app.state::<ProcessingTasks>();
    let _transition = tasks.transition.lock().await;
    pump_processing_queue_locked(app, &tasks).await
}

#[tauri::command]
pub async fn cmd_process_video(app: AppHandle, video_id: String) -> AppResult<()> {
    enqueue_and_pump(&app, vec![video_id]).await
}

#[tauri::command]
pub async fn cmd_process_videos(app: AppHandle, video_ids: Vec<String>) -> AppResult<()> {
    enqueue_and_pump(&app, video_ids).await
}

/// 仅重新 AI 纠错：视频已有字幕时用。以原始字幕快照生成候选结果，模型成功且
/// 当前文稿仍与请求开始时一致时才原子替换；不重新抽音频、不重新识别。
#[tauri::command]
pub async fn cmd_recorrect_transcript(
    state: tauri::State<'_, AppState>,
    video_id: String,
) -> AppResult<()> {
    let db = state.db.clone();
    let (provider, model) =
        crate::commands::ai::provider_for_db(&db, crate::llm::profiles::AiTask::Correction)
            .await?
            .ok_or_else(|| {
                AppError::Config("未配置大模型，无法纠错（请到设置 → 大模型 配置）".into())
            })?;
    transcript_correction::recorrect_transcript(&db, &provider, &model, &video_id, None).await
}

/// 取消某视频正在进行的处理：先中止并等待任务退出，再把 running/pending 步骤标为「已取消」
/// （ffmpeg/whisper 子进程因 kill_on_drop 会被杀掉）。
pub async fn cancel_processing(app: &AppHandle, video_id: &str) -> AppResult<()> {
    stop_and_mark_processing_inner(app, video_id, "已取消", true).await
}

/// 暂停某视频的处理：中止当前运行并移出执行槽位（拉起后续等待项），但将未完成阶段标为「已暂停」以便保留在任务列表中随时续跑。
pub async fn pause_processing(app: &AppHandle, video_id: &str) -> AppResult<()> {
    stop_and_mark_processing_inner(app, video_id, "已暂停", true).await
}

/// 停掉整个预处理队列，并且不要马上再拉起下一条。
pub async fn cancel_all_processing(app: &AppHandle) -> AppResult<()> {
    stop_and_mark_all_processing_inner(app, "已取消").await
}

/// 暂停整个预处理队列，保留在任务列表中等待继续。
pub async fn pause_all_processing(app: &AppHandle) -> AppResult<()> {
    stop_and_mark_all_processing_inner(app, "已暂停").await
}

async fn stop_and_mark_all_processing_inner(app: &AppHandle, reason_msg: &str) -> AppResult<()> {
    let tasks = app.state::<ProcessingTasks>();
    let _transition = tasks.transition.lock().await;
    let db = app.state::<AppState>().db.clone();
    let mut video_ids = tasks.video_ids();
    let queued: Vec<String> =
        sqlx::query_scalar("SELECT video_id FROM processing_queue")
            .fetch_all(&db.pool)
            .await?;
    video_ids.extend(queued);
    video_ids.sort();
    video_ids.dedup();
    for video_id in &video_ids {
        if let Some(task) = tasks.take(video_id) {
            task.user_cancelled
                .store(true, std::sync::atomic::Ordering::SeqCst);
            task.slides_cancel
                .store(true, std::sync::atomic::Ordering::SeqCst);
            stop_processing_task(task).await;
        }
    }
    sqlx::query("DELETE FROM processing_queue")
        .execute(&db.pool)
        .await?;
    let now = chrono::Utc::now().timestamp_millis();
    for video_id in &video_ids {
        sqlx::query(
            "UPDATE processing_jobs
             SET status='canceled', message=?, finished_at=?
             WHERE video_id=? AND status IN ('running','pending')",
        )
        .bind(reason_msg)
        .bind(now)
        .bind(video_id)
        .execute(&db.pool)
        .await?;
        sqlx::query(
            "UPDATE videos SET processed_status='pending'
             WHERE id=? AND processed_status='processing'",
        )
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    }
    Ok(())
}

async fn stop_and_mark_processing_inner(
    app: &AppHandle,
    video_id: &str,
    reason_msg: &str,
    pump_after: bool,
) -> AppResult<()> {
    let tasks = app.state::<ProcessingTasks>();
    let _transition = tasks.transition.lock().await;
    if let Some(task) = tasks.take(video_id) {
        task.user_cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        task.slides_cancel
            .store(true, std::sync::atomic::Ordering::SeqCst);
        stop_processing_task(task).await;
    }
    let db = app.state::<AppState>().db.clone();
    forget_queued_video(&db, video_id).await?;
    let now = chrono::Utc::now().timestamp_millis();
    // 一次写成已取消/已暂停，不再逐条推事件。逐条推会让卡片上的阶段名连着跳。
    sqlx::query(
        "UPDATE processing_jobs
         SET status='canceled', message=?, finished_at=?
         WHERE video_id=? AND status IN ('running','pending')",
    )
    .bind(reason_msg)
    .bind(now)
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    sqlx::query(
        "UPDATE videos SET processed_status='pending' WHERE id=? AND processed_status='processing'",
    )
    .bind(video_id)
    .execute(&db.pool)
    .await?;
    if pump_after {
        pump_processing_queue_locked(app, &tasks).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_cancel_processing(app: AppHandle, video_id: String) -> AppResult<()> {
    cancel_processing(&app, &video_id).await
}

#[tauri::command]
pub async fn cmd_cancel_all_processing(app: AppHandle) -> AppResult<()> {
    cancel_all_processing(&app).await
}

#[tauri::command]
pub async fn cmd_pause_processing(app: AppHandle, video_id: String) -> AppResult<()> {
    pause_processing(&app, &video_id).await
}

#[tauri::command]
pub async fn cmd_pause_all_processing(app: AppHandle) -> AppResult<()> {
    pause_all_processing(&app).await
}

struct StageRerunRegistration {
    state: AppState,
    key: String,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for StageRerunRegistration {
    fn drop(&mut self) {
        self.state.unregister_cancel(&self.key, &self.cancel);
    }
}

/// 清理指定单环节的缓存并将该环节任务置为 running，不影响其他环节状态。
pub async fn reset_stage_for_rerun(
    db: &crate::db::Db,
    video_id: &str,
    stage: &str,
) -> AppResult<jobs::Job> {
    if !jobs::STAGES.contains(&stage) {
        return Err(AppError::Other(format!("未知处理环节: {stage}")));
    }
    let jobs_list = jobs::ensure_jobs(db, video_id).await?;
    let job = jobs_list
        .into_iter()
        .find(|j| j.stage == stage)
        .ok_or_else(|| AppError::Pipeline(format!("missing job for stage {stage}")))?;

    match stage {
        "crop" => {
            sqlx::query(
                "UPDATE videos SET crop_top=NULL, crop_right=NULL, crop_bottom=NULL, crop_left=NULL WHERE id=?",
            )
            .bind(video_id)
            .execute(&db.pool)
            .await?;
        }
        "asr" => {
            let _ = asr_cache::clear(db, video_id).await;
            let _ = sqlx::query(
                "DELETE FROM chunk_results WHERE video_id=? AND node_key='transcript_correction_batch'",
            )
            .bind(video_id)
            .execute(&db.pool)
            .await;
        }
        _ => {}
    }

    jobs::start(db, &job.id).await?;
    Ok(job)
}

async fn rerun_asr_stage(
    app: &AppHandle,
    db: &crate::db::Db,
    video: &Video,
    asr_job: &jobs::Job,
) -> AppResult<()> {
    let video_id = video.id.clone();
    if let Some(sub_path) = subtitle_shortcut(video.subtitle_path.as_deref()) {
        emit_running_progress(app, db, &video_id, &asr_job.id, 0.3, "导入 B站自带字幕").await?;
        let srt_text = tokio::fs::read_to_string(&sub_path).await?;
        let autocorrect = subtitle::autocorrect_enabled(db, &video_id).await?;
        let correct = if autocorrect {
            crate::commands::ai::provider_for_db(db, crate::llm::profiles::AiTask::Correction)
                .await?
        } else {
            None
        };
        if correct.is_some() {
            emit_running_progress(app, db, &video_id, &asr_job.id, 0.6, "正在 AI 纠正字幕")
                .await?;
        }
        let count = subtitle::ingest_subtitle(db, &video_id, &srt_text, correct).await?;
        let _ = crate::commands::playback_marks::generate_playback_marks_fast(db, &video_id).await;
        let _ = app.emit("playback-marks:updated", &video_id);
        let msg = format!("{count} segments（来源：B站字幕）");
        jobs::update_progress(db, &asr_job.id, 1.0, Some(&msg)).await?;
        jobs::finish(db, &asr_job.id).await?;
        emit_stage(app, &video_id, &asr_job.id, "asr", "done", 1.0, Some(&msg));
        let _ = app.emit("pipeline:finished", &video_id);
        return Ok(());
    }

    let backend = asr_backend_or_default(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='asr_backend'")
            .fetch_optional(&db.pool)
            .await?,
    );
    let audio_purpose = match backend {
        AsrBackend::Whisper => audio::AudioPurpose::Whisper,
        AsrBackend::Volcengine => {
            audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Volcengine)
        }
        AsrBackend::Aliyun => audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Aliyun),
    };

    let data_dir = PathBuf::from(&video.data_dir);
    let existing_wav = data_dir.join("audio.wav");
    let prepared_audio = if matches!(backend, AsrBackend::Whisper | AsrBackend::Volcengine)
        && existing_wav.is_file()
        && existing_wav
            .metadata()
            .map(|meta| meta.len() > 44)
            .unwrap_or(false)
    {
        audio::PreparedAudio::new(existing_wav, "audio/wav", "wav")
    } else {
        emit_running_progress(app, db, &video_id, &asr_job.id, 0.02, "准备识别引擎").await?;
        audio::prepare_for_asr(
            app,
            std::path::Path::new(&video.file_path),
            &data_dir,
            audio_purpose,
        )
        .await?
    };

    emit_running_progress(app, db, &video_id, &asr_job.id, 0.05, "准备识别引擎").await?;
    let audio_path = prepared_audio.path.clone();

    let asr_result = match backend {
        AsrBackend::Whisper => {
            let model_id: String =
                sqlx::query_scalar("SELECT value FROM settings WHERE key='whisper_model'")
                    .fetch_optional(&db.pool)
                    .await?
                    .unwrap_or_else(|| "large-v3-turbo".into());
            let app_data = app.path().app_data_dir().expect("app_data_dir");
            let Some((active_model_id, model_path)) = select_whisper_model(&app_data, &model_id)
            else {
                return fail_asr(
                    app,
                    db,
                    &video_id,
                    &asr_job.id,
                    "no valid whisper model installed. Open Settings -> Whisper to download one."
                        .to_string(),
                )
                .await;
            };
            if active_model_id != model_id {
                emit_running_progress(
                    app,
                    db,
                    &video_id,
                    &asr_job.id,
                    0.08,
                    &format!("使用可用模型：{active_model_id}"),
                )
                .await?;
            }
            let lang = whisper_language_or_default(
                sqlx::query_scalar::<_, String>(
                    "SELECT value FROM settings WHERE key='asr_language'",
                )
                .fetch_optional(&db.pool)
                .await?,
            );
            emit_running_progress(
                app,
                db,
                &video_id,
                &asr_job.id,
                0.18,
                &format!("Whisper 识别中（{lang}）"),
            )
            .await?;
            let progress_app = app.clone();
            let progress_db = db.clone();
            let progress_video = video_id.clone();
            let progress_job = asr_job.id.clone();
            asr::run_whisper_resumable(
                db,
                &video_id,
                &audio_path,
                &model_path,
                Some(&lang),
                move |done, total| {
                    let progress = 0.18 + 0.68 * (done as f64 / total.max(1) as f64);
                    let msg = format!("Whisper 识别 {done}/{total} 段");
                    let db_clone = progress_db.clone();
                    let job_clone = progress_job.clone();
                    let msg_clone = msg.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = jobs::update_progress(
                            &db_clone,
                            &job_clone,
                            progress,
                            Some(&msg_clone),
                        )
                        .await;
                    });
                    emit_stage(
                        &progress_app,
                        &progress_video,
                        &progress_job,
                        "asr",
                        "running",
                        progress,
                        Some(&msg),
                    );
                },
            )
            .await
        }
        AsrBackend::Volcengine => {
            let app_id = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_app_id'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_default();
            let access_token =
                crate::llm::keychain::get_secret_or_legacy(db, "volcengine_asr_access_token")
                    .await?
                    .unwrap_or_default();
            emit_running_progress(
                app,
                db,
                &video_id,
                &asr_job.id,
                0.16,
                "切分音频，准备分段上传",
            )
            .await?;
            let chunk_secs = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_chunk_secs'",
            )
            .fetch_optional(&db.pool)
            .await?
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(volcengine_auc::DEFAULT_CHUNK_SECS);
            let concurrency = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_concurrency'",
            )
            .fetch_optional(&db.pool)
            .await?
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(volcengine_auc::DEFAULT_CONCURRENCY);
            let hotwords: Vec<String> = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_hotwords'",
            )
            .fetch_optional(&db.pool)
            .await?
            .map(|raw| split_terms(&raw))
            .unwrap_or_default();
            let course_name =
                sqlx::query_scalar::<_, String>("SELECT name FROM courses WHERE id=?")
                    .bind(&video.course_id)
                    .fetch_optional(&db.pool)
                    .await?
                    .unwrap_or_default();
            let custom_context = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='volcengine_asr_context'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_default();
            let mut context_lines: Vec<String> = Vec::new();
            if !video.title.trim().is_empty() {
                context_lines.push(format!("标题：{}", video.title.trim()));
            }
            if !course_name.trim().is_empty() {
                context_lines.push(format!("课程：{}", course_name.trim()));
            }
            context_lines.extend(
                custom_context
                    .lines()
                    .map(|line| line.trim().to_string())
                    .filter(|line| !line.is_empty()),
            );
            let context = volcengine_auc::build_context_json(&hotwords, &context_lines);

            match volcengine_upload_mode_for_os(std::env::consts::OS) {
                VolcengineUploadMode::WholeFile => {
                    let _ = (chunk_secs, concurrency);
                    emit_running_progress(
                        app,
                        db,
                        &video_id,
                        &asr_job.id,
                        0.28,
                        "云端识别中（火山引擎）",
                    )
                    .await?;
                    volcengine_auc::run_volcengine_file(
                        &audio_path,
                        &app_id,
                        &access_token,
                        context.as_deref(),
                        &prepared_audio.format,
                    )
                    .await
                }
                VolcengineUploadMode::Chunked => {
                    emit_running_progress(
                        app,
                        db,
                        &video_id,
                        &asr_job.id,
                        0.28,
                        "云端分段识别中（火山引擎）",
                    )
                    .await?;
                    let cache = asr_cache::ChunkCache {
                        db,
                        video_id: &video_id,
                        params: format!(
                            "volcengine-auc|{}",
                            context.as_deref().unwrap_or_default()
                        ),
                    };
                    volcengine_auc::run_volcengine_file_chunked(
                        &audio_path,
                        &app_id,
                        &access_token,
                        chunk_secs,
                        concurrency,
                        context,
                        Some(&cache),
                    )
                    .await
                }
            }
        }
        AsrBackend::Aliyun => {
            let api_key = crate::llm::keychain::get_secret_or_legacy(db, "dashscope_api_key")
                .await?
                .unwrap_or_default();
            let model = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='aliyun_asr_model'",
            )
            .fetch_optional(&db.pool)
            .await?
            .unwrap_or_else(|| aliyun_asr::DEFAULT_MODEL.to_string());
            let language = sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='asr_language'",
            )
            .fetch_optional(&db.pool)
            .await?;
            let language = language
                .as_deref()
                .map(str::trim)
                .filter(|l| !l.is_empty() && *l != "auto");
            emit_running_progress(app, db, &video_id, &asr_job.id, 0.16, "准备上传音频").await?;
            emit_running_progress(
                app,
                db,
                &video_id,
                &asr_job.id,
                0.28,
                &format!("云端识别中（阿里云 {model}）"),
            )
            .await?;
            aliyun_asr::run_aliyun(
                &audio_path,
                &prepared_audio.mime,
                &api_key,
                &model,
                language,
            )
            .await
        }
    };

    match asr_result {
        Ok(json) => {
            emit_running_progress(app, db, &video_id, &asr_job.id, 0.88, "解析识别结果").await?;
            emit_running_progress(app, db, &video_id, &asr_job.id, 0.89, "写入原始文稿").await?;
            let count = asr::store_transcripts_with_raw_backup(db, &video_id, &json).await?;
            prepared_audio.cleanup();
            let _ = asr_cache::clear(db, &video_id).await;
            let final_message = match crate::commands::ai::provider_for_db(
                db,
                crate::llm::profiles::AiTask::Correction,
            )
            .await?
            {
                Some((provider, model)) => {
                    emit_running_progress(
                        app,
                        db,
                        &video_id,
                        &asr_job.id,
                        0.90,
                        "正在 AI 纠正文稿",
                    )
                    .await?;
                    let sink = {
                        let app = app.clone();
                        let db = db.clone();
                        let video_id = video_id.clone();
                        let job_id = asr_job.id.clone();
                        move |at: f64, message: &str| {
                            let progress = 0.90 + 0.09 * at;
                            let db_clone = db.clone();
                            let job_clone = job_id.clone();
                            let msg_owned = message.to_string();
                            tauri::async_runtime::spawn(async move {
                                let _ = jobs::update_progress(
                                    &db_clone,
                                    &job_clone,
                                    progress,
                                    Some(&msg_owned),
                                )
                                .await;
                            });
                            emit_stage(
                                &app,
                                &video_id,
                                &job_id,
                                "asr",
                                "running",
                                progress,
                                Some(message),
                            );
                        }
                    };
                    let correction_message = match transcript_correction::autocorrect_transcript(
                        db,
                        &provider,
                        &model,
                        &video_id,
                        Some(&sink),
                    )
                    .await
                    {
                        Ok(()) => asr_done_message(count, TranscriptCorrectionOutcome::Applied),
                        Err(error) => {
                            eprintln!("transcript correction skipped after failure: {error}");
                            asr_done_message(count, TranscriptCorrectionOutcome::Failed)
                        }
                    };
                    emit_running_progress(
                        app,
                        db,
                        &video_id,
                        &asr_job.id,
                        0.99,
                        "正在复查整篇字幕",
                    )
                    .await?;
                    let review_sink = {
                        let app = app.clone();
                        let db = db.clone();
                        let video_id = video_id.clone();
                        let job_id = asr_job.id.clone();
                        move |at: f64, message: &str| {
                            let progress = 0.99 + 0.009 * at;
                            let db_clone = db.clone();
                            let job_clone = job_id.clone();
                            let msg_owned = message.to_string();
                            tauri::async_runtime::spawn(async move {
                                let _ = jobs::update_progress(
                                    &db_clone,
                                    &job_clone,
                                    progress,
                                    Some(&msg_owned),
                                )
                                .await;
                            });
                            emit_stage(
                                &app,
                                &video_id,
                                &job_id,
                                "asr",
                                "running",
                                progress,
                                Some(message),
                            );
                        }
                    };
                    match transcript_review::review_transcript(
                        db,
                        &provider,
                        &model,
                        &video_id,
                        &review_sink,
                    )
                    .await
                    {
                        Ok(review) => format!(
                            "{correction_message} · 复查：{}（{}）",
                            review.topic, review.content_type
                        ),
                        Err(error) => {
                            eprintln!("transcript review skipped after failure: {error}");
                            correction_message
                        }
                    }
                }
                None => asr_done_message(count, TranscriptCorrectionOutcome::NoProvider),
            };
            jobs::update_progress(db, &asr_job.id, 1.0, Some(&final_message)).await?;
            jobs::finish(db, &asr_job.id).await?;
            emit_stage(
                app,
                &video_id,
                &asr_job.id,
                "asr",
                "done",
                1.0,
                Some(&final_message),
            );
            sqlx::query("UPDATE videos SET processed_status='done' WHERE id=?")
                .bind(&video_id)
                .execute(&db.pool)
                .await?;
            let _ = crate::pipeline::rag::ensure_video_search_index(db, &video_id).await;
            let _ = crate::commands::playback_marks::generate_playback_marks_fast(db, &video_id).await;
            let _ = app.emit("playback-marks:updated", &video_id);
            let _ = app.emit("pipeline:finished", &video_id);
            Ok(())
        }
        Err(error) => {
            jobs::fail(db, &asr_job.id, &error.to_string()).await?;
            emit_stage(
                app,
                &video_id,
                &asr_job.id,
                "asr",
                "failed",
                0.0,
                Some(&error.to_string()),
            );
            Err(error)
        }
    }
}

/// 针对单个预处理环节重新执行处理，实时推送进度并更新该环节状态。
#[tauri::command]
pub async fn cmd_rerun_stage(
    app: AppHandle,
    video_id: String,
    stage: String,
) -> AppResult<()> {
    let state = app.state::<AppState>();
    if matches!(
        stage.as_str(),
        "chapters" | "summary" | "notes" | "quiz" | "mindmap"
    ) {
        return crate::commands::ai::generate_ai_stage(&app, &state, &video_id, &stage).await;
    }

    let lock_key = format!("rerun-stage:{video_id}:{stage}");
    let cancel = state
        .register_cancel_if_free(&lock_key)
        .ok_or_else(|| AppError::Other("该环节正在处理中，请稍候".into()))?;
    let _guard = StageRerunRegistration {
        state: (*state).clone(),
        key: lock_key,
        cancel: cancel.clone(),
    };

    let db = state.db.clone();
    let video: Video = sqlx::query_as("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(&video_id)
        .fetch_optional(&db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;

    let job = reset_stage_for_rerun(&db, &video_id, &stage).await?;

    match stage.as_str() {
        "crop" => {
            let _ = jobs::update_progress(&db, &job.id, 0.1, Some("探测黑边")).await;
            emit_stage(&app, &video_id, &job.id, "crop", "running", 0.1, Some("探测黑边"));
            let crop_key = crate::pipeline::crop_detect::cancel_key(&video_id);
            let crop_cancel = state
                .register_cancel_if_free(&crop_key)
                .unwrap_or_else(|| cancel.clone());
            let _ = crate::pipeline::crop_detect::ensure_crop(
                &db,
                &video_id,
                PathBuf::from(&video.file_path),
                &crop_cancel,
            )
            .await;
            state.unregister_cancel(&crop_key, &crop_cancel);
            let _ = jobs::update_progress(&db, &job.id, 1.0, None).await;
            jobs::finish(&db, &job.id).await?;
            emit_stage(&app, &video_id, &job.id, "crop", "done", 1.0, None);
            let _ = app.emit("pipeline:finished", &video_id);
            Ok(())
        }
        "audio" => {
            emit_stage(&app, &video_id, &job.id, "audio", "running", 0.05, None);
            let backend = asr_backend_or_default(
                sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key='asr_backend'")
                    .fetch_optional(&db.pool)
                    .await?,
            );
            let audio_purpose = match backend {
                AsrBackend::Whisper => audio::AudioPurpose::Whisper,
                AsrBackend::Volcengine => {
                    audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Volcengine)
                }
                AsrBackend::Aliyun => {
                    audio::AudioPurpose::CloudAsr(audio::CloudAsrProvider::Aliyun)
                }
            };
            match audio::prepare_for_asr(
                &app,
                std::path::Path::new(&video.file_path),
                std::path::Path::new(&video.data_dir),
                audio_purpose,
            )
            .await
            {
                Ok(_) => {
                    jobs::finish(&db, &job.id).await?;
                    emit_stage(&app, &video_id, &job.id, "audio", "done", 1.0, None);
                    let _ = app.emit("pipeline:finished", &video_id);
                    Ok(())
                }
                Err(error) => {
                    let msg = error.to_string();
                    let _ = jobs::fail(&db, &job.id, &msg).await;
                    emit_stage(&app, &video_id, &job.id, "audio", "failed", 0.0, Some(&msg));
                    Err(error)
                }
            }
        }
        "asr" => rerun_asr_stage(&app, &db, &video, &job).await,
        "slides" => {
            let _ = jobs::update_progress(&db, &job.id, 0.02, Some("提取课件页")).await;
            emit_stage(
                &app,
                &video_id,
                &job.id,
                "slides",
                "running",
                0.02,
                Some("提取课件页"),
            );
            let progress_app = app.clone();
            let progress_db = db.clone();
            let progress_video = video_id.clone();
            let progress_job = job.id.clone();
            let mut on_progress = |progress: slides::ExtractProgress| {
                let ratio = if progress.total == 0 {
                    0.0
                } else {
                    progress.done as f64 / progress.total as f64
                };
                let value = if progress.phase == "sample" {
                    0.02 + 0.68 * ratio
                } else {
                    0.70 + 0.30 * ratio
                };
                let db_clone = progress_db.clone();
                let job_clone = progress_job.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = jobs::update_progress(&db_clone, &job_clone, value, Some("提取课件页"))
                        .await;
                });
                emit_stage(
                    &progress_app,
                    &progress_video,
                    &progress_job,
                    "slides",
                    "running",
                    value,
                    Some("提取课件页"),
                );
            };
            match crate::commands::slides::extract_slides_for_video(
                &state,
                &video_id,
                None,
                &cancel,
                &mut on_progress,
            )
            .await
            {
                Ok(count) => {
                    let msg = format!("提取到 {count} 页课件");
                    let _ = jobs::update_progress(&db, &job.id, 1.0, Some(&msg)).await;
                    jobs::finish(&db, &job.id).await?;
                    emit_stage(&app, &video_id, &job.id, "slides", "done", 1.0, Some(&msg));
                    let _ = app.emit("pipeline:finished", &video_id);
                    Ok(())
                }
                Err(error) => {
                    let msg = error.to_string();
                    let _ = jobs::fail(&db, &job.id, &msg).await;
                    emit_stage(&app, &video_id, &job.id, "slides", "failed", 0.0, Some(&msg));
                    Err(error)
                }
            }
        }
        "slides_ocr" => {
            let pages = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM slides WHERE video_id=?")
                .bind(&video_id)
                .fetch_one(&db.pool)
                .await
                .unwrap_or(0) as usize;
            if pages == 0 {
                let msg = jobs::SKIP_NO_SLIDES;
                let _ = jobs::cancel(&db, &job.id, msg).await;
                emit_stage(
                    &app,
                    &video_id,
                    &job.id,
                    "slides_ocr",
                    "canceled",
                    0.0,
                    Some(msg),
                );
                return Ok(());
            }
            let _ = jobs::update_progress(&db, &job.id, 0.02, Some("识别课件文字")).await;
            emit_stage(
                &app,
                &video_id,
                &job.id,
                "slides_ocr",
                "running",
                0.02,
                Some("识别课件文字"),
            );
            let progress_app = app.clone();
            let progress_db = db.clone();
            let progress_video = video_id.clone();
            let progress_job = job.id.clone();
            let mut on_progress = |done: usize, total: usize| {
                let value = if total == 0 {
                    1.0
                } else {
                    done as f64 / total as f64
                };
                let db_clone = progress_db.clone();
                let job_clone = progress_job.clone();
                tauri::async_runtime::spawn(async move {
                    let _ =
                        jobs::update_progress(&db_clone, &job_clone, value, Some("识别课件文字"))
                            .await;
                });
                emit_stage(
                    &progress_app,
                    &progress_video,
                    &progress_job,
                    "slides_ocr",
                    "running",
                    value,
                    Some("识别课件文字"),
                );
            };
            match crate::commands::slides::ocr_slides_for_video(
                &state,
                &video_id,
                true,
                &cancel,
                &mut on_progress,
            )
            .await
            {
                Ok(outcome)
                    if outcome.stopped_early
                        || (outcome.attempted > 0 && outcome.failed == outcome.attempted) =>
                {
                    let remaining = outcome.total.saturating_sub(outcome.attempted);
                    let msg = format!(
                        "OCR 提前停止：已尝试 {}/{} 页，{} 页认出文字，{} 页失败，剩余 {remaining} 页未尝试：{}",
                        outcome.attempted,
                        outcome.total,
                        outcome.recognized,
                        outcome.failed,
                        outcome.error.as_deref().unwrap_or("未知错误")
                    );
                    let _ = jobs::fail(&db, &job.id, &msg).await;
                    let progress = if outcome.total == 0 {
                        0.0
                    } else {
                        outcome.attempted as f64 / outcome.total as f64
                    };
                    emit_stage(
                        &app,
                        &video_id,
                        &job.id,
                        "slides_ocr",
                        "failed",
                        progress,
                        Some(&msg),
                    );
                    Err(AppError::Pipeline(msg))
                }
                Ok(outcome) if outcome.failed > 0 => {
                    let msg = format!(
                        "{}/{pages} 页认出文字，{} 页失败：{}",
                        outcome.recognized,
                        outcome.failed,
                        outcome.error.as_deref().unwrap_or("未知错误")
                    );
                    let _ = jobs::update_progress(&db, &job.id, 1.0, Some(&msg)).await;
                    let _ = jobs::finish(&db, &job.id).await;
                    emit_stage(
                        &app,
                        &video_id,
                        &job.id,
                        "slides_ocr",
                        "done",
                        1.0,
                        Some(&msg),
                    );
                    let _ = crate::pipeline::rag::ensure_video_search_index(&db, &video_id).await;
                    let _ = app.emit("pipeline:finished", &video_id);
                    Ok(())
                }
                Ok(outcome) => {
                    let msg = format!("{}/{pages} 页认出文字", outcome.recognized);
                    let _ = jobs::update_progress(&db, &job.id, 1.0, Some(&msg)).await;
                    let _ = jobs::finish(&db, &job.id).await;
                    emit_stage(
                        &app,
                        &video_id,
                        &job.id,
                        "slides_ocr",
                        "done",
                        1.0,
                        Some(&msg),
                    );
                    let _ = crate::pipeline::rag::ensure_video_search_index(&db, &video_id).await;
                    let _ = app.emit("pipeline:finished", &video_id);
                    Ok(())
                }
                Err(error) => {
                    let msg = error.to_string();
                    let _ = jobs::fail(&db, &job.id, &msg).await;
                    emit_stage(
                        &app,
                        &video_id,
                        &job.id,
                        "slides_ocr",
                        "failed",
                        0.0,
                        Some(&msg),
                    );
                    Err(error)
                }
            }
        }
        other => Err(AppError::Other(format!("未知处理环节: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::transcripts::list_segments;
    use crate::commands::videos::add_local_video;
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tempfile::tempdir;

    #[test]
    fn queue_label_skips_a_finished_crop_step() {
        let job = |stage: &str, status: &str| jobs::Job {
            id: stage.into(),
            video_id: "v".into(),
            stage: stage.into(),
            status: status.into(),
            progress: 0.0,
            message: None,
            started_at: None,
            finished_at: None,
        };
        let jobs = vec![
            job("crop", "done"),
            job("audio", "pending"),
            job("asr", "pending"),
        ];
        assert_eq!(queue_label_job(&jobs).unwrap().stage, "audio");
        let crop_only = vec![job("crop", "pending"), job("audio", "done")];
        assert!(queue_label_job(&crop_only).is_none());
    }

    #[test]
    fn ai_account_failures_only_halt_the_profile_that_failed() {
        let mut halted = HashSet::new();
        let mut dependency = None;

        remember_failed_profile(
            &mut halted,
            &mut dependency,
            "profile-a",
            &AppError::account("余额不足".into()),
        );
        remember_failed_profile(
            &mut halted,
            &mut dependency,
            "profile-b",
            &AppError::Permanent("请求格式错误".into()),
        );

        assert!(halted.contains("profile-a"));
        assert!(!halted.contains("profile-b"));
        assert!(dependency.is_none());

        let mut routed = HashSet::new();
        let mut routed_dependency = None;
        let digest_error =
            AppError::account("摘要账号余额不足".into()).with_account_profile(Some("profile-b"));
        remember_failed_profile(
            &mut routed,
            &mut routed_dependency,
            "profile-a",
            &digest_error,
        );
        assert!(!routed.contains("profile-a"));
        assert!(routed.contains("profile-b"));
        assert_eq!(routed_dependency.as_deref(), Some("profile-b"));
    }

    #[tokio::test]
    async fn stopping_processing_task_waits_for_detached_slides_branch() {
        let slides_cancel = Arc::new(AtomicBool::new(false));
        let slides_exited = Arc::new(AtomicBool::new(false));
        let child_cancel = slides_cancel.clone();
        let child_exited = slides_exited.clone();
        let (slides_started_tx, slides_started_rx) = tokio::sync::oneshot::channel();
        let (slides_done_tx, slides_done_rx) = tokio::sync::oneshot::channel();

        let handle = tauri::async_runtime::spawn(async move {
            let _slides = tauri::async_runtime::spawn(async move {
                let _ = slides_started_tx.send(());
                while !child_cancel.load(Ordering::SeqCst) {
                    tokio::task::yield_now().await;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                child_exited.store(true, Ordering::SeqCst);
                let _ = slides_done_tx.send(());
            });
            std::future::pending::<()>().await;
        });
        slides_started_rx.await.unwrap();

        stop_processing_task(ProcessingTask {
            run_id: "run".into(),
            handle,
            slides_cancel,
            slides_done: slides_done_rx,
            user_cancelled: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
        .await;

        assert!(slides_exited.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn slides_auto_extract_is_on_unless_explicitly_turned_off() {
        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        // 没设置过：默认开，导入后自动提取课件。
        assert!(slides_auto_enabled(&db).await);

        for (value, expected) in [("off", false), ("on", true), ("false", false)] {
            sqlx::query(
                "INSERT OR REPLACE INTO settings(key,value) VALUES ('slides_auto_extract',?)",
            )
            .bind(value)
            .execute(&db.pool)
            .await
            .unwrap();
            assert_eq!(slides_auto_enabled(&db).await, expected, "value={value}");
        }
    }

    #[test]
    fn a_video_with_its_own_subtitle_needs_no_audio_track() {
        // 这个判断必须排在抽音轨之前。原来是先抽再判：一小时的课整个解码一遍、写出
        // 约 115MB 的 WAV，然后走进「用自带字幕」的分支——那份音频一次都没被读过。
        let dir = tempdir().unwrap();
        let srt = dir.path().join("sub.srt");
        std::fs::write(&srt, "1\n00:00:00,000 --> 00:00:01,000\n你好\n").unwrap();

        assert_eq!(
            subtitle_shortcut(Some(srt.to_str().unwrap())),
            Some(srt.clone())
        );
        // 没登记字幕的视频照常走识别。
        assert_eq!(subtitle_shortcut(None), None);
        // 登记了但文件已经不在（用户删了或搬走了）：也得老老实实去识别，
        // 而不是抱着一个不存在的路径往下走。
        let gone = dir.path().join("missing.srt");
        assert_eq!(subtitle_shortcut(Some(gone.to_str().unwrap())), None);
    }

    #[test]
    fn slides_stages_run_before_the_ai_stages() {
        // 顺序不只是显示：AI 步骤要看得到板书文字，课件两步必须排在它们之前。
        let position = |stage: &str| jobs::STAGES.iter().position(|s| *s == stage).unwrap();
        assert!(position("slides") < position("chapters"));
        assert!(position("slides_ocr") < position("chapters"));
        assert!(position("slides") < position("slides_ocr"));
    }

    fn tiny_model_path() -> Option<std::path::PathBuf> {
        let home = std::env::var("HOME").ok()?;
        let path = std::path::Path::new(&home)
            .join("Library/Application Support/dev.courseai.app/whisper/ggml-tiny.bin");
        path.is_file().then_some(path)
    }

    #[tokio::test]
    async fn startup_recovery_keeps_interrupted_work_visible_until_dismissed() {
        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET processed_status='processing' WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        let job_list = jobs::ensure_jobs(&db, &video.id).await.unwrap();
        let audio = job_list.iter().find(|job| job.stage == "audio").unwrap();
        jobs::start(&db, &audio.id).await.unwrap();

        let finished = job_list.iter().find(|job| job.stage == "crop").unwrap();
        jobs::finish(&db, &finished.id).await.unwrap();

        recover_interrupted_processing(&db).await.unwrap();

        let video_status: String =
            sqlx::query_scalar("SELECT processed_status FROM videos WHERE id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(video_status, "processing");
        let recovered = jobs::list_for_video(&db, &video.id).await.unwrap();
        let audio = recovered.iter().find(|job| job.stage == "audio").unwrap();
        assert_eq!(audio.status, "pending");
        let crop = recovered.iter().find(|job| job.stage == "crop").unwrap();
        assert_eq!(crop.status, "done");
        let queued_id: String =
            sqlx::query_scalar("SELECT video_id FROM processing_queue WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(queued_id, video.id);

        let queued = list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].id, video.id);

        sqlx::query("UPDATE videos SET processed_status='failed' WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        dismiss_processing_video(&db, &video.id).await.unwrap();
        let dismissed_status: String =
            sqlx::query_scalar("SELECT processed_status FROM videos WHERE id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(dismissed_status, "pending");
        assert!(list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn failed_ai_preprocessing_stays_visible_after_core_completion_until_dismissed() {
        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("ai-failure.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET processed_status='done' WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        let job_list = jobs::ensure_jobs(&db, &video.id).await.unwrap();
        let chapters = job_list
            .iter()
            .find(|job| job.stage == "chapters")
            .unwrap();
        jobs::fail(&db, &chapters.id, "missing chapter time")
            .await
            .unwrap();

        let visible = list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, video.id);

        dismiss_processing_video(&db, &video.id).await.unwrap();
        let dismissed: (String, Option<String>) = sqlx::query_as(
            "SELECT status,message FROM processing_jobs WHERE id=?",
        )
        .bind(&chapters.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(dismissed.0, "canceled");
        assert_eq!(dismissed.1.as_deref(), Some("missing chapter time"));
        assert!(list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn paused_preprocessing_stays_visible_and_resumes_cleanly() {
        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("paused.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        let job_list = jobs::ensure_jobs(&db, &video.id).await.unwrap();
        let crop = job_list.iter().find(|job| job.stage == "crop").unwrap();
        let audio = job_list.iter().find(|job| job.stage == "audio").unwrap();
        let asr = job_list.iter().find(|job| job.stage == "asr").unwrap();
        jobs::finish(&db, &crop.id).await.unwrap();
        jobs::finish(&db, &audio.id).await.unwrap();
        jobs::cancel(&db, &asr.id, "已暂停").await.unwrap();

        let visible = list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, video.id);

        let prepared = prepare_pipeline_admission(&db, &video.id).await.unwrap();
        let next_job = queue_label_job(&prepared).unwrap();
        assert_eq!(next_job.stage, "asr");
        assert_eq!(next_job.status, "pending");
        assert!(next_job.message.is_none());

        jobs::cancel(&db, &asr.id, "已暂停").await.unwrap();
        dismiss_processing_video(&db, &video.id).await.unwrap();
        assert!(list_processing_videos_for_queue(&db, &HashSet::new())
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn core_pipeline_extracts_asr_and_stores_transcript_when_model_available() {
        let model = match tiny_model_path() {
            Some(path) => path,
            None => {
                eprintln!("skipping: no downloaded ggml-tiny.bin model");
                return;
            }
        };
        let fixture_audio = std::path::Path::new(
            "/opt/homebrew/Cellar/whisper-cpp/1.8.5/share/whisper-cpp/jfk.wav",
        );
        if which::which("ffmpeg").is_err()
            || which::which("whisper-cli").is_err()
            || !fixture_audio.is_file()
        {
            eprintln!("skipping: ffmpeg, whisper-cli, or jfk.wav fixture missing");
            return;
        }

        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let video_path = dir.path().join("jfk.mp4");
        let ffmpeg = Command::new("ffmpeg")
            .args(["-y", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=11"])
            .args(["-i"])
            .arg(fixture_audio)
            .args(["-shortest", "-c:v", "libx264", "-c:a", "aac"])
            .arg(&video_path)
            .output()
            .expect("ffmpeg fixture");
        assert!(
            ffmpeg.status.success(),
            "ffmpeg fixture failed: {}",
            String::from_utf8_lossy(&ffmpeg.stderr)
        );

        let course = create_course(&db, "fixture".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        let audio_path = audio::extract_audio(
            std::path::Path::new(&video.file_path),
            std::path::Path::new(&video.data_dir),
        )
        .await
        .unwrap();
        let whisper = asr::run_whisper(&audio_path, &model, Some("en"))
            .await
            .unwrap();
        let inserted = asr::store_transcripts(&db, &video.id, &whisper)
            .await
            .unwrap();
        let rows = list_segments(&db, &video.id).await.unwrap();

        assert!(inserted > 0, "expected at least one transcript segment");
        assert!(rows.iter().any(|row| row.text.contains("country")));
    }

    #[test]
    fn selected_invalid_model_falls_back_to_available_model() {
        let dir = tempdir().unwrap();
        let base = crate::commands::whisper::model_path(dir.path(), "base");
        std::fs::create_dir_all(base.parent().unwrap()).unwrap();
        std::fs::write(&base, b"<!DOCTYPE HTML><html>403 Forbidden</html>").unwrap();
        let tiny = crate::commands::whisper::model_path(dir.path(), "tiny");
        std::fs::write(&tiny, b"lmggtest").unwrap();

        let (id, path) = select_whisper_model(dir.path(), "base").unwrap();
        assert_eq!(id, "tiny");
        assert_eq!(path, tiny);
    }

    #[test]
    fn whisper_language_defaults_to_chinese() {
        assert_eq!(whisper_language_or_default(None), "zh");
        assert_eq!(whisper_language_or_default(Some("".into())), "zh");
        assert_eq!(whisper_language_or_default(Some("en".into())), "en");
    }

    #[test]
    fn asr_backend_defaults_to_whisper() {
        assert_eq!(asr_backend_or_default(None), AsrBackend::Whisper);
        assert_eq!(asr_backend_or_default(Some("".into())), AsrBackend::Whisper);
        assert_eq!(
            asr_backend_or_default(Some("volcengine".into())),
            AsrBackend::Volcengine
        );
        assert_eq!(
            asr_backend_or_default(Some("unknown".into())),
            AsrBackend::Whisper
        );
    }

    #[test]
    fn android_asr_backend_defaults_to_aliyun() {
        assert_eq!(default_asr_backend_for_os("android"), AsrBackend::Aliyun);
        assert_eq!(default_asr_backend_for_os("ios"), AsrBackend::Aliyun);
        assert_eq!(default_asr_backend_for_os("macos"), AsrBackend::Whisper);
    }

    #[test]
    fn mobile_accepts_volcengine_cloud_asr_selection() {
        assert_eq!(
            asr_backend_for_os(Some("volcengine".into()), "ios"),
            AsrBackend::Volcengine
        );
        assert_eq!(
            asr_backend_for_os(Some("volcengine".into()), "android"),
            AsrBackend::Volcengine
        );
        assert_eq!(
            asr_backend_for_os(Some("whisper".into()), "ios"),
            AsrBackend::Aliyun
        );
    }

    #[test]
    fn mobile_uses_whole_file_for_volcengine_upload() {
        assert_eq!(
            volcengine_upload_mode_for_os("ios"),
            VolcengineUploadMode::WholeFile
        );
        assert_eq!(
            volcengine_upload_mode_for_os("android"),
            VolcengineUploadMode::WholeFile
        );
        assert_eq!(
            volcengine_upload_mode_for_os("macos"),
            VolcengineUploadMode::Chunked
        );
    }

    #[test]
    fn asr_done_message_mentions_raw_transcript_when_no_provider_exists() {
        let msg = asr_done_message(12, TranscriptCorrectionOutcome::NoProvider);
        assert_eq!(msg, "12 segments；未配置大模型，当前为原始文稿");
    }

    #[tokio::test]
    async fn reset_stage_for_rerun_clears_target_cache_without_disturbing_other_stages() {
        let dir = tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("rerun.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        sqlx::query("UPDATE videos SET crop_top=0.1, crop_bottom=0.1 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();

        let jobs_list = jobs::ensure_jobs(&db, &video.id).await.unwrap();
        for job in &jobs_list {
            jobs::finish(&db, &job.id).await.unwrap();
        }

        let reset_crop = reset_stage_for_rerun(&db, &video.id, "crop").await.unwrap();
        assert_eq!(reset_crop.stage, "crop");
        assert!(!crop_detected(&db, &video.id).await);

        let after_jobs = jobs::list_for_video(&db, &video.id).await.unwrap();
        let crop_row = after_jobs.iter().find(|j| j.stage == "crop").unwrap();
        let audio_row = after_jobs.iter().find(|j| j.stage == "audio").unwrap();
        assert_eq!(crop_row.status, "running");
        assert_eq!(audio_row.status, "done");
    }
}
