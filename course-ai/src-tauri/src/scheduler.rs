use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use std::sync::Arc;

/// 五类 AI 产物分支单视频最大并发数（受全局云端 LLM 配额进一步约束）。
pub const AI_ARTIFACT_CONCURRENCY: usize = 2;
/// 讲稿连贯性复查（`strengthen_coherence`）与分块摘要（`build_digest`）单任务最大并发数。
pub const DIGEST_AND_REVIEW_CONCURRENCY: usize = 2;
/// 全局云端 LLM 最大在途请求数（其中保留至少 1 个槽位优先响应前台交互问答）。
pub const MAX_LLM_GLOBAL_IN_FLIGHT: usize = 4;
/// 后台批处理最多占用的云端 LLM 槽位数（留出交互余量）。
pub const MAX_LLM_BACKGROUND_IN_FLIGHT: usize = 3;
/// 本地重度解码（cropdetect / extract_audio / ensure_playable / 课件采样）全局并发上限。
pub const MAX_HEAVY_DECODE_CONCURRENCY: usize = 1;
/// 本地 Whisper 推理实例全局并发上限。
pub const MAX_WHISPER_CONCURRENCY: usize = 1;
/// 课件截帧与 OCR 全局并发上限。
pub const MAX_CAPTURE_GLOBAL_CONCURRENCY: usize = 4;
/// 大体积音频 Base64 内存缓冲全局并发上限（防止多路 300MB+ data URI 同时驻留，P08）。
pub const MAX_UPLOAD_BUFFER_CONCURRENCY: usize = 1;

pub struct ResourceScheduler {
    heavy_decode: Arc<Semaphore>,
    whisper: Arc<Semaphore>,
    llm_global: Arc<Semaphore>,
    llm_background: Arc<Semaphore>,
    capture_global: Arc<Semaphore>,
    upload_buffer: Arc<Semaphore>,
    playback_active: AtomicBool,
    profile_backoff_until: Mutex<HashMap<String, Instant>>,
}

impl ResourceScheduler {
    fn new() -> Self {
        Self {
            heavy_decode: Arc::new(Semaphore::new(MAX_HEAVY_DECODE_CONCURRENCY)),
            whisper: Arc::new(Semaphore::new(MAX_WHISPER_CONCURRENCY)),
            llm_global: Arc::new(Semaphore::new(MAX_LLM_GLOBAL_IN_FLIGHT)),
            llm_background: Arc::new(Semaphore::new(MAX_LLM_BACKGROUND_IN_FLIGHT)),
            capture_global: Arc::new(Semaphore::new(MAX_CAPTURE_GLOBAL_CONCURRENCY)),
            upload_buffer: Arc::new(Semaphore::new(MAX_UPLOAD_BUFFER_CONCURRENCY)),
            playback_active: AtomicBool::new(false),
            profile_backoff_until: Mutex::new(HashMap::new()),
        }
    }

