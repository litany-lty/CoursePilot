use crate::db::Db;
use crate::error::{AppError, AppResult};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceAccessState {
    Available,
    BlockedSourceAccess,
    MissingFile,
}

impl SourceAccessState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::BlockedSourceAccess => "blocked_source_access",
            Self::MissingFile => "missing_file",
        }
    }

    pub fn from_db(value: &str) -> Self {
        match value {
            "blocked_source_access" => Self::BlockedSourceAccess,
            "missing_file" => Self::MissingFile,
            _ => Self::Available,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct SourceAccessRecord {
    pub video_id: String,
    pub course_id: Option<String>,
    pub file_path: String,
    pub state: String,
    pub last_error: Option<String>,
    pub blocked_at: Option<i64>,
    pub updated_at: i64,
}

fn cache() -> &'static Mutex<HashMap<(String, String), SourceAccessState>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), SourceAccessState>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn restored_bookmarks() -> &'static Mutex<HashSet<(String, String)>> {
    static RESTORED: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    RESTORED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn cache_key(db: &Db, video_id: &str) -> (String, String) {
    (
        db.path().to_string_lossy().into_owned(),
        video_id.to_string(),
    )
}

/// 在 macOS 上为文件或目录创建 NSURL Bookmark 字节凭证（优先尝试 Security-Scoped，回退标准 Bookmark）。
/// 用户在系统文件选择框（NSOpenPanel）手动选中目录或文件时调用，将当次选择授权持久化。
#[cfg(target_os = "macos")]
pub fn create_bookmark_bytes(path: &Path) -> Option<Vec<u8>> {
    if !path.exists() {
        return None;
    }
    objc2::rc::autoreleasepool(|_| {
        use objc2::msg_send;
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use objc2_foundation::{NSArray, NSData, NSString, NSURL};

        let ns_path = NSString::from_str(&path.to_string_lossy());
        let url = NSURL::fileURLWithPath(&ns_path);
        // NSURLBookmarkCreationWithSecurityScope = 1 << 11 (2048)
        for options in [2048usize, 0usize] {
            let mut err: *mut AnyObject = std::ptr::null_mut();
            let data: Option<Retained<NSData>> = unsafe {
                msg_send![
                    &url,
                    bookmarkDataWithOptions: options,
                    includingResourceValuesForKeys: Option::<&NSArray<NSString>>::None,
                    relativeToURL: Option::<&NSURL>::None,
                    error: &mut err
                ]
            };
            if let Some(d) = data {
                let bytes = d.to_vec();
                if !bytes.is_empty() {
                    return Some(bytes);
                }
            }
        }
        None
    })
}

#[cfg(not(target_os = "macos"))]
pub fn create_bookmark_bytes(_path: &Path) -> Option<Vec<u8>> {
    None
}

/// 在 macOS 上解析并激活之前保存的 NSURL Bookmark 字节凭证（不弹 UI，自动启用 Security-Scoped 访问）。
#[cfg(target_os = "macos")]
pub fn activate_bookmark_bytes(blob: &[u8]) -> Option<PathBuf> {
    if blob.is_empty() {
        return None;
    }
    objc2::rc::autoreleasepool(|_| {
        use objc2::{msg_send, ClassType};
        use objc2::rc::Retained;
        use objc2::runtime::{AnyObject, Bool};
        use objc2_foundation::{NSData, NSString, NSURL};

        let data = NSData::with_bytes(blob);
        // NSURLBookmarkResolutionWithSecurityScope (1 << 10) | NSURLBookmarkResolutionWithoutUI (1 << 8)
        // 回退 NSURLBookmarkResolutionWithoutUI (1 << 8)
        for options in [(1usize << 10) | (1usize << 8), 1usize << 8] {
            let mut stale = Bool::NO;
            let mut err: *mut AnyObject = std::ptr::null_mut();
            let resolved: Option<Retained<NSURL>> = unsafe {
                msg_send![
                    NSURL::class(),
                    URLByResolvingBookmarkData: &*data,
                    options: options,
                    relativeToURL: Option::<&NSURL>::None,
                    bookmarkDataIsStale: &mut stale,
                    error: &mut err
                ]
            };
            if let Some(url) = resolved {
                let _: Bool = unsafe { msg_send![&url, startAccessingSecurityScopedResource] };
                let path_str: Option<Retained<NSString>> = unsafe { msg_send![&url, path] };
                // 将激活的 NSURL 保留在进程生命周期内，避免作用域资源提前释放。
                std::mem::forget(url);
                if let Some(p) = path_str {
                    return Some(PathBuf::from(p.to_string()));
                }
            }
        }
        None
    })
}

#[cfg(not(target_os = "macos"))]
pub fn activate_bookmark_bytes(_blob: &[u8]) -> Option<PathBuf> {
    None
}

/// 为课程根目录保存系统书签凭证（用户手动选择目录创建课程或重连目录时调用）。
pub async fn save_bookmark_for_course(db: &Db, course_id: &str, root_path: &str) {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return;
    }
    let path = Path::new(trimmed);
    let bookmark = create_bookmark_bytes(path);
    let auth_origin = if bookmark.is_some() { "bookmark" } else { "path" };
    let source_id = format!("course:{course_id}");
    let now = Utc::now().timestamp_millis();
    let _ = sqlx::query(
        "INSERT INTO source_access_records (
            source_id, video_id, course_id, original_path, auth_origin, bookmark_blob, access_state, last_error, updated_at
         )
         VALUES (?, NULL, ?, ?, ?, ?, 'available', NULL, ?)
         ON CONFLICT(source_id) DO UPDATE SET
            original_path = excluded.original_path,
            auth_origin = excluded.auth_origin,
            bookmark_blob = COALESCE(excluded.bookmark_blob, source_access_records.bookmark_blob),
            access_state = 'available',
            last_error = NULL,
            updated_at = excluded.updated_at",
    )
    .bind(&source_id)
    .bind(course_id)
    .bind(trimmed)
    .bind(auth_origin)
    .bind(bookmark)
    .bind(now)
    .execute(&db.pool)
    .await;
}

/// 为单个视频及其父目录保存系统书签凭证（用户手动选择视频文件或文件夹批量导入时调用）。
pub async fn save_bookmark_for_video(
    db: &Db,
    video_id: &str,
    course_id: &str,
    file_path: &str,
) {
    let path = Path::new(file_path);
    if let Some(parent) = path.parent() {
        save_bookmark_for_course(db, course_id, &parent.to_string_lossy()).await;
    }
    let bookmark = create_bookmark_bytes(path);
    let auth_origin = if bookmark.is_some() { "bookmark" } else { "path" };
    let key = cache_key(db, video_id);
    cache()
        .lock()
        .unwrap()
        .insert(key, SourceAccessState::Available);
    let now = Utc::now().timestamp_millis();
    let _ = sqlx::query(
        "INSERT INTO source_access_records (
            source_id, video_id, course_id, original_path, auth_origin, bookmark_blob, access_state, last_error, updated_at
         )
         VALUES (
            ?,
            (SELECT id FROM videos WHERE id = ?),
            (SELECT course_id FROM videos WHERE id = ?),
            ?,
            ?,
            ?,
            'available',
            NULL,
            ?
         )
         ON CONFLICT(source_id) DO UPDATE SET
            original_path = excluded.original_path,
            auth_origin = excluded.auth_origin,
            bookmark_blob = COALESCE(excluded.bookmark_blob, source_access_records.bookmark_blob),
            access_state = 'available',
            last_error = NULL,
            updated_at = excluded.updated_at",
    )
    .bind(video_id)
    .bind(video_id)
    .bind(video_id)
    .bind(file_path)
    .bind(auth_origin)
    .bind(bookmark)
    .bind(now)
    .execute(&db.pool)
    .await;
}

