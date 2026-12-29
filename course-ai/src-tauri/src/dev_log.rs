//! 进程内 LLM 调试日志：记录「发给模型的请求」与「模型的回复」，供前端「开发控制台」
//! 查看，用来确认 AI 纠错等调用是否真的发生、结果是否被采用。
//!
//! 环形缓冲、仅存最近若干条、进程重启即清空；零持久化、开销很小。

use crate::error::AppResult;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

const MAX_ENTRIES: usize = 200;
/// 调试日志总字节上限（8 MiB）：条数+字节双限，防止长讲稿请求撑大常驻内存。
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;
/// 单字段保留上限（64 KiB）：超长请求/回复保留头部与截断标记及原始长度。
const MAX_FIELD_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct DevLogEntry {
    pub id: u64,
    pub at_ms: i64,
    pub kind: String,
    pub video_id: String,
    pub request: String,
    pub response: String,
    pub status: String,
    pub request_bytes: usize,
    pub response_bytes: usize,
    pub truncated: bool,
}

impl DevLogEntry {
    fn footprint_bytes(&self) -> usize {
        self.kind.len()
            + self.video_id.len()
            + self.request.len()
            + self.response.len()
            + self.status.len()
            + 64
    }
}

fn truncate_field(raw: &str, max_bytes: usize) -> (String, usize, bool) {
    let orig_len = raw.len();
    if orig_len <= max_bytes {
        return (raw.to_string(), orig_len, false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    let truncated_str = format!(
        "{}\n...[已截断，原始长度 {} 字节]",
        &raw[..end],
        orig_len
    );
    (truncated_str, orig_len, true)
}

fn store() -> &'static Mutex<VecDeque<DevLogEntry>> {
    static STORE: OnceLock<Mutex<VecDeque<DevLogEntry>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn next_id() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

/// 记录一次 LLM 交互。`request` 是发出的内容，`response` 是模型回复，
/// `status` 描述结果（如「已应用」「解析失败: …」）。
pub fn record(kind: &str, video_id: &str, request: &str, response: &str, status: &str) {
    let (req_text, req_bytes, req_trunc) = truncate_field(request, MAX_FIELD_BYTES);
    let (resp_text, resp_bytes, resp_trunc) = truncate_field(response, MAX_FIELD_BYTES);
    let entry = DevLogEntry {
        id: next_id(),
        at_ms: chrono::Utc::now().timestamp_millis(),
        kind: kind.into(),
        video_id: video_id.into(),
        request: req_text,
        response: resp_text,
        status: status.into(),
        request_bytes: req_bytes,
        response_bytes: resp_bytes,
        truncated: req_trunc || resp_trunc,
    };
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    guard.push_back(entry);
    while guard.len() > MAX_ENTRIES {
        guard.pop_front();
    }
    let mut total_bytes: usize = guard.iter().map(DevLogEntry::footprint_bytes).sum();
    while total_bytes > MAX_TOTAL_BYTES && guard.len() > 1 {
        if let Some(removed) = guard.pop_front() {
            total_bytes = total_bytes.saturating_sub(removed.footprint_bytes());
        } else {
            break;
        }
    }
}

/// 返回全部日志，最新的在前。
pub fn entries() -> Vec<DevLogEntry> {
    entries_with_mode(true)
}

/// `include_body = false` 时只返回元数据（清空 `request` / `response` 大字符串），供列表高频轮询；
/// 用户展开单条或点「复制全部」时再按需拉取正文（§7.2）。
pub fn entries_with_mode(include_body: bool) -> Vec<DevLogEntry> {
    store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .map(|entry| {
            if include_body {
                entry.clone()
            } else {
                DevLogEntry {
                    id: entry.id,
                    at_ms: entry.at_ms,
                    kind: entry.kind.clone(),
                    video_id: entry.video_id.clone(),
                    request: String::new(),
                    response: String::new(),
                    status: entry.status.clone(),
                    request_bytes: entry.request_bytes,
                    response_bytes: entry.response_bytes,
                    truncated: entry.truncated,
                }
            }
        })
        .collect()
}

pub fn entry_by_id(id: u64) -> Option<DevLogEntry> {
    store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|entry| entry.id == id)
        .cloned()
}

pub fn clear() {
    store().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

#[tauri::command]
pub async fn cmd_get_dev_logs(include_body: Option<bool>) -> AppResult<Vec<DevLogEntry>> {
    Ok(entries_with_mode(include_body.unwrap_or(true)))
}

#[tauri::command]
pub async fn cmd_get_dev_log_detail(id: u64) -> AppResult<Option<DevLogEntry>> {
    Ok(entry_by_id(id))
}

#[tauri::command]
pub async fn cmd_clear_dev_logs() -> AppResult<()> {
    clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_then_clears() {
        record("test", "vid", "REQ-MARKER-9z", "resp", "已应用");
        assert!(entries().iter().any(|e| e.request == "REQ-MARKER-9z"));
        clear();
        assert!(entries().iter().all(|e| e.request != "REQ-MARKER-9z"));
    }

    #[test]
    fn truncates_oversized_fields_and_preserves_original_byte_count() {
        clear();
        let huge = "中".repeat(30_000); // 90_000 bytes > 64 KiB
        record("test-trunc", "vid-trunc", &huge, "ok", "已应用");
        let list = entries();
        let item = list.iter().find(|e| e.video_id == "vid-trunc").unwrap();
        assert!(item.truncated);
        assert_eq!(item.request_bytes, 90_000);
        assert!(item.request.contains("已截断"));
        assert!(item.request.len() < huge.len());
        let meta_only = entries_with_mode(false);
        let meta_item = meta_only.iter().find(|e| e.id == item.id).unwrap();
        assert!(meta_item.request.is_empty());
        assert!(meta_item.response.is_empty());
        assert_eq!(meta_item.request_bytes, 90_000);
        let detail = entry_by_id(item.id).unwrap();
        assert!(!detail.request.is_empty());
        clear();
    }
}