    pub fn global() -> &'static Self {
        static INSTANCE: OnceLock<ResourceScheduler> = OnceLock::new();
        INSTANCE.get_or_init(Self::new)
    }

    /// 标记播放器是否处于活跃起播/播放态，用于后台任务主动让路。
    pub fn set_playback_active(&self, active: bool) {
        self.playback_active.store(active, Ordering::Relaxed);
    }

    pub fn is_playback_active(&self) -> bool {
        self.playback_active.load(Ordering::Relaxed)
    }

    /// 获取本地重度解码配额（同一时刻最多 1 路）。
    pub async fn acquire_heavy_decode(&self) -> OwnedSemaphorePermit {
        self.heavy_decode
            .clone()
            .acquire_owned()
            .await
            .expect("heavy_decode semaphore never closed")
    }

    /// 获取本地 Whisper 推理配额（同一时刻最多 1 路）。
    pub async fn acquire_whisper(&self) -> OwnedSemaphorePermit {
        self.whisper
            .clone()
            .acquire_owned()
            .await
            .expect("whisper semaphore never closed")
    }

    /// 获取大体积上传内存缓冲配额（同一时刻最多 1 路，读取音频与 Base64 编码前必须先获取）。
    pub async fn acquire_upload_buffer(&self) -> OwnedSemaphorePermit {
        self.upload_buffer
            .clone()
            .acquire_owned()
            .await
            .expect("upload_buffer semaphore never closed")
    }

    /// 获取课件截帧 / OCR 全局配额。
    pub async fn acquire_capture(&self) -> OwnedSemaphorePermit {
        self.capture_global
            .clone()
            .acquire_owned()
            .await
            .expect("capture_global semaphore never closed")
    }

    /// 获取前台交互级 LLM 配额（问答、助教、手动即时操作）：直接走全局信号量，不受后台配额限制。
    pub async fn acquire_interactive_llm(&self, profile_key: &str) -> OwnedSemaphorePermit {
        self.wait_for_profile_backoff(profile_key).await;
        self.llm_global
            .clone()
            .acquire_owned()
            .await
            .expect("llm_global semaphore never closed")
    }

    /// 获取后台流水线级 LLM 配额（五类产物、字幕纠错、连贯性复查、分块摘要）：
    /// 同时受后台并发上限（3）与全局并发上限（4）约束，保证前台交互至少留有 1 个优先槽位。
    pub async fn acquire_background_llm(&self, profile_key: &str) -> BackgroundLlmPermit {
        self.wait_for_profile_backoff(profile_key).await;
        let bg = self
            .llm_background
            .clone()
            .acquire_owned()
            .await
            .expect("llm_background semaphore never closed");
        let global = self
            .llm_global
            .clone()
            .acquire_owned()
            .await
            .expect("llm_global semaphore never closed");
        BackgroundLlmPermit {
            _bg: bg,
            _global: global,
        }
    }

    /// 记录指定账号/端点的 429 限流退避窗口，让同账号的并发任务协同退避。
    pub fn record_profile_rate_limit(&self, profile_key: &str, backoff: Duration) {
        if profile_key.is_empty() || backoff.is_zero() {
            return;
        }
        let until = Instant::now() + backoff.min(Duration::from_secs(60));
        let mut map = self.profile_backoff_until.lock().unwrap();
        let entry = map.entry(profile_key.to_string()).or_insert(until);
        if until > *entry {
            *entry = until;
        }
    }

    pub async fn wait_for_profile_backoff(&self, profile_key: &str) {
        if profile_key.is_empty() {
            return;
        }
        let remaining = {
            let mut map = self.profile_backoff_until.lock().unwrap();
            match map.get(profile_key).copied() {
                Some(until) => {
                    let now = Instant::now();
                    if until > now {
                        Some(until - now)
                    } else {
                        map.remove(profile_key);
                        None
                    }
                }
                None => None,
            }
        };
        if let Some(delay) = remaining {
            tokio::time::sleep(delay).await;
        }
    }
}

pub struct BackgroundLlmPermit {
    _bg: OwnedSemaphorePermit,
    _global: OwnedSemaphorePermit,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn background_llm_leaves_one_slot_for_interactive_requests() {
        let scheduler = ResourceScheduler::new();
        let _b1 = scheduler.acquire_background_llm("p1").await;
        let _b2 = scheduler.acquire_background_llm("p1").await;
        let _b3 = scheduler.acquire_background_llm("p1").await;

        // 第 4 个后台请求应当挂起，但前台交互请求仍可立即拿到第 4 个全局槽位。
        assert_eq!(scheduler.llm_background.available_permits(), 0);
        assert_eq!(scheduler.llm_global.available_permits(), 1);

        let interactive = scheduler.acquire_interactive_llm("p1").await;
        assert_eq!(scheduler.llm_global.available_permits(), 0);
        drop(interactive);
        assert_eq!(scheduler.llm_global.available_permits(), 1);
    }

    #[tokio::test]
    async fn upload_buffer_is_strictly_serialized() {
        let scheduler = ResourceScheduler::new();
        let permit = scheduler.acquire_upload_buffer().await;
        assert_eq!(scheduler.upload_buffer.available_permits(), 0);
        drop(permit);
        assert_eq!(scheduler.upload_buffer.available_permits(), 1);
    }
}
