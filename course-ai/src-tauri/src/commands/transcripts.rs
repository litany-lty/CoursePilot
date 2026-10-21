use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::AppResult;
use crate::pipeline::asr::StoredSegment;
use serde::Serialize;
use sqlx::FromRow;
use tauri::{AppHandle, Emitter, State};

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct TranscriptSegment {
    pub id: i64,
    pub video_id: String,
    pub segment_idx: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SentenceOptimizeResult {
    pub before_count: usize,
    pub after_count: usize,
    pub added_count: usize,
}

const STRONG_CLAUSE_STARTERS: &[&str] = &[
    "然后再来",
    "再来的就是",
    "再来就是",
    "再来呢",
    "第一个单元",
    "第二个单元",
    "第三个单元",
    "第四个单元",
    "第一点",
    "第二点",
    "第三点",
    "第四点",
    "首先就是",
    "首先呢",
    "接下来",
    "紧接着",
    "也就是说",
    "换句话说",
    "简单来说",
    "总的来说",
    "就是说",
    "我之前一直",
    "我们先来",
    "我们简称",
    "这一定要",
    "这个要自己",
    "这是我们今天",
    "那河图洛书",
    "那我们就要",
    "那我这一块",
    "那其实它",
    "那象也就是",
];

const SPOKEN_CLAUSE_STARTERS: &[&str] = &[
    "那我",
    "那我们",
    "那其实",
    "那这个",
    "那这里",
    "那如果",
    "那接下",
    "那再来",
    "那象",
    "那它",
    "那在",
    "那大家",
    "那各位",
    "那为什么",
    "那怎么",
    "那刚才",
    "我们先",
    "我之前",
    "我们来看",
    "我们再看",
    "我们前面",
    "我们刚刚",
    "我们刚才",
    "我们今天",
    "我们现在",
    "这是我们",
    "这个要",
    "这个就是",
    "这就是",
    "这一点",
    "大家应该",
    "大家看",
    "大家注意",
    "大家知道",
    "第一个是",
    "第二个是",
    "第三个是",
    "第四个是",
    "所以说",
    "所以呢",
    "因为呢",
    "但是呢",
    "其实呢",
    "比如说",
    "举个例子",
];

const LONG_CLAUSE_CONNECTORS: &[&str] = &[
    "那么", "所以", "因为", "但是", "如果", "而且", "不过", "其实", "然后", "同时", "就是",
];

fn clean_clause_piece(piece: &str) -> String {
    piece
        .trim_matches(|c: char| c.is_whitespace() || matches!(c, '，' | ',' | '、'))
        .trim()
        .to_string()
}

/// 将单条过长或粘连的多句文稿切分为「一句一行」的短句列表（保持 LaTeX 公式定界符完整）。
pub fn split_text_into_sentences(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let chars: Vec<(usize, char)> = trimmed.char_indices().collect();
    let n = chars.len();
    if n <= 22 && !trimmed.contains(['。', '！', '？', '；', '\n']) {
        return vec![trimmed.to_string()];
    }

    let byte_at = |char_idx: usize| -> usize {
        if char_idx >= n {
            trimmed.len()
        } else {
            chars[char_idx].0
        }
    };

    let mut out: Vec<String> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut in_math = false;

    while i < n {
        let rest_from_i = &trimmed[byte_at(i)..];
        if rest_from_i.starts_with("\\(") || rest_from_i.starts_with("\\[") {
            in_math = true;
            i += 2;
            continue;
        }
        if rest_from_i.starts_with("\\)") || rest_from_i.starts_with("\\]") {
            in_math = false;
            i += 2;
            continue;
        }
        if rest_from_i.starts_with("$$") {
            in_math = !in_math;
            i += 2;
            continue;
        }
        if in_math {
            i += 1;
            continue;
        }

        let ch = chars[i].1;
        let clause_len = i + 1 - start;
        let rem_after = n.saturating_sub(i + 1);

        // 1. 句末强标点切分
        if matches!(ch, '。' | '！' | '？' | '；' | '!' | '?' | ';' | '\n')
            && clause_len >= 4
            && rem_after >= 4
        {
            let piece = clean_clause_piece(&trimmed[byte_at(start)..byte_at(i + 1)]);
            if !piece.is_empty() {
                out.push(piece);
            }
            start = i + 1;
            i += 1;
            continue;
        }

        // 2. 逗号在已积累足够字数时切分（避免在 1,000 数字中间切开）
        if matches!(ch, '，' | ',') && clause_len >= 12 && rem_after >= 6 {
            let is_numeric_comma = ch == ','
                && i > 0
                && i + 1 < n
                && chars[i - 1].1.is_ascii_digit()
                && chars[i + 1].1.is_ascii_digit();
            if !is_numeric_comma {
                let piece = clean_clause_piece(&trimmed[byte_at(start)..byte_at(i)]);
                if !piece.is_empty() {
                    out.push(piece);
                }
                start = i + 1;
                i += 1;
                continue;
            }
        }

        // 3. 口语断句尾词（如「了吧」「没关系」「哦就是」等）后切分
        let cur_slice = &trimmed[byte_at(start)..byte_at(i + 1)];
        let rest_after = &trimmed[byte_at(i + 1)..];
        if clause_len >= 9 && rem_after >= 6 {
            let ends_with_modal = [
                "了吧", "了对吧", "了是吧", "了哦", "了哈", "了呢", "了嘛", "对不对", "是不是",
                "好不好",
            ]
            .iter()
            .any(|suffix| cur_slice.ends_with(suffix));
            let ends_with_meiguanxi = cur_slice.ends_with("没关系")
                && ["我们", "那", "先", "哦", "好", "这", "大"]
                    .iter()
                    .any(|p| rest_after.starts_with(p));
            let ends_with_pause_particle = matches!(ch, '哦' | '呃' | '嗯' | '哈')
                && [
                    "就是", "那", "我们", "好", "这", "先", "所以", "然后", "再来", "第一",
                    "第二",
                ]
                .iter()
                .any(|p| rest_after.starts_with(p));

            if ends_with_modal || ends_with_meiguanxi || ends_with_pause_particle {
                let piece = clean_clause_piece(cur_slice);
                if !piece.is_empty() {
                    out.push(piece);
                }
                start = i + 1;
                i += 1;
                continue;
            }
        }

        // 4. 口语起句连接词前切分
        let clause_before = i.saturating_sub(start);
        let rem_here = n.saturating_sub(i);
        if clause_before >= 6
            && rem_here >= 6
            && STRONG_CLAUSE_STARTERS
                .iter()
                .any(|starter| rest_from_i.starts_with(starter))
        {
            let piece = clean_clause_piece(&trimmed[byte_at(start)..byte_at(i)]);
            if !piece.is_empty() {
                out.push(piece);
            }
            start = i;
            i += 1;
            continue;
        }

        if clause_before >= 11
            && rem_here >= 7
            && SPOKEN_CLAUSE_STARTERS
                .iter()
                .any(|starter| rest_from_i.starts_with(starter))
        {
            let piece = clean_clause_piece(&trimmed[byte_at(start)..byte_at(i)]);
            if !piece.is_empty() {
                out.push(piece);
            }
            start = i;
            i += 1;
            continue;
        }

        if clause_before >= 22
            && rem_here >= 8
            && LONG_CLAUSE_CONNECTORS
                .iter()
                .any(|conn| rest_from_i.starts_with(conn))
        {
            let piece = clean_clause_piece(&trimmed[byte_at(start)..byte_at(i)]);
            if !piece.is_empty() {
                out.push(piece);
            }
            start = i;
            i += 1;
            continue;
        }

        // 5. 兜底超长句切分：超过 32 字且遇到自然助词「的/了/呢/嘛/吧」时断开
        if clause_len >= 30
            && rem_after >= 8
            && matches!(ch, '的' | '了' | '呢' | '嘛' | '吧' | '啊')
        {
            let piece = clean_clause_piece(cur_slice);
            if !piece.is_empty() {
                out.push(piece);
            }
            start = i + 1;
            i += 1;
            continue;
        }

        i += 1;
    }

    if start < n {
        let tail = clean_clause_piece(&trimmed[byte_at(start)..]);
        if !tail.is_empty() {
            out.push(tail);
        }
    }

    if out.is_empty() {
        vec![trimmed.to_string()]
    } else {
        out
    }
}

/// 将 `StoredSegment` 列表按「一句一行」规则切分，并按字数比例平滑分配 `start_ms` / `end_ms`。
pub fn split_stored_segments(segs: &[StoredSegment]) -> Vec<StoredSegment> {
    let mut out = Vec::with_capacity(segs.len());
    for seg in segs {
        let parts = split_text_into_sentences(&seg.text);
        if parts.len() <= 1 {
            out.push(StoredSegment {
                start_ms: seg.start_ms,
                end_ms: seg.end_ms,
                text: parts
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| seg.text.trim().to_string()),
                words_json: seg.words_json.clone(),
            });
            continue;
        }
        let char_counts: Vec<usize> = parts.iter().map(|p| p.chars().count().max(1)).collect();
        let total_chars = char_counts.iter().sum::<usize>().max(1) as i64;
        let total_dur = (seg.end_ms - seg.start_ms).max(parts.len() as i64);
        let mut cum_chars = 0i64;
        for (idx, (part_text, count)) in parts.into_iter().zip(char_counts).enumerate() {
            let next_cum = cum_chars + count as i64;
            let part_start = seg.start_ms + (total_dur * cum_chars) / total_chars;
            let part_end = if idx + 1 == total_chars as usize || next_cum == total_chars {
                seg.end_ms
            } else {
                (seg.start_ms + (total_dur * next_cum) / total_chars).max(part_start + 1)
            };
            cum_chars = next_cum;
            out.push(StoredSegment {
                start_ms: part_start,
                end_ms: part_end.max(part_start + 1),
                text: part_text,
                words_json: "[]".into(),
            });
        }
    }
    out
}