/// 在访问视频源文件前按需恢复其课程目录与文件自身的系统书签凭证（每个视频每进程周期只恢复一次）。
pub async fn ensure_bookmark_restored(db: &Db, video_id: &str) {
    let key = cache_key(db, video_id);
    if restored_bookmarks().lock().unwrap().contains(&key) {
        return;
    }
    let blobs: Vec<(Option<Vec<u8>>,)> = sqlx::query_as(
        "SELECT bookmark_blob FROM source_access_records
         WHERE bookmark_blob IS NOT NULL
           AND (
             source_id = ?
             OR video_id = ?
             OR course_id = (SELECT course_id FROM videos WHERE id = ?)
             OR source_id = 'course:' || COALESCE((SELECT course_id FROM videos WHERE id = ?), '')
           )",
    )
    .bind(video_id)
    .bind(video_id)
    .bind(video_id)
    .bind(video_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();

    for (blob,) in blobs {
        if let Some(bytes) = blob {
            let _ = activate_bookmark_bytes(&bytes);
        }
    }
    restored_bookmarks().lock().unwrap().insert(key);
}

pub fn is_permission_denied_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("operation not permitted")
        || lower.contains("permission denied")
        || lower.contains("eacces")
        || lower.contains("eperm")
        || lower.contains("blocked_source_access")
}

