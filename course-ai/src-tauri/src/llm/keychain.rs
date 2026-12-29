//! API Key 存储。
//!
//! 密钥只放在应用自己的 `settings` 表里（键前缀 `llm_key_` / `secret_`）。
//! 在「设置 → 大模型」保存之后，生成笔记、章节和问答都读这份记录。
//! 不读写系统钥匙串，因此保存之后不会再弹出系统密码或钥匙串授权。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::AppResult;

/// 一次启动里读过的密钥，避免重复查库。测试里关掉，避免并行用例串数据。
fn session_cache_enabled() -> bool {
    !cfg!(test)
}

fn secret_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_lock() -> std::sync::MutexGuard<'static, HashMap<String, Option<String>>> {
    secret_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `Some` 是命中（内层 `None` 表示确定没有密钥）；外层 `None` 是还没读过。
fn cache_get(account: &str) -> Option<Option<String>> {
    if !session_cache_enabled() {
        return None;
    }
    cache_lock().get(account).cloned()
}

fn cache_store(account: &str, value: Option<String>) {
    if !session_cache_enabled() {
        return;
    }
    cache_lock().insert(account.to_string(), value);
}

fn nonempty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 只读应用自己的记录，不访问钥匙串。
async fn read_secret(db: &Db, account: &str) -> AppResult<Option<String>> {
    if let Some(cached) = cache_get(account) {
        return Ok(cached);
    }
    let value = get_setting(db, account)
        .await?
        .and_then(|value| nonempty(&value));
    cache_store(account, value.clone());
    Ok(value)
}

fn key_setting(profile_id: &str) -> String {
    format!("llm_key_{profile_id}")
}

pub async fn set_api_key(db: &Db, profile_id: &str, key: &str) -> AppResult<()> {
    let account = key_setting(profile_id);
    set_setting(db, &account, key.trim()).await?;
    cache_store(&account, nonempty(key));
    Ok(())
}

pub async fn get_api_key(db: &Db, profile_id: &str) -> AppResult<Option<String>> {
    read_secret(db, &key_setting(profile_id)).await
}

pub async fn has_api_key(db: &Db, profile_id: &str) -> AppResult<bool> {
    Ok(get_api_key(db, profile_id).await?.is_some())
}

/// 删除指定 profile 的密钥。
pub async fn delete_api_key(db: &Db, profile_id: &str) -> AppResult<()> {
    let account = key_setting(profile_id);
    set_setting(db, &account, "").await?;
    cache_store(&account, None);
    Ok(())
}

// ---- 通用密钥（ASR / OCR 等凭证统一走这里，与 LLM key 同一套存储） ----

fn secret_setting(name: &str) -> String {
    format!("secret_{name}")
}

pub async fn set_secret(db: &Db, name: &str, value: &str) -> AppResult<()> {
    let account = secret_setting(name);
    // 历史明文的清理是尽力而为，失败不影响主流程。
    let clear_legacy = set_setting(db, name, "");
    set_setting(db, &account, value.trim()).await?;
    clear_legacy.await?;
    cache_store(&account, nonempty(value));
    Ok(())
}

pub async fn get_secret(db: &Db, name: &str) -> AppResult<Option<String>> {
    read_secret(db, &secret_setting(name)).await
}

/// 优先读密钥存储；旧版本可能把明文存在同名设置里，作兼容回退。
pub async fn get_secret_or_legacy(db: &Db, name: &str) -> AppResult<Option<String>> {
    if let Some(value) = get_secret(db, name).await? {
        return Ok(Some(value));
    }
    Ok(get_setting(db, name)
        .await?
        .filter(|v| !v.trim().is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn round_trips_key() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        assert!(!has_api_key(&db, "p1").await.unwrap());
        set_api_key(&db, "p1", "sk-secret").await.unwrap();
        assert!(has_api_key(&db, "p1").await.unwrap());
        assert_eq!(
            get_api_key(&db, "p1").await.unwrap(),
            Some("sk-secret".into())
        );
    }

    #[tokio::test]
    async fn delete_api_key_clears_entry() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        set_api_key(&db, "p1", "sk-secret").await.unwrap();
        delete_api_key(&db, "p1").await.unwrap();
        assert!(!has_api_key(&db, "p1").await.unwrap());
        assert_eq!(get_api_key(&db, "p1").await.unwrap(), None);
        // 删除是幂等的。
        delete_api_key(&db, "p1").await.unwrap();
    }

    #[tokio::test]
    async fn secret_round_trips_and_clears_legacy_plaintext() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        // 旧版本把明文存在同名设置里。
        set_setting(&db, "dashscope_api_key", "legacy-plain")
            .await
            .unwrap();
        assert_eq!(
            get_secret_or_legacy(&db, "dashscope_api_key")
                .await
                .unwrap(),
            Some("legacy-plain".into())
        );
        // 写入密钥后：读到新值，且历史明文被清空。
        set_secret(&db, "dashscope_api_key", "sk-new")
            .await
            .unwrap();
        assert_eq!(
            get_secret_or_legacy(&db, "dashscope_api_key")
                .await
                .unwrap(),
            Some("sk-new".into())
        );
        assert_eq!(
            get_setting(&db, "dashscope_api_key").await.unwrap(),
            Some("".into())
        );
    }

    #[test]
    fn cached_secret_is_reused_until_replaced() {
        let account = "llm_key_cache_probe";
        cache_lock().remove(account);
        assert_eq!(cache_lock().get(account), None);
        cache_lock().insert(account.to_string(), Some("sk".into()));
        assert_eq!(
            cache_lock().get(account).cloned(),
            Some(Some("sk".into()))
        );
        cache_lock().insert(account.to_string(), None);
        assert_eq!(cache_lock().get(account).cloned(), Some(None));
        cache_lock().remove(account);
    }

    #[tokio::test]
    async fn empty_key_is_readable_back_as_none() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        set_api_key(&db, "p1", "").await.unwrap();
        assert!(!has_api_key(&db, "p1").await.unwrap());
    }
}