pub async fn list_segments(db: &Db, video_id: &str) -> AppResult<Vec<TranscriptSegment>> {
    Ok(sqlx::query_as(
        "SELECT id,video_id,segment_idx,start_ms,end_ms,text
         FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 对指定视频的文稿执行「分句优化」（一句一行），同步更新备份与快筛重点/无用标记。
pub async fn optimize_video_transcript_sentences(
    db: &Db,
    video_id: &str,
) -> AppResult<SentenceOptimizeResult> {
    let rows: Vec<(i64, i64, String, String)> = sqlx::query_as(
        "SELECT start_ms, end_ms, text, COALESCE(words_json, '[]')
         FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;

    let before_count = rows.len();
    if before_count == 0 {
        return Ok(SentenceOptimizeResult {
            before_count: 0,
            after_count: 0,
            added_count: 0,
        });
    }

    let current_stored: Vec<StoredSegment> = rows
        .into_iter()
        .map(|(start_ms, end_ms, text, words_json)| StoredSegment {
            start_ms,
            end_ms,
            text,
            words_json,
        })
        .collect();
    let split = split_stored_segments(&current_stored);
    let after_count = split.len();
    let added_count = after_count.saturating_sub(before_count);

    let changed = after_count != before_count
        || split
            .iter()
            .zip(&current_stored)
            .any(|(a, b)| a.text != b.text || a.start_ms != b.start_ms || a.end_ms != b.end_ms);

    if changed {
        let _ = sqlx::query("DELETE FROM transcript_backups WHERE video_id = ?")
            .bind(video_id)
            .execute(&db.pool)
            .await;
        crate::pipeline::asr::store_segments_with_backup(db, video_id, "raw_asr", &split)
            .await?;
        let _ = sqlx::query("DELETE FROM search_index_meta WHERE video_id = ?")
            .bind(video_id)
            .execute(&db.pool)
            .await;
        let _ = crate::commands::playback_marks::generate_playback_marks_fast(db, video_id).await;
    }

    Ok(SentenceOptimizeResult {
        before_count,
        after_count,
        added_count,
    })
}

/// 启动维护任务：自动将历史视频中尚未按单句切分的大段粘连文稿切分为「一句一行」。
pub async fn backfill_unsplit_transcripts(db: &Db) -> AppResult<usize> {
    let video_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT video_id FROM transcripts WHERE LENGTH(text) > 28",
    )
    .fetch_all(&db.pool)
    .await?;

    let mut updated_videos = 0usize;
    for video_id in video_ids {
        if let Ok(res) = optimize_video_transcript_sentences(db, &video_id).await {
            if res.added_count > 0 {
                updated_videos += 1;
            }
        }
    }
    Ok(updated_videos)
}

#[tauri::command]
pub async fn cmd_list_transcripts(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<TranscriptSegment>> {
    list_segments(&state.db, &video_id).await
}

#[tauri::command]
pub async fn cmd_optimize_transcript_sentences(
    app: AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<SentenceOptimizeResult> {
    let result = optimize_video_transcript_sentences(&state.db, &video_id).await?;
    if result.added_count > 0 {
        let _ = app.emit("playback-marks:updated", &video_id);
    }
    Ok(result)
}

/// 人工纠正某条字幕的文本（ASR 难免有错）。改动直接落库，
/// 后续生成的笔记/章节/摘要都会用到更正后的文稿。
#[tauri::command]
pub async fn cmd_update_transcript(
    state: State<'_, AppState>,
    segment_id: i64,
    text: String,
) -> AppResult<()> {
    sqlx::query("UPDATE transcripts SET text=? WHERE id=?")
        .bind(text.trim())
        .bind(segment_id)
        .execute(&state.db.pool)
        .await?;
    let _ = sqlx::query(
        "DELETE FROM search_index_meta WHERE video_id = (SELECT video_id FROM transcripts WHERE id = ?)",
    )
    .bind(segment_id)
    .execute(&state.db.pool)
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_long_unpunctuated_lecture_paragraph_into_single_sentences() {
        let raw = "那我这一块里面特别用黄色标注的就是很重要的部分就是说阴阳的概念我之前一直强调我们的课程从头到尾其实核心就是阴阳这一定要记得再来的就是四象";
        let sentences = split_text_into_sentences(raw);
        assert_eq!(
            sentences,
            vec![
                "那我这一块里面特别用黄色标注的就是很重要的部分",
                "就是说阴阳的概念",
                "我之前一直强调我们的课程从头到尾其实核心就是阴阳",
                "这一定要记得",
                "再来的就是四象",
            ]
        );
    }

    #[test]
    fn keeps_short_single_sentence_untouched() {
        let raw = "讲解第一部分";
        assert_eq!(split_text_into_sentences(raw), vec!["讲解第一部分"]);
    }
}