pub fn is_permission_denied_error(err: &AppError) -> bool {
    match err {
        AppError::Io(io_err) => io_err.kind() == std::io::ErrorKind::PermissionDenied,
        other => is_permission_denied_message(&other.to_string()),
    }
}

/// 快速检查视频源文件是否已处于 `blocked_source_access` 状态。
/// 命中后调用方应直接快速失败，不再反复触碰受保护外部目录或拉起 ffmpeg。
pub async fn is_blocked(db: &Db, video_id: &str) -> bool {
    let key = cache_key(db, video_id);
    if let Some(&state) = cache().lock().unwrap().get(&key) {
        return state == SourceAccessState::BlockedSourceAccess;
    }
    let db_state: Option<String> = sqlx::query_scalar(
        "SELECT access_state FROM source_access_records WHERE source_id = ? OR video_id = ? LIMIT 1",
    )
    .bind(video_id)
    .bind(video_id)
    .fetch_optional(&db.pool)
    .await
    .ok()
    .flatten();
    let state = db_state
        .as_deref()
        .map(SourceAccessState::from_db)
        .unwrap_or(SourceAccessState::Available);
    cache().lock().unwrap().insert(key, state);
    state == SourceAccessState::BlockedSourceAccess
}

/// 记录外部源文件访问被系统拒绝（如 macOS TCC `Operation not permitted`）。
pub async fn mark_blocked(db: &Db, video_id: &str, file_path: &str, error_msg: &str) {
    let key = cache_key(db, video_id);
    cache()
        .lock()
        .unwrap()
        .insert(key, SourceAccessState::BlockedSourceAccess);
    let now = Utc::now().timestamp_millis();
    let _ = sqlx::query(
        "INSERT INTO source_access_records (
            source_id, video_id, course_id, original_path, access_state, last_error, updated_at
         )
         VALUES (
            ?,
            (SELECT id FROM videos WHERE id = ?),
            (SELECT course_id FROM videos WHERE id = ?),
            ?,
            'blocked_source_access',
            ?,
            ?
         )
         ON CONFLICT(source_id) DO UPDATE SET
            original_path = excluded.original_path,
            access_state = 'blocked_source_access',
            last_error = excluded.last_error,
            updated_at = excluded.updated_at",
    )
    .bind(video_id)
    .bind(video_id)
    .bind(video_id)
    .bind(file_path)
    .bind(error_msg)
    .bind(now)
    .execute(&db.pool)
    .await;
}

