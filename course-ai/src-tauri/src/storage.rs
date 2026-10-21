use crate::db::Db;
use crate::error::AppResult;
use std::path::{Path, PathBuf};

pub fn video_data_dir(video_file: &Path, video_id: &str, override_root: Option<&Path>) -> PathBuf {
    if let Some(root) = override_root {
        return root.join(video_id);
    }
    let parent = video_file.parent().unwrap_or_else(|| Path::new("."));
    parent.join(".courseai").join(video_id)
}

/// 应用内部派生数据根目录（`<app_data_dir>/videos`），与外部原始视频目录解耦。
pub fn internal_derived_root(db: &Db) -> PathBuf {
    db.path()
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("videos")
}

/// 应用内部封面缓存目录（`<app_data_dir>/covers`）。
pub fn internal_cover_dir(db: &Db) -> PathBuf {
    db.path()
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("covers")
}

/// 单个视频在应用内部的封面缓存路径（`<app_data_dir>/covers/<video_id>.jpg`）。
pub fn internal_cover_path(db: &Db, video_id: &str) -> PathBuf {
    internal_cover_dir(db).join(format!("{video_id}.jpg"))
}

/// 解析新导入视频的派生根目录：优先取用户显式设置的 `default_storage_root`，
/// 否则默认使用应用内部 `<app_data_dir>/videos`，不再向用户外部目录写 `.courseai`。
pub async fn resolve_derived_storage_root(db: &Db) -> AppResult<PathBuf> {
    let custom = sqlx::query_scalar::<_, String>(
        "SELECT value FROM settings WHERE key='default_storage_root'",
    )
    .fetch_optional(&db.pool)
    .await?
    .filter(|value| !value.trim().is_empty())
    .map(PathBuf::from);
    Ok(custom.unwrap_or_else(|| internal_derived_root(db)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_sibling_courseai_dir() {
        let path = video_data_dir(Path::new("/courses/01.mp4"), "abc", None);
        assert_eq!(path, PathBuf::from("/courses/.courseai/abc"));
    }

    #[test]
    fn uses_override_root_when_provided() {
        let path = video_data_dir(
            Path::new("/anywhere/v.mp4"),
            "abc",
            Some(&PathBuf::from("/global/store")),
        );
        assert_eq!(path, PathBuf::from("/global/store/abc"));
    }
}
