//! 字幕第一遍处理完成后的整篇复查。
//!
//! 1. 确认主题和内容类型。
//! 2. 抽出专业词，由 JEV 判断哪些错写该改成标准写法。
//! 3. 按主题和词表再过一遍连贯性。

use crate::commands::courses::AppState;
use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::jev::{self, JevConfig};
use crate::llm::prompts::{
    transcript_coherence_request, transcript_terms_request, transcript_topic_request,
};
use crate::llm::Provider;
use crate::pipeline::ai::strip_code_fence;
use crate::pipeline::transcript_correction::{
    load_unresolved_doubt_indices, overwrite_transcript_texts_if_unchanged, parse_corrections,
    CorrectionSegment,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

const SAMPLE_LINES: usize = 80;
const COHERENCE_BATCH: usize = 40;
const TERM_PROBABILITY: f64 = 0.55;

#[derive(Debug, Clone, Serialize)]
pub struct TranscriptReview {
    pub video_id: String,
    pub topic: String,
    pub content_type: String,
    pub term_count: usize,
    pub replacement_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
struct TopicDraft {
    topic: String,
    content_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TermDraft {
    canonical: String,
    #[serde(default)]
    aliases: Vec<String>,
}

pub async fn review_transcript(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: &(dyn Fn(f64, &str) + Send + Sync),
) -> AppResult<TranscriptReview> {
    let rows = list_segments(db, video_id).await?;
    if rows.is_empty() {
        return Err(AppError::NotFound("这个视频还没有文稿，无法复查".into()));
    }
    progress(0.05, "复查字幕：确认主题");
    let slide_ocr = load_slide_ocr_summary(db, video_id).await;
    let sample = sample_transcript_with_slides(&rows, &slide_ocr);
    let topic = identify_topic(provider, model, video_id, &sample).await?;
    progress(0.2, "复查字幕：提取专业词");
    let mut terms = extract_terms(provider, model, video_id, &topic, &sample).await?;
    terms = confirm_terms(db, &topic, terms, &sample).await?;
    let mut term_touched_indices = std::collections::HashSet::new();
    let mut segments: Vec<CorrectionSegment> = rows
        .iter()
        .enumerate()
        .map(|(idx, row)| {
            let replaced = apply_terms(&row.text, &terms);
            if replaced.trim() != row.text.trim() {
                term_touched_indices.insert(idx);
            }
            CorrectionSegment {
                start_ms: row.start_ms,
                end_ms: row.end_ms,
                text: replaced,
            }
        })
        .collect();
    let pass1_doubts = load_unresolved_doubt_indices(db, video_id).await;
    let glossary = glossary_line(&terms);
    progress(0.35, "复查字幕：加强连贯性");
    strengthen_coherence(
        provider,
        model,
        video_id,
        &topic,
        &glossary,
        &mut segments,
        pass1_doubts.as_deref(),
        &term_touched_indices,
        progress,
    )
    .await?;
    let replacement_count = rows
        .iter()
        .zip(&segments)
        .filter(|(row, segment)| row.text.trim() != segment.text.trim())
        .count();
    overwrite_transcript_texts_if_unchanged(db, video_id, &rows, &segments).await?;
    let terms_json = serde_json::to_string(&terms)?;
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO transcript_reviews(video_id,topic,content_type,terms_json,replacement_count,created_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET
           topic=excluded.topic,
           content_type=excluded.content_type,
           terms_json=excluded.terms_json,
           replacement_count=excluded.replacement_count,
           created_at=excluded.created_at",
    )
    .bind(video_id)
    .bind(&topic.topic)
    .bind(&topic.content_type)
    .bind(&terms_json)
    .bind(replacement_count as i64)
    .bind(now)
    .execute(&db.pool)
    .await?;
    progress(1.0, "复查字幕完成");
    Ok(TranscriptReview {
        video_id: video_id.to_string(),
        topic: topic.topic,
        content_type: topic.content_type,
        term_count: terms.iter().filter(|term| !term.canonical.is_empty()).count(),
        replacement_count,
    })
}

#[tauri::command]
pub async fn cmd_review_transcript(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<TranscriptReview> {
    let (provider, model) = crate::commands::ai::provider_for_db(
        &state.db,
        crate::llm::profiles::AiTask::Correction,
    )
    .await?
    .ok_or_else(|| AppError::Config("请先在设置里保存大模型 API Key".into()))?;
    review_transcript(&state.db, &provider, &model, &video_id, &|_, _| {}).await
}

#[tauri::command]
pub async fn cmd_get_transcript_review(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<TranscriptReview>> {
    let row: Option<(String, String, String, i64)> = sqlx::query_as(
        "SELECT topic, content_type, terms_json, replacement_count
         FROM transcript_reviews WHERE video_id=?",
    )
    .bind(&video_id)
    .fetch_optional(&state.db.pool)
    .await?;
    Ok(row.map(|(topic, content_type, terms_json, replacement_count)| {
        let term_count = serde_json::from_str::<Vec<TermDraft>>(&terms_json)
            .map(|terms| terms.len())
            .unwrap_or(0);
        TranscriptReview {
            video_id,
            topic,
            content_type,
            term_count,
            replacement_count: replacement_count.max(0) as usize,
        }
    }))
}

async fn load_slide_ocr_summary(db: &Db, video_id: &str) -> String {
    let slides: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT ocr_text FROM slides WHERE video_id=? ORDER BY page_no, start_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();
    let mut seen: Vec<String> = Vec::new();
    for ocr in slides.into_iter().flatten() {
        let fresh = crate::pipeline::ai::new_slide_lines(&seen, &ocr);
        seen.extend(fresh);
        if seen.len() >= 24 {
            break;
        }
    }
    seen.into_iter().take(24).collect::<Vec<_>>().join(" / ")
}

fn sample_transcript(rows: &[TranscriptSegment]) -> String {
    let usable: Vec<&str> = rows
        .iter()
        .map(|row| row.text.trim())
        .filter(|text| !text.is_empty())
        .collect();
    if usable.len() <= SAMPLE_LINES {
        return usable.join("\n");
    }
    let step = usable.len() as f64 / SAMPLE_LINES as f64;
    (0..SAMPLE_LINES)
        .map(|index| usable[(index as f64 * step) as usize])
        .collect::<Vec<_>>()
        .join("\n")
}

fn sample_transcript_with_slides(rows: &[TranscriptSegment], slide_ocr: &str) -> String {
    let base = sample_transcript(rows);
    if slide_ocr.trim().is_empty() {
        base
    } else {
        format!("(板书关键词) {}\n{}", slide_ocr.trim(), base)
    }
}

async fn identify_topic(
    provider: &Provider,
    model: &str,
    video_id: &str,
    sample: &str,
) -> AppResult<TopicDraft> {
    let req = transcript_topic_request(model, sample);
    let content = provider.complete(&req).await?.content;
    crate::dev_log::record("transcript_review", video_id, sample, &content, "主题");
    let mut topic: TopicDraft = parse_object(&content)?;
    topic.topic = topic.topic.trim().chars().take(24).collect();
    topic.content_type = topic.content_type.trim().chars().take(8).collect();
    if topic.topic.is_empty() || topic.content_type.is_empty() {
        return Err(AppError::Pipeline("没有识别出字幕的主题或类型".into()));
    }
    Ok(topic)
}

async fn extract_terms(
    provider: &Provider,
    model: &str,
    video_id: &str,
    topic: &TopicDraft,
    sample: &str,
) -> AppResult<Vec<TermDraft>> {
    let req = transcript_terms_request(model, &topic.topic, &topic.content_type, sample);
    let content = provider.complete(&req).await?.content;
    crate::dev_log::record("transcript_review", video_id, sample, &content, "专业词");
    let text = strip_code_fence(&content);
    let Some(start) = text.find('[') else {
        return Ok(Vec::new());
    };
    let Some(end) = text.rfind(']') else {
        return Ok(Vec::new());
    };
    let parsed: Vec<TermDraft> = serde_json::from_str(&text[start..=end]).unwrap_or_default();
    Ok(parsed
        .into_iter()
        .filter_map(|term| {
            let canonical = term.canonical.trim().to_string();
            if canonical.chars().count() < 2 {
                return None;
            }
            let aliases = term
                .aliases
                .into_iter()
                .map(|alias| alias.trim().to_string())
                .filter(|alias| alias_is_safe(&canonical, alias))
                .collect::<Vec<_>>();
            Some(TermDraft { canonical, aliases })
        })
        .take(40)
        .collect())
}

async fn confirm_terms(
    db: &Db,
    topic: &TopicDraft,
    mut terms: Vec<TermDraft>,
    sample: &str,
) -> AppResult<Vec<TermDraft>> {
    let config = match jev::load_config(db).await {
        Ok(config) => config,
        Err(AppError::Config(_)) => {
            tracing::warn!("未配置 JEV，跳过专业词替换");
            for term in &mut terms {
                term.aliases.clear();
            }
            return Ok(terms);
        }
        Err(error) => return Err(error),
    };
    judge_aliases(&config, topic, terms, sample).await
}

async fn judge_aliases(
    config: &JevConfig,
    topic: &TopicDraft,
    mut terms: Vec<TermDraft>,
    sample: &str,
) -> AppResult<Vec<TermDraft>> {
    let pending: Vec<(usize, String)> = terms
        .iter()
        .enumerate()
        .flat_map(|(index, term)| {
            term.aliases
                .iter()
                .cloned()
                .map(move |alias| (index, alias))
        })
        .collect();
    for term in &mut terms {
        term.aliases.clear();
    }
    let sample_head: String = sample.chars().take(1800).collect();
    let state = format!(
        "主题：{}\n类型：{}\n字幕抽样：\n{sample_head}",
        topic.topic, topic.content_type
    );
    for chunk in pending.chunks(15) {
        let mut questions = serde_json::Map::new();
        for (offset, (term_index, alias)) in chunk.iter().enumerate() {
            let canonical = &terms[*term_index].canonical;
            questions.insert(
                format!("a{offset}"),
                json!({
                    "type": "choice",
                    "instructions": {
                        "canonical": canonical,
                        "alias": alias,
                        "question": "在这节课里，`alias` 是不是 `canonical` 的听写错误，应该改成 `canonical`？"
                    },
                    "criteria": {
                        "replace": "alias 是同一个专业词的错字、同音或近音误识，改成 canonical 不会把另一个词改坏",
                        "keep": "alias 可能是另一个词，或者不能确定，保持原样"
                    }
                }),
            );
        }
        let response = jev::evaluate(config, &state, Value::Object(questions)).await?;
        let Some(answers) = response.get("answers").and_then(Value::as_object) else {
            continue;
        };
        for (offset, (term_index, alias)) in chunk.iter().enumerate() {
            let Some(answer) = answers.get(&format!("a{offset}")) else {
                continue;
            };
            let choice = answer.get("choice").and_then(Value::as_str).unwrap_or("");
            let probability = answer
                .get("probabilities")
                .and_then(|item| item.get(choice))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            if choice == "replace" && probability >= TERM_PROBABILITY {
                terms[*term_index].aliases.push(alias.clone());
            }
        }
    }
    Ok(terms)
}

fn glossary_line(terms: &[TermDraft]) -> String {
    if terms.is_empty() {
        return "（没有额外专业词）".into();
    }
    terms
        .iter()
        .map(|term| {
            if term.aliases.is_empty() {
                term.canonical.clone()
            } else {
                format!(
                    "{}（不要写成 {}）",
                    term.canonical,
                    term.aliases.join("、")
                )
            }
        })
        .collect::<Vec<_>>()
        .join("；")
}

fn apply_terms(text: &str, terms: &[TermDraft]) -> String {
    let mut pairs = Vec::new();
    for term in terms {
        for alias in &term.aliases {
            if alias_is_safe(&term.canonical, alias) {
                pairs.push((alias.clone(), term.canonical.clone()));
            }
        }
    }
    pairs.sort_by_key(|(alias, _)| std::cmp::Reverse(alias.chars().count()));
    let mut out = text.to_string();
    for (alias, canonical) in pairs {
        if out.contains(&alias) {
            out = out.replace(&alias, &canonical);
        }
    }
    out
}

fn alias_is_safe(canonical: &str, alias: &str) -> bool {
    let alias = alias.trim();
    alias.chars().count() >= 2 && alias != canonical && !canonical.contains(alias)
}

/// 判断某个 40 段批次是否需要发起第二遍 LLM 连贯性复核（§5.3）：
/// - 若尚未记录第一遍纠错存疑清单（`pass1_doubts == None`），全量复核以保兼容；
/// - 若已有第一遍纠错记录，仅当该批含 `unresolved` 存疑分段、术语替换命中、或跨批首尾存在残句/未闭合公式时才发请求。
fn batch_needs_second_pass(
    batch_index: usize,
    batch: &[CorrectionSegment],
    pass1_doubts: Option<&[usize]>,
    term_touched_indices: &std::collections::HashSet<usize>,
) -> bool {
    let Some(doubts) = pass1_doubts else {
        return true;
    };
    let start_global = batch_index * COHERENCE_BATCH;
    let end_global = start_global + batch.len();
    for global_idx in start_global..end_global {
        if doubts.binary_search(&global_idx).is_ok() || term_touched_indices.contains(&global_idx) {
            return true;
        }
    }
    let has_boundary_fragment = |seg: &CorrectionSegment| {
        let t = seg.text.trim();
        t.ends_with('、')
            || t.ends_with("因为")
            || t.ends_with("所以")
            || t.ends_with("如果")
            || t.ends_with("而且")
            || t.matches("\\(").count() != t.matches("\\)").count()
            || t.matches("\\[").count() != t.matches("\\]").count()
    };
    batch.first().is_some_and(has_boundary_fragment)
        || batch.last().is_some_and(has_boundary_fragment)
}

async fn strengthen_coherence(
    provider: &Provider,
    model: &str,
    video_id: &str,
    topic: &TopicDraft,
    glossary: &str,
    segments: &mut [CorrectionSegment],
    pass1_doubts: Option<&[usize]>,
    term_touched_indices: &std::collections::HashSet<usize>,
    progress: &(dyn Fn(f64, &str) + Send + Sync),
) -> AppResult<()> {
    use futures_util::stream::StreamExt;

    let owned_batches: Vec<(usize, Vec<CorrectionSegment>, bool)> = segments
        .chunks(COHERENCE_BATCH)
        .enumerate()
        .map(|(index, chunk)| {
            let needs_llm =
                batch_needs_second_pass(index, chunk, pass1_doubts, term_touched_indices);
            (index, chunk.to_vec(), needs_llm)
        })
        .collect();
    let batches = owned_batches.len().max(1);
    let concurrency = crate::scheduler::DIGEST_AND_REVIEW_CONCURRENCY;

    let mut stream = futures_util::stream::iter(owned_batches)
        .map(|(index, mut batch, needs_llm)| async move {
            if !needs_llm {
                return Ok::<(usize, Vec<CorrectionSegment>), AppError>((index, batch));
            }
            let items: Vec<serde_json::Value> = batch
                .iter()
                .enumerate()
                .map(|(id, segment)| serde_json::json!({ "id": id, "text": segment.text }))
                .collect();
            let batch_json = match serde_json::to_string(&items) {
                Ok(json) => json,
                Err(error) => return Err(AppError::from(error)),
            };
            let req = transcript_coherence_request(
                model,
                &topic.topic,
                &topic.content_type,
                glossary,
                &batch_json,
            );
            let _permit = crate::scheduler::ResourceScheduler::global()
                .acquire_background_llm(model)
                .await;
            match provider.complete(&req).await {
                Ok(resp) => {
                    crate::dev_log::record(
                        "transcript_review",
                        video_id,
                        &batch_json,
                        &resp.content,
                        "连贯性",
                    );
                    if let Ok(fixed) = parse_corrections(&batch, &resp.content) {
                        batch = fixed;
                    }
                }
                Err(error) => {
                    tracing::warn!("字幕连贯性复查这一批失败，保留原文: {error}");
                }
            }
            Ok::<(usize, Vec<CorrectionSegment>), AppError>((index, batch))
        })
        .buffered(concurrency);

    let mut completed = 0usize;
    let mut updated_batches: Vec<(usize, Vec<CorrectionSegment>)> = Vec::with_capacity(batches);
    while let Some(res) = stream.next().await {
        let (index, batch) = res?;
        completed += 1;
        progress(
            0.35 + 0.6 * (completed as f64 / batches as f64),
            &format!("复查连贯性 {completed}/{batches}"),
        );
        updated_batches.push((index, batch));
    }
    updated_batches.sort_by_key(|(index, _)| *index);
    for ((_, fixed), dest) in updated_batches
        .into_iter()
        .zip(segments.chunks_mut(COHERENCE_BATCH))
    {
        dest.clone_from_slice(&fixed);
    }
    Ok(())
}

fn parse_object<T: for<'de> Deserialize<'de>>(raw: &str) -> AppResult<T> {
    let text = strip_code_fence(raw);
    let start = text
        .find('{')
        .ok_or_else(|| AppError::Pipeline("复查结果不是 JSON 对象".into()))?;
    let end = text
        .rfind('}')
        .ok_or_else(|| AppError::Pipeline("复查结果不是 JSON 对象".into()))?;
    Ok(serde_json::from_str(&text[start..=end])?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_a_distinct_wrong_spelling() {
        let terms = vec![TermDraft {
            canonical: "紫微斗数".into(),
            aliases: vec!["紫薇斗数".into()],
        }];
        assert_eq!(apply_terms("这节讲紫薇斗数", &terms), "这节讲紫微斗数");
    }

    #[test]
    fn skips_an_alias_that_is_part_of_the_canonical_term() {
        let terms = vec![TermDraft {
            canonical: "十天干".into(),
            aliases: vec!["天干".into(), "干".into()],
        }];
        assert_eq!(apply_terms("十天干", &terms), "十天干");
    }

    #[test]
    fn selective_second_pass_skips_clean_batch_and_runs_doubt_or_term_batch() {
        let batch = vec![
            CorrectionSegment {
                start_ms: 0,
                end_ms: 1000,
                text: "第一句完整通顺".into(),
            },
            CorrectionSegment {
                start_ms: 1000,
                end_ms: 2000,
                text: "第二句也完整通顺".into(),
            },
        ];
        let empty_terms = std::collections::HashSet::new();
        assert!(
            !batch_needs_second_pass(0, &batch, Some(&[]), &empty_terms),
            "无存疑且无术语替换的干净批次应跳过第二遍全量重发"
        );
        assert!(
            batch_needs_second_pass(0, &batch, Some(&[1]), &empty_terms),
            "含第一遍存疑项的批次必须进入第二遍复核"
        );
        let mut touched = std::collections::HashSet::new();
        touched.insert(0);
        assert!(
            batch_needs_second_pass(0, &batch, Some(&[]), &touched),
            "命中专业词替换的批次必须进入第二遍复核"
        );
    }
}