/// 清除单个视频的受阻状态，并顺带刷新其系统书签凭证（例如重连课程目录或重新授权后）。
pub async fn clear_blocked_for_video(db: &Db, video_id: &str, file_path: &str) {
    let key = cache_key(db, video_id);
    cache()
        .lock()
        .unwrap()
        .insert(key.clone(), SourceAccessState::Available);
    restored_bookmarks().lock().unwrap().remove(&key);
    let bookmark = create_bookmark_bytes(Path::new(file_path));
    let auth_origin = if bookmark.is_some() { "bookmark" } else { "path" };
    let now = Utc::now().timestamp_millis();
    let _ = sqlx::query(
        "INSERT INTO source_access_records (
            source_id, video_id, course_id, original_path, auth_origin, bookmark_blob, access_state, last_error, updated_at
         )
         VALUES (
            ?,
            (SELECT id FROM videos WHERE id = ?),
            (SELECT course_id FROM videos WHERE id = ?),
            ?,
            ?,
            ?,
            'available',
            NULL,
            ?
         )
         ON CONFLICT(source_id) DO UPDATE SET
            original_path = excluded.original_path,
            auth_origin = excluded.auth_origin,
            bookmark_blob = COALESCE(excluded.bookmark_blob, source_access_records.bookmark_blob),
            access_state = 'available',
            last_error = NULL,
            updated_at = excluded.updated_at",
    )
    .bind(video_id)
    .bind(video_id)
    .bind(video_id)
    .bind(file_path)
    .bind(auth_origin)
    .bind(bookmark)
    .bind(now)
    .execute(&db.pool)
    .await;
}

/// 在调用外部解码器前执行只读探测：
/// 1. 先恢复已持久化的系统安全书签（Bookmark）；
/// 2. 若已标记为 `blocked_source_access` 则立即短路；
/// 3. 若本次触发 `PermissionDenied` 则自动登记 `blocked_source_access` 并停止后续重复探测。
pub async fn check_source_readable(db: &Db, video_id: &str, file_path: &Path) -> AppResult<()> {
    ensure_bookmark_restored(db, video_id).await;
    if is_blocked(db, video_id).await {
        return Err(AppError::Other(format!(
            "blocked_source_access: 视频源文件访问受限，请重新关联或授权课程目录 ({})",
            file_path.display()
        )));
    }
    match std::fs::File::open(file_path) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            let msg = err.to_string();
            mark_blocked(db, video_id, &file_path.to_string_lossy(), &msg).await;
            Err(AppError::Other(format!(
                "blocked_source_access: {msg} ({})",
                file_path.display()
            )))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Err(AppError::NotFound(format!(
            "video file: {}",
            file_path.display()
        ))),
        Err(err) => Err(AppError::Io(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use tempfile::tempdir;

    #[tokio::test]
    async fn blocked_source_access_short_circuits_until_cleared() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("access.db"))
            .await
            .unwrap();
        let course = create_course(&db, "课程".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"video").unwrap();
        let video = add_local_video(&db, &course.id, video_path.clone(), None)
            .await
            .unwrap();

        assert!(!is_blocked(&db, &video.id).await);
        check_source_readable(&db, &video.id, &video_path)
            .await
            .unwrap();

        mark_blocked(
            &db,
            &video.id,
            &video.file_path,
            "Operation not permitted (os error 1)",
        )
        .await;
        assert!(is_blocked(&db, &video.id).await);

        let err = check_source_readable(&db, &video.id, &video_path)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("blocked_source_access"));

        clear_blocked_for_video(&db, &video.id, &video.file_path).await;
        assert!(!is_blocked(&db, &video.id).await);
        check_source_readable(&db, &video.id, &video_path)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn saves_and_restores_macos_bookmark_for_video_and_course() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("bookmark.db"))
            .await
            .unwrap();
        let course = create_course(&db, "书签课程".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("lesson.mp4");
        std::fs::write(&video_path, b"video-bytes").unwrap();
        let video = add_local_video(&db, &course.id, video_path.clone(), None)
            .await
            .unwrap();

        save_bookmark_for_video(&db, &video.id, &course.id, &video.file_path).await;
        ensure_bookmark_restored(&db, &video.id).await;

        #[cfg(target_os = "macos")]
        {
            let blob: Option<Vec<u8>> = sqlx::query_scalar(
                "SELECT bookmark_blob FROM source_access_records WHERE source_id = ?",
            )
            .bind(&video.id)
            .fetch_optional(&db.pool)
            .await
            .unwrap()
            .flatten();
            assert!(blob.as_ref().is_some_and(|b| !b.is_empty()));
            let resolved = activate_bookmark_bytes(blob.as_deref().unwrap());
            assert!(resolved.is_some());
        }
    }
}
