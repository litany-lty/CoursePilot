//! TypeSafe Jev：对讲稿做结构化判断，不生成文字。
//!
//! `POST {base}/v1/systemone`，密钥存在应用自己的数据库里，不进钥匙串。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::commands::settings::get_setting;
use crate::llm::keychain::get_secret;
use serde_json::{json, Value};

const DEFAULT_BASE: &str = "https://api.typesafe.ai";
const DEFAULT_MODEL: &str = "jev-latest";

pub struct JevConfig {
    pub api_key: String,
    pub model: String,
    pub base_url: String,
}

pub async fn load_config(db: &Db) -> AppResult<JevConfig> {
    let api_key = get_secret(db, "jev_api_key")
        .await?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| AppError::Config("请先在设置 → 大模型里保存 JEV API Key".into()))?;
    let model = setting_or(db, "jev_model", DEFAULT_MODEL).await?;
    let base_url = setting_or(db, "jev_base_url", DEFAULT_BASE).await?;
    Ok(JevConfig {
        api_key,
        model,
        base_url,
    })
}

async fn setting_or(db: &Db, key: &str, default: &str) -> AppResult<String> {
    Ok(get_setting(db, key)
        .await?
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| default.to_string()))
}

pub async fn evaluate(config: &JevConfig, state: &str, questions: Value) -> AppResult<Value> {
    let url = format!(
        "{}/v1/systemone",
        config.base_url.trim_end_matches('/')
    );
    let response = reqwest::Client::new()
        .post(url)
        .bearer_auth(&config.api_key)
        .json(&json!({
            "model": config.model,
            "state": state,
            "questions": questions,
        }))
        .send()
        .await
        .map_err(|error| AppError::Pipeline(format!("JEV 请求失败: {error}")))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| AppError::Pipeline(format!("JEV 响应读取失败: {error}")))?;
    if !status.is_success() {
        return Err(AppError::Pipeline(format!("JEV {status}: {body}")));
    }
    serde_json::from_str(&body).map_err(AppError::Json)
}
