//! 注意力节省：用户对「重点 / 原速 / 可略」的手动纠正。
//!
//! 和机器标记（`playback_marks`）分开存：重新标记只换机器那一层，用户改过的地方原样保留，
//! 前端把这一层叠在机器分区之上（见前端 `applyAttentionOverrides`）。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use sqlx::FromRow;
use tauri::State;

/// 允许的纠正类型：认真听 / 按原速 / 可以略。
pub const OVERRIDE_KINDS: &[&str] = &["key", "normal", "filler"];

#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq)]
pub struct AttentionOverride {
    pub id: i64,
    pub video_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub kind: String,
}

#[tauri::command]
pub async fn cmd_list_attention_overrides(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<AttentionOverride>> {
    list_overrides(&state.db, &video_id).await
}

/// 设置一段的纠正：先删掉与它重叠的旧纠正（新的说了算），`kind` 为空表示恢复自动、只删不加。
/// 返回这节课最新的纠正列表，前端直接拿来替换乐观更新。
#[tauri::command]
pub async fn cmd_set_attention_override(
    state: State<'_, AppState>,
    video_id: String,
    start_ms: i64,
    end_ms: i64,
    kind: Option<String>,
) -> AppResult<Vec<AttentionOverride>> {
    set_override(&state.db, &video_id, start_ms, end_ms, kind.as_deref()).await
}

#[tauri::command]
pub async fn cmd_clear_attention_overrides(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<AttentionOverride>> {
    sqlx::query("DELETE FROM attention_overrides WHERE video_id=?")
        .bind(&video_id)
        .execute(&state.db.pool)
        .await?;
    Ok(Vec::new())
}

pub async fn list_overrides(db: &Db, video_id: &str) -> AppResult<Vec<AttentionOverride>> {
    Ok(sqlx::query_as(
        "SELECT id,video_id,start_ms,end_ms,kind FROM attention_overrides
         WHERE video_id=? ORDER BY start_ms, id",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

pub async fn set_override(
    db: &Db,
    video_id: &str,
    start_ms: i64,
    end_ms: i64,
    kind: Option<&str>,
) -> AppResult<Vec<AttentionOverride>> {
    if start_ms < 0 || end_ms <= start_ms {
        return Err(AppError::Other(format!(
            "无效的时间区间：{start_ms}..{end_ms}"
        )));
    }
    if let Some(kind) = kind {
        if !OVERRIDE_KINDS.contains(&kind) {
            return Err(AppError::Other(format!("未知的纠正类型：{kind}")));
        }
    }
    let mut tx = db.pool.begin().await?;
    // 半开区间 [start, end)：首尾相接不算重叠。
    sqlx::query(
        "DELETE FROM attention_overrides
         WHERE video_id=? AND start_ms < ? AND end_ms > ?",
    )
    .bind(video_id)
    .bind(end_ms)
    .bind(start_ms)
    .execute(&mut *tx)
    .await?;
    if let Some(kind) = kind {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        sqlx::query(
            "INSERT INTO attention_overrides(video_id,start_ms,end_ms,kind,created_at)
             VALUES (?,?,?,?,?)",
        )
        .bind(video_id)
        .bind(start_ms)
        .bind(end_ms)
        .bind(kind)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    list_overrides(db, video_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn setup() -> (tempfile::TempDir, Db) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db")).await.unwrap();
        let course = crate::commands::courses::create_course(&db, "c".into(), "/tmp/c".into())
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,order_index)
             VALUES ('v',?,'视频','local','/tmp/v.mp4','/tmp/data',0,0)",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        (dir, db)
    }

    fn spans(list: &[AttentionOverride]) -> Vec<(i64, i64, &str)> {
        list.iter()
            .map(|o| (o.start_ms, o.end_ms, o.kind.as_str()))
            .collect()
    }

    #[tokio::test]
    async fn new_override_replaces_what_it_overlaps_and_touching_ones_survive() {
        let (_dir, db) = setup().await;
        set_override(&db, "v", 0, 10_000, Some("key")).await.unwrap();
        set_override(&db, "v", 10_000, 20_000, Some("filler")).await.unwrap();
        set_override(&db, "v", 30_000, 40_000, Some("filler")).await.unwrap();
        let list = set_override(&db, "v", 15_000, 35_000, Some("normal"))
            .await
            .unwrap();
        assert_eq!(spans(&list), vec![(0, 10_000, "key"), (15_000, 35_000, "normal")]);
    }

    #[tokio::test]
    async fn none_kind_restores_auto_and_clear_removes_everything() {
        let (_dir, db) = setup().await;
        set_override(&db, "v", 0, 10_000, Some("key")).await.unwrap();
        set_override(&db, "v", 20_000, 30_000, Some("filler")).await.unwrap();
        let list = set_override(&db, "v", 5_000, 6_000, None).await.unwrap();
        assert_eq!(spans(&list), vec![(20_000, 30_000, "filler")]);
        sqlx::query("DELETE FROM attention_overrides WHERE video_id='v'")
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(list_overrides(&db, "v").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn rejects_bad_ranges_and_unknown_kinds() {
        let (_dir, db) = setup().await;
        assert!(set_override(&db, "v", 10, 10, Some("key")).await.is_err());
        assert!(set_override(&db, "v", -5, 10, Some("key")).await.is_err());
        assert!(set_override(&db, "v", 0, 10, Some("boring")).await.is_err());
        assert!(list_overrides(&db, "v").await.unwrap().is_empty());
    }
}
