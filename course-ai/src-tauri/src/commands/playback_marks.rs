use crate::commands::ai::provider_for_db;
use crate::commands::courses::AppState;
use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::jev::{self, JevConfig};
use crate::llm::profiles::AiTask;
use crate::llm::{ChatMessage, ChatRequest};
use crate::pipeline::ai::strip_code_fence;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use tauri::State;

const CHUNK_LINES: usize = 40;
/// 只有 JEV 把该类别的概率抬到这个值以上，才记成无用或重点（提高置信度，避免正常过渡句被误判）。
const MARK_PROBABILITY: f64 = 0.72;
const MERGE_GAP_MS: i64 = 2_500;
const CLUSTER_BRIDGE_GAP_MS: i64 = 6_500;
pub const MIN_FILLER_DURATION_MS: i64 = 2_400;
pub const MACRO_MIN_FILLER_DURATION_MS: i64 = 8_000;
const MIN_KEY_WINDOW_MS: i64 = 5_000;
const MAX_KEY_WINDOW_MS: i64 = 8_000;
const KEY_LOOKAHEAD_MS: i64 = 22_000;

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct PlaybackMark {
    pub id: i64,
    pub video_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DraftMark {
    start_ms: i64,
    end_ms: i64,
    kind: String,
    label: String,
}

#[derive(Debug, Deserialize)]
struct ModelMark {
    kind: String,
    start_ms: i64,
    end_ms: i64,
    #[serde(default)]
    label: String,
}

const MIN_KEY_MARK_GAP_MS: i64 = 60_000;
const MAX_KEY_MARKS: usize = 8;

/// 全片通用强无用特征词（设备调试、画面确认、直播互动催促、签到等待、明确闲聊）。
const STRONG_FILLER_CUES: &[&str] = &[
    "能听到吗",
    "听得见吗",
    "听得到吗",
    "聽得到嗎",
    "聽得見嗎",
    "声音可以吗",
    "聲音可以嗎",
    "声音ok吗",
    "测试一下",
    "试一下麦",
    "喂喂",
    "先签到",
    "先簽到",
    "看得到我的ppt",
    "有看到我的ppt",
    "看到我的ppt",
    "看得到ppt",
    "有看到ppt",
    "有看到那个ppt",
    "看到那个ppt",
    "有看到我的画面",
    "有看到我的畫面",
    "看得到我的画面",
    "有看到那个画面",
    "有看到我的那个画面",
    "帮我扣个",
    "幫我扣個",
    "帮我扣1",
    "帮我扣一",
    "扣个1",
    "扣个一",
    "帮我call",
    "幫我call",
    "call个一",
    "帮我打个",
    "幫我打個",
    "打个三好不好",
    "打个3好不好",
    "打个三让我看一下",
    "按加一",
    "我现在看不太到",
    "看不到你们互动",
    "看不到你們互動",
    "看不到大家的互动",
    "看不到大家的互動",
    "有同学说看不到",
    "有同學說看不到",
    "退出去再进来",
    "退出去再進來",
    "再等30秒",
    "再等个三十秒",
    "再等三十秒",
    "再等一分钟",
    "再等个一分钟",
    "等一下就要开始讲",
    "等一下就开始正式上课",
    "同学陆续进来",
    "同學陸續進來",
    "同学都进来了",
    "80多个了",
    "将近100个同学",
    "看一下现在在线学员",
    "在线上的同学",
    "在線上的同學",
    "题外话",
    "題外話",
    "闲聊",
    "閒聊",
    "顺便聊",
    "順便聊",
    "听懂了吗",
    "聽懂了嗎",
    "听懂吗各位",
    "聽懂嗎各位",
    "听懂吗",
    "聽懂嗎",
    "听懂的同学",
    "聽懂的同學",
    "听明白了吗",
    "聽明白了嗎",
    "听明白没",
    "聽明白沒",
    "听透了吗",
    "聽透了嗎",
    "信通了没",
    "信通了沒",
    "有听懂吗",
    "有聽懂嗎",
    "能听懂吗",
    "能聽懂嗎",
    "跟得上吗",
    "跟得上嗎",
    "清楚了吗",
    "清楚了嗎",
    "明白了吗",
    "明白了嗎",
    "今天差不多就到这",
    "今天的课就到这里",
    "今天课程就到这里",
    "今天课就到这边",
    "今天就先讲到这",
];

/// 开场窗口（前 120s）内的问候、点名寒暄特征词。
const OPENING_FILLER_CUES: &[&str] = &[
    "哈喽",
    "哈囉",
    "hello",
    "同学们好",
    "同學們好",
    "同学好",
    "同學好",
    "大家好",
    "大家晚上好",
    "晚上好",
    "早上好",
    "下午好",
    "又见面了",
    "又見面了",
    "欢迎大家",
    "歡迎大家",
    "我应该念对了吧",
    "我應該念對了吧",
    "给我反馈说我念对了",
    "給我反饋說我念對了",
    "是这样念吗",
    "是這樣念嗎",
    "有看到吗",
    "有看到嗎",
    "看得到吗",
    "看得到嗎",
    "有看到我的",
    "画面吗",
    "畫面嗎",
    "太开心了",
    "太開心了",
    "现在有几个",
    "将近100个同学",
    "80多个了",
    "大概60位",
    "大概20秒",
    "我们就要开始上课了",
    "我们要开始上课了",
];

/// 结尾窗口（最后 100s）内的下课收尾、群内答疑引导、道别特征词。
const CLOSING_FILLER_CUES: &[&str] = &[
    "今天差不多就到这",
    "今天的课就到这里",
    "今天课程就到这里",
    "今天课就到这边",
    "今天就先讲到这",
    "我们的课程这样子",
    "我們的課程這樣子",
    "今天的课程",
    "今天的課程",
    "那就先这样",
    "那就先這樣",
    "就先这样",
    "就先這樣",
    "就这样子",
    "就這樣子",
    "那就是这样子",
    "有问题的话就在群里",
    "有问题就在群里",
    "如果还有什么问题的话",
    "如果有什么疑问的话",
    "在群里发问",
    "就在群里发问",
    "群里发问",
    "在群里问",
    "我们就群里见",
    "助教会帮大家回答",
    "助教看到会帮大家回答",
    "助教回答大家问题",
    "老师会在群里回答",
    "明天见",
    "明天見",
    "我们明天再见",
    "明天再继续",
    "明天再繼續",
    "下周见",
    "下週見",
    "欢迎答疑课见",
    "歡迎答疑課見",
    "谢谢观看",
    "謝謝觀看",
    "谢谢各位同学",
    "謝謝各位同學",
    "拜拜",
    "大家拜拜",
    "同学拜拜",
    "同學拜拜",
    "再见",
    "再見",
    "晚安",
];

const KEY_CUES: &[&str] = &[
    "重点",
    "重點",
    "核心结论",
    "核心結論",
    "关键公式",
    "關鍵公式",
    "必考",
    "务必记住",
    "務必記住",
    "特别注意",
    "特別注意",
    "核心考点",
    "核心考點",
    "重要结论",
    "重要結論",
    "一定要记住",
    "一定要記住",
    "最重要",
    "唯一要你背",
    "必须背诵",
    "必須背誦",
];

/// 课程实质教学词：一旦句子包含这些教学展开词，不并入寒暄/收尾无用块。
const SUBSTANTIVE_TEACHING_CUES: &[&str] = &[
    "我们要来讲",
    "我們要來講",
    "今天要讲",
    "今天要講",
    "直接来讲",
    "直接來講",
    "今天讲的是",
    "今天講的是",
    "第一个概念",
    "第一個概念",
    "第二个概念",
    "第二個概念",
    "公式一",
    "公式二",
    "定义为",
    "定義為",
    "定理",
    "推演",
    "推导",
    "命盘",
    "命盤",
    "生年四化",
    "来因宫",
    "來因宮",
    "十二宫",
    "十二宮",
    "十二地支",
    "十天干",
    "阴阳",
    "陰陽",
    "四象",
    "五行",
    "河图",
    "河圖",
    "洛书",
    "洛書",
    "本对宫",
    "本對宮",
    "禄权科忌",
    "祿權科忌",
];

#[tauri::command]
pub async fn cmd_list_playback_marks(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<PlaybackMark>> {
    let existing = list_marks(&state.db, &video_id).await?;
    if !existing.is_empty() && !has_legacy_broken_marks(&existing) {
        return Ok(existing);
    }
    // 若该视频已有文稿但尚未生成标记（或存有旧版碎片/重叠标记），自动补齐并落库。
    let segments = list_segments(&state.db, &video_id).await?;
    if segments.is_empty() {
        return Ok(existing);
    }
    generate_playback_marks_fast(&state.db, &video_id).await
}

#[tauri::command]
pub async fn cmd_mark_playback(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<PlaybackMark>> {
    generate_playback_marks(&state.db, &video_id, true).await
}

/// 判断已落库的标记是否存在旧版异常（如不足 8 秒的零碎微无用段、旧版过短重点段、或无用段与重点段重叠）。
fn has_legacy_broken_marks(marks: &[PlaybackMark]) -> bool {
    let fillers: Vec<&PlaybackMark> = marks.iter().filter(|m| m.kind == "filler").collect();
    let keys: Vec<&PlaybackMark> = marks.iter().filter(|m| m.kind == "key").collect();
    let min_filler_ms = if marks.len() >= 5 {
        MACRO_MIN_FILLER_DURATION_MS
    } else {
        MIN_FILLER_DURATION_MS
    };
    if fillers
        .iter()
        .any(|f| f.end_ms - f.start_ms < min_filler_ms)
    {
        return true;
    }
    if keys.iter().any(|k| {
        let dur = k.end_ms - k.start_ms;
        if dur >= MIN_KEY_WINDOW_MS {
            return false;
        }
        let blocked_by_filler = fillers
            .iter()
            .any(|f| f.start_ms >= k.start_ms && f.start_ms <= k.start_ms + MIN_KEY_WINDOW_MS);
        !blocked_by_filler || dur < 2_000
    }) {
        return true;
    }
    if fillers.len() > 80 {
        return true;
    }
    for f in &fillers {
        if keys
            .iter()
            .any(|k| f.start_ms < k.end_ms && k.start_ms < f.end_ms)
        {
            return true;
        }
    }
    false
}

/// 快速生成并落库播放标记（纯本地结构化启发式 + 摘要/章节重点对齐，耗时 < 10ms）。
/// 适用于：ASR 刚完成时的首轮标记、章节/摘要更新后的同步刷新、以及历史已处理视频的自动补齐。
pub async fn generate_playback_marks_fast(
    db: &Db,
    video_id: &str,
) -> AppResult<Vec<PlaybackMark>> {
    let segments = list_segments(db, video_id).await?;
    if segments.is_empty() {
        return Ok(Vec::new());
    }
    let heuristic = heuristic_drafts(&segments);
    let mut fillers: Vec<DraftMark> = heuristic
        .iter()
        .filter(|d| d.kind == "filler")
        .cloned()
        .collect();
    fillers = merge_marks(fillers);
    fillers = trim_filler_bounds_to_nonempty(&fillers, &segments);

    let mut key_drafts = overview_key_drafts(db, video_id, &segments, &fillers).await?;
    if key_drafts.is_empty() {
        key_drafts = heuristic
            .into_iter()
            .filter(|d| d.kind == "key")
            .collect();
    }
    let drafts = combine_non_overlapping_marks(fillers, key_drafts);
    store_marks(db, video_id, &drafts).await?;
    list_marks(db, video_id).await
}

/// 完整生成并落库播放标记（用于视频预处理流水线 `run_ai_followups` 收尾及手动「标记无用和重点」）。
/// 会结合本地结构化分析、可选 JEV/LLM 段落识别、以及摘要/章节重点对齐。
pub async fn generate_playback_marks(
    db: &Db,
    video_id: &str,
    allow_remote: bool,
) -> AppResult<Vec<PlaybackMark>> {
    let segments = list_segments(db, video_id).await?;
    if segments.is_empty() {
        return Err(AppError::NotFound("还没有文稿，无法标记无用和重点".into()));
    }

    let heuristic = heuristic_drafts(&segments);
    let mut remote_drafts = Vec::new();

    if allow_remote {
        if let Ok(jev) = jev::load_config(db).await {
            let mut jev_ok = true;
            for chunk in segments.chunks(CHUNK_LINES) {
                match classify_chunk(&jev, chunk).await {
                    Ok(chunk_drafts) => remote_drafts.extend(chunk_drafts),
                    Err(error) => {
                        tracing::warn!("JEV 段落分类不可用，回退大模型/启发式标记: {error}");
                        remote_drafts.clear();
                        jev_ok = false;
                        break;
                    }
                }
            }
            if jev_ok && !remote_drafts.is_empty() {
                remote_drafts = filter_jev_false_positives(remote_drafts, &segments);
            }
        }

        if remote_drafts.is_empty() {
            if let Ok(Some((provider, model))) = provider_for_db(db, AiTask::Notes).await {
                match detect_marks_with_llm(&provider, &model, &segments).await {
                    Ok(llm_drafts) => remote_drafts = llm_drafts,
                    Err(error) => {
                        tracing::warn!("LLM 播放标记分析跳过，使用本地结构化标记: {error}");
                    }
                }
            }
        }
    }

    let mut fillers: Vec<DraftMark> = heuristic
        .iter()
        .filter(|d| d.kind == "filler")
        .cloned()
        .chain(remote_drafts.iter().filter(|d| d.kind == "filler").cloned())
        .collect();
    fillers = merge_marks(fillers);
    fillers = trim_filler_bounds_to_nonempty(&fillers, &segments);

    let mut key_drafts = overview_key_drafts(db, video_id, &segments, &fillers).await?;
    if key_drafts.is_empty() {
        let mut fallback_keys: Vec<DraftMark> = remote_drafts
            .into_iter()
            .filter(|d| d.kind == "key")
            .chain(heuristic.into_iter().filter(|d| d.kind == "key"))
            .collect();
        fallback_keys.sort_by_key(|d| (d.start_ms, d.end_ms));
        fallback_keys = thin_key_drafts(fallback_keys);
        if allow_remote && !fallback_keys.is_empty() {
            if let Ok(Some((provider, model))) = provider_for_db(db, AiTask::Notes).await {
                if let Err(error) =
                    label_key_spans(&provider, &model, &segments, &mut fallback_keys).await
                {
                    tracing::warn!("LLM 重点标题失败，保留已有重点标记: {error}");
                }
            }
        }
        key_drafts = fallback_keys;
    }

    let drafts = combine_non_overlapping_marks(fillers, key_drafts);
    store_marks(db, video_id, &drafts).await?;
    list_marks(db, video_id).await
}

/// 启动或后台静默补齐：为所有已有文稿但缺失（或含旧版残缺）`playback_marks` 的视频补齐标记。
pub async fn backfill_missing_playback_marks(db: &Db) -> AppResult<usize> {
    let candidate_ids: Vec<String> = sqlx::query_scalar(
        "SELECT v.id FROM videos v
         WHERE v.deleted_at IS NULL
           AND EXISTS(SELECT 1 FROM transcripts t WHERE t.video_id = v.id)
           AND (
             NOT EXISTS(SELECT 1 FROM playback_marks m WHERE m.video_id = v.id)
             OR EXISTS(
               SELECT 1 FROM playback_marks m
               WHERE m.video_id = v.id AND m.kind = 'filler' AND (m.end_ms - m.start_ms) < 8000
             )
             OR EXISTS(
               SELECT 1 FROM playback_marks m
               WHERE m.video_id = v.id AND m.kind = 'key' AND (m.end_ms - m.start_ms) < 4200
             )
           )",
    )
    .fetch_all(&db.pool)
    .await?;

    let mut updated = 0usize;
    for video_id in candidate_ids {
        if generate_playback_marks_fast(db, &video_id).await.is_ok() {
            updated += 1;
        }
    }
    Ok(updated)
}

fn contains_any_ci(text_lower: &str, cues: &[&str]) -> bool {
    cues.iter().any(|cue| text_lower.contains(cue))
}

/// 判断开场窗口中的点名问候（如「嗨 娜娜好」「林峰姐姐你好」「秦瑶你好」）。
fn is_opening_rollcall_greeting(text: &str) -> bool {
    let trimmed = text.trim();
    let char_count = trimmed.chars().count();
    if char_count == 0 || char_count > 22 {
        return false;
    }
    let lower = trimmed.to_lowercase();
    if contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES) || contains_any_ci(&lower, KEY_CUES) {
        return false;
    }
    if lower.starts_with("嗨") || lower.starts_with("哈喽") || lower.starts_with("哈囉") || lower.starts_with("hello") {
        return true;
    }
    (trimmed.contains("你好")
        || trimmed.ends_with("好")
        || trimmed.ends_with("好啊")
        || trimmed.contains("姐姐好")
        || trimmed.contains("同学好")
        || trimmed.contains("同學好"))
        && char_count <= 16
}

/// 判断整句是否全由纯语气词、口头禅、互动反问构成（如「那么」「是不是，那么，这个」「对吧」「听懂了吗」）。
fn is_pure_discourse_filler(text: &str) -> bool {
    let trimmed = text
        .trim()
        .trim_matches(|c: char| "，。、；：！？,.!? ".contains(c));
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    if contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES) || contains_any_ci(&lower, KEY_CUES) {
        return false;
    }
    let clauses: Vec<&str> = lower
        .split(|c: char| "，。、；：！？,.!? ".contains(c))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if clauses.is_empty() {
        return false;
    }
    clauses.iter().all(|clause| {
        matches!(
            *clause,
            "好"
                | "好的"
                | "ok"
                | "ok吗"
                | "ok嗎"
                | "可以"
                | "可以吗"
                | "可以嗎"
                | "有"
                | "对"
                | "對"
                | "来"
                | "來"
                | "那"
                | "那么"
                | "那麼"
                | "这个"
                | "這個"
                | "那个"
                | "那個"
                | "就是"
                | "就是说"
                | "就是說"
                | "然后"
                | "然後"
                | "所以"
                | "所以说"
                | "所以說"
                | "接下来"
                | "接下來"
                | "那接下来"
                | "那接下來"
                | "紧接着"
                | "緊接著"
                | "换句话说"
                | "換句話說"
                | "是不是"
                | "对不对"
                | "對不對"
                | "对吧"
                | "對吧"
                | "是吧"
                | "好不好"
                | "行不行"
                | "你知道吗"
                | "你知道嗎"
                | "你知道吧"
                | "听懂了吗"
                | "聽懂了嗎"
                | "听懂吗"
                | "聽懂嗎"
                | "听懂吗各位"
                | "聽懂嗎各位"
                | "听透了吗"
                | "聽透了嗎"
                | "信通了没"
                | "信通了沒"
                | "听明白了吗"
                | "聽明白了嗎"
                | "听明白没"
                | "聽明白沒"
                | "谢谢"
                | "謝謝"
                | "谢谢好"
                | "太好了"
                | "没关系"
                | "沒關係"
                | "小心"
                | "嗯"
                | "啊"
                | "呃"
                | "额"
                | "哦"
                | "唉"
                | "哎"
        )
    })
}

/// 判断夹在两句寒暄/设备确认之间的短连接词（如「好」「OK」「我看一下」「太好了」）。
fn is_short_neutral_bridge(text: &str) -> bool {
    let trimmed = text
        .trim()
        .trim_matches(|c: char| "，。、；：！？,.!? ".contains(c));
    if trimmed.is_empty() {
        return true;
    }
    if is_pure_discourse_filler(trimmed) {
        return true;
    }
    let lower = trimmed.to_lowercase();
    if contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES) || contains_any_ci(&lower, KEY_CUES) {
        return false;
    }
    let char_count = trimmed.chars().count();
    char_count <= 10
        && (lower.starts_with("我看一下")
            || lower.starts_with("我来看一下")
            || lower.starts_with("我來看一下")
            || lower.starts_with("那我们")
            || lower.starts_with("那我們")
            || lower == "我们")
}

fn heuristic_drafts(segments: &[TranscriptSegment]) -> Vec<DraftMark> {
    if segments.is_empty() {
        return Vec::new();
    }
    let first_ms = segments.first().map(|s| s.start_ms).unwrap_or(0);
    let last_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);
    let total_duration = (last_ms - first_ms).max(1);
    let opening_limit_ms = first_ms + (total_duration / 10).clamp(45_000, 180_000);
    let closing_start_ms = (last_ms - (total_duration / 12).clamp(45_000, 100_000)).max(first_ms);
    let is_macro_course = segments.len() >= 20;
    let min_filler_ms = if is_macro_course {
        MACRO_MIN_FILLER_DURATION_MS
    } else {
        MIN_FILLER_DURATION_MS
    };

    // 1. 识别每个非空分段的无用倾向（强特征 / 开场寒暄 / 结尾道别；长课中不再将单句口头禅「好/这个」单独作为种子，仅作为桥接词）
    let mut is_filler_seg = vec![false; segments.len()];
    for (idx, seg) in segments.iter().enumerate() {
        let text = seg.text.trim();
        if text.is_empty() || seg.end_ms <= seg.start_ms {
            continue;
        }
        let lower = text.to_lowercase();
        if contains_any_ci(&lower, KEY_CUES) || contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES) {
            continue;
        }
        if contains_any_ci(&lower, STRONG_FILLER_CUES)
            || (!is_macro_course && is_pure_discourse_filler(text))
        {
            is_filler_seg[idx] = true;
            continue;
        }
        if seg.start_ms <= opening_limit_ms
            && (contains_any_ci(&lower, OPENING_FILLER_CUES) || is_opening_rollcall_greeting(text))
        {
            is_filler_seg[idx] = true;
            continue;
        }
        if seg.end_ms >= closing_start_ms && contains_any_ci(&lower, CLOSING_FILLER_CUES) {
            is_filler_seg[idx] = true;
        }
    }

    // 1b. 开场直播等待整块聚合：若开场窗口首尾均有等学员进场/确认画面信号且中间未进入实质概念推导，整块归入开场快略区
    const PRE_CLASS_WAIT_CUES: &[&str] = &[
        "再等",
        "陆续进来",
        "陸續進來",
        "都进来了",
        "现在有几个",
        "80多个",
        "将近100个",
        "大概60位",
        "看到我的ppt",
        "看到那个ppt",
        "有看到吗",
        "帮我call",
        "帮我扣",
    ];
    const CLASS_START_CUES: &[&str] = &[
        "那我们开始上课",
        "我们要开始上课",
        "我们开始上课了",
        "今天是我们开始课程",
        "那我们今天就直接来讲",
        "直接进入今天的正题",
        "我们先讲第一",
        "我们先讲的第",
        "正式开始上课",
    ];
    let mut first_open_filler: Option<usize> = None;
    let mut last_open_wait: Option<usize> = None;
    for (idx, seg) in segments.iter().enumerate() {
        if seg.start_ms > opening_limit_ms {
            break;
        }
        if is_filler_seg[idx] && first_open_filler.is_none() {
            first_open_filler = Some(idx);
        }
        let lower = seg.text.to_lowercase();
        if is_filler_seg[idx] && contains_any_ci(&lower, PRE_CLASS_WAIT_CUES) {
            last_open_wait = Some(idx);
        }
    }
    if let (Some(first_idx), Some(last_idx)) = (first_open_filler, last_open_wait) {
        if last_idx > first_idx {
            let has_core_between = segments[first_idx..=last_idx].iter().any(|s| {
                let lower = s.text.to_lowercase();
                contains_any_ci(&lower, KEY_CUES) || contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES)
            });
            if !has_core_between {
                for k in first_idx..=last_idx {
                    let lower = segments[k].text.to_lowercase();
                    if !contains_any_ci(&lower, CLASS_START_CUES) {
                        is_filler_seg[k] = true;
                    }
                }
            }
        }
    }

    // 2. 桥接同一寒暄/设备确认/收尾簇内相邻的短连接句（如「我看一下」「好」「OK」），避免连续开场/收尾被切碎
    let mut i = 0;
    while i < segments.len() {
        if !is_filler_seg[i] {
            i += 1;
            continue;
        }
        let mut next_filler = None;
        for j in (i + 1)..segments.len() {
            if segments[j].start_ms - segments[i].end_ms > CLUSTER_BRIDGE_GAP_MS {
                break;
            }
            if is_filler_seg[j] {
                next_filler = Some(j);
                break;
            }
            if !is_short_neutral_bridge(&segments[j].text) {
                break;
            }
        }
        if let Some(j) = next_filler {
            for k in (i + 1)..j {
                if !segments[k].text.trim().is_empty() {
                    is_filler_seg[k] = true;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }

    let mut drafts: Vec<DraftMark> = Vec::new();
    let mut last_filler_idx: Option<usize> = None;
    for (idx, seg) in segments.iter().enumerate() {
        if is_filler_seg[idx] && seg.end_ms > seg.start_ms {
            let label = if seg.start_ms <= opening_limit_ms {
                "开场寒暄".to_string()
            } else if seg.end_ms >= closing_start_ms {
                "课程收尾".to_string()
            } else {
                "课堂互动与调试".to_string()
            };
            let is_contiguous = last_filler_idx
                .map(|prev_idx| {
                    segments[(prev_idx + 1)..idx]
                        .iter()
                        .all(|mid| mid.text.trim().is_empty())
                })
                .unwrap_or(false);
            last_filler_idx = Some(idx);
            if is_contiguous {
                if let Some(prev) = drafts.last_mut() {
                    if seg.start_ms <= prev.end_ms + MERGE_GAP_MS {
                        prev.end_ms = prev.end_ms.max(seg.end_ms);
                        continue;
                    }
                }
            }
            drafts.push(DraftMark {
                start_ms: seg.start_ms,
                end_ms: seg.end_ms,
                kind: "filler".to_string(),
                label,
            });
        }
    }

    let mut fillers: Vec<DraftMark> = drafts
        .into_iter()
        .filter(|m| m.end_ms - m.start_ms >= min_filler_ms)
        .collect();
    fillers = trim_filler_bounds_to_nonempty(&fillers, segments);

    // 3. 提取启发式重点标记（避开已识别的无用区间）
    let mut key_drafts = Vec::new();
    let mut last_key_ms: Option<i64> = None;
    for (idx, seg) in segments.iter().enumerate() {
        if key_drafts.len() >= MAX_KEY_MARKS {
            break;
        }
        let text = seg.text.trim();
        if text.is_empty() || seg.end_ms <= seg.start_ms {
            continue;
        }
        let lower = text.to_lowercase();
        if !contains_any_ci(&lower, KEY_CUES) {
            continue;
        }
        if fillers
            .iter()
            .any(|f| seg.start_ms < f.end_ms && f.start_ms < seg.end_ms)
        {
            continue;
        }
        if let Some(prev_ms) = last_key_ms {
            if seg.start_ms - prev_ms < MIN_KEY_MARK_GAP_MS {
                continue;
            }
        }
        let end_ms = extend_key_end_ms(idx, seg.start_ms, segments, &fillers);
        let label = extract_segment_key_label(idx, segments);
        key_drafts.push(DraftMark {
            start_ms: seg.start_ms,
            end_ms,
            kind: "key".to_string(),
            label,
        });
        last_key_ms = Some(seg.start_ms);
    }

    fillers.extend(key_drafts);
    fillers.sort_by_key(|d| (d.start_ms, d.end_ms));
    fillers
}

/// 过滤 JEV 因单句碎片（空行、2~4 字连接词、或包含核心教学词的句子）产生的误报。
fn filter_jev_false_positives(
    drafts: Vec<DraftMark>,
    segments: &[TranscriptSegment],
) -> Vec<DraftMark> {
    let mut filtered = Vec::new();
    for draft in drafts {
        if draft.kind != "filler" {
            filtered.push(draft);
            continue;
        }
        let covered: Vec<&TranscriptSegment> = segments
            .iter()
            .filter(|s| s.start_ms < draft.end_ms && draft.start_ms < s.end_ms)
            .filter(|s| !s.text.trim().is_empty())
            .collect();
        if covered.is_empty() {
            continue;
        }
        let combined: String = covered.iter().map(|s| s.text.trim()).collect::<Vec<_>>().join(" ");
        let lower = combined.to_lowercase();
        if contains_any_ci(&lower, KEY_CUES) || contains_any_ci(&lower, SUBSTANTIVE_TEACHING_CUES) {
            continue;
        }
        // 单句碎片（<= 6 字）若不含明确寒暄/调试特征词，不单独作为 filler 种子
        if combined.chars().count() <= 6
            && !contains_any_ci(&lower, STRONG_FILLER_CUES)
            && !contains_any_ci(&lower, OPENING_FILLER_CUES)
            && !contains_any_ci(&lower, CLOSING_FILLER_CUES)
        {
            continue;
        }
        filtered.push(draft);
    }
    filtered
}

/// 去除无用区间首尾可能包含的空白文稿段，确保起止时间紧贴真实说话段。
fn trim_filler_bounds_to_nonempty(
    fillers: &[DraftMark],
    segments: &[TranscriptSegment],
) -> Vec<DraftMark> {
    let min_filler_ms = if segments.len() >= 20 {
        MACRO_MIN_FILLER_DURATION_MS
    } else {
        MIN_FILLER_DURATION_MS
    };
    fillers
        .iter()
        .filter_map(|mark| {
            if mark.kind != "filler" {
                return Some(mark.clone());
            }
            let mut non_empty = segments
                .iter()
                .filter(|s| s.start_ms < mark.end_ms && mark.start_ms < s.end_ms)
                .filter(|s| !s.text.trim().is_empty() && s.end_ms > s.start_ms);
            let first = non_empty.next()?;
            let last = non_empty.last().unwrap_or(first);
            let start_ms = first.start_ms.max(mark.start_ms);
            let end_ms = last.end_ms.min(mark.end_ms);
            if end_ms - start_ms < min_filler_ms {
                return None;
            }
            Some(DraftMark {
                start_ms,
                end_ms,
                kind: mark.kind.clone(),
                label: mark.label.clone(),
            })
        })
        .collect()
}

/// 确保无用（filler）与重点（key）区间绝不重叠：重点优先，被重点切碎且不足最小阈值的无用残片丢弃。
fn combine_non_overlapping_marks(
    fillers: Vec<DraftMark>,
    keys: Vec<DraftMark>,
) -> Vec<DraftMark> {
    let min_filler_ms = if fillers.len() + keys.len() >= 5 {
        MACRO_MIN_FILLER_DURATION_MS
    } else {
        MIN_FILLER_DURATION_MS
    };
    let mut clean_fillers = Vec::new();
    for filler in fillers {
        let mut slices = vec![(filler.start_ms, filler.end_ms)];
        for key in &keys {
            let mut next_slices = Vec::new();
            for (s, e) in slices {
                if key.end_ms <= s || key.start_ms >= e {
                    next_slices.push((s, e));
                } else {
                    if key.start_ms > s {
                        next_slices.push((s, key.start_ms));
                    }
                    if key.end_ms < e {
                        next_slices.push((key.end_ms, e));
                    }
                }
            }
            slices = next_slices;
        }
        for (s, e) in slices {
            if e - s >= min_filler_ms {
                clean_fillers.push(DraftMark {
                    start_ms: s,
                    end_ms: e,
                    kind: "filler".to_string(),
                    label: filler.label.clone(),
                });
            }
        }
    }
    let mut out = clean_fillers;
    out.extend(keys);
    out.sort_by_key(|d| (d.start_ms, d.end_ms));
    out
}

async fn classify_chunk(jev: &JevConfig, chunk: &[TranscriptSegment]) -> AppResult<Vec<DraftMark>> {
    let non_empty: Vec<&TranscriptSegment> = chunk
        .iter()
        .filter(|seg| !seg.text.trim().is_empty() && seg.end_ms > seg.start_ms)
        .collect();
    if non_empty.is_empty() {
        return Ok(Vec::new());
    }
    let state = non_empty
        .iter()
        .map(|segment| format!("[{}] {}", segment.segment_idx, segment.text.trim()))
        .collect::<Vec<_>>()
        .join("\n");
    let mut questions = serde_json::Map::new();
    for segment in &non_empty {
        let text = segment.text.trim();
        // 过短连接碎句不单独询问 JEV，防止把正常讲课拆出的「现在」「这个」误判为闲聊
        if text.chars().count() <= 3 && ! is_opening_rollcall_greeting(text) {
            continue;
        }
        questions.insert(
            format!("s{}", segment.segment_idx),
            json!({
                "type": "choice",
                "instructions": {
                    "line": text,
                    "question": "结合整段讲稿，这一句 `line` 是否属于与知识点完全无关的无用内容/闲聊？"
                },
                "criteria": {
                    "filler": "开场寒暄、设备调试确认听得到或看得到PPT、签到点名、下课道别、与这节课知识点完全无关的持续闲聊",
                    "normal": "正常课程讲解、案例分析、举例说明、过渡衔接或重要知识点"
                }
            }),
        );
    }
    if questions.is_empty() {
        return Ok(Vec::new());
    }
    let response = jev::evaluate(jev, &state, Value::Object(questions)).await?;
    let Some(answers) = response.get("answers").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let mut drafts = Vec::new();
    for segment in non_empty {
        let Some(answer) = answers.get(&format!("s{}", segment.segment_idx)) else {
            continue;
        };
        let choice = answer.get("choice").and_then(Value::as_str).unwrap_or("");
        let probability = answer
            .get("probabilities")
            .and_then(|item| item.get(choice))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        if choice != "filler" || probability < MARK_PROBABILITY {
            continue;
        }
        drafts.push(DraftMark {
            start_ms: segment.start_ms,
            end_ms: segment.end_ms.max(segment.start_ms + 1),
            kind: "filler".to_string(),
            label: String::new(),
        });
    }
    Ok(drafts)
}

/// 当未配置 JEV 时，利用已配置的大模型对紧凑时间轴做一次轻量扫描，补充长段闲聊/调试与核心重点。
async fn detect_marks_with_llm(
    provider: &crate::llm::Provider,
    model: &str,
    segments: &[TranscriptSegment],
) -> AppResult<Vec<DraftMark>> {
    // 合并为 15 秒一行的紧凑块，控制单次请求上下文在 ~8000 字以内（聚焦开场前 4 分钟、结尾 3 分钟及含互动词的片段）
    let first_ms = segments.first().map(|s| s.start_ms).unwrap_or(0);
    let last_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);
    let head_cutoff = first_ms + 240_000;
    let tail_cutoff = (last_ms - 180_000).max(first_ms);

    let mut compact_lines: Vec<String> = Vec::new();
    let mut cur_start: Option<i64> = None;
    let mut cur_end: i64 = 0;
    let mut cur_text = String::new();

    for seg in segments {
        let t = seg.text.trim();
        if t.is_empty() || seg.end_ms <= seg.start_ms {
            continue;
        }
        let in_edge = seg.start_ms <= head_cutoff || seg.end_ms >= tail_cutoff;
        let lower = t.to_lowercase();
        let has_signal = in_edge
            || contains_any_ci(&lower, STRONG_FILLER_CUES)
            || contains_any_ci(&lower, KEY_CUES);
        if !has_signal && segments.len() > 350 {
            continue;
        }
        if let Some(s) = cur_start {
            if seg.start_ms - cur_end <= 3_000
                && seg.end_ms - s <= 15_000
                && cur_text.chars().count() + t.chars().count() <= 90
            {
                cur_end = seg.end_ms;
                cur_text.push(' ');
                cur_text.push_str(t);
                continue;
            }
            compact_lines.push(format!("[{}..{}] {}", s, cur_end, cur_text));
        }
        cur_start = Some(seg.start_ms);
        cur_end = seg.end_ms;
        cur_text = t.to_string();
        if compact_lines.len() >= 140 {
            break;
        }
    }
    if let Some(s) = cur_start {
        if compact_lines.len() < 140 {
            compact_lines.push(format!("[{}..{}] {}", s, cur_end, cur_text));
        }
    }
    if compact_lines.is_empty() {
        return Ok(Vec::new());
    }

    let req = ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是课程文稿时间轴标记助手。只输出 JSON 数组，不要解释或代码围栏。".into(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "下面是课程文稿片段，每行格式为 `[start_ms..end_ms] 文本`。\n\
             请找出：\n\
             1. `filler`（无用内容）：开场寒暄点名、确认PPT/画面/声音、等待同学进直播间、与课程知识点完全无关的持续闲聊、下课道别与群内答疑收尾（每段持续至少 3000ms，切勿把正常讲课或案例分析标为 filler）；\n\
             2. `key`（核心重点）：明确强调必考、关键公式、核心结论的句子（最多 6 处，label 写不超过 16 字的具体知识点标题）。\n\
             输出格式：`[{{\"kind\":\"filler\"|\"key\",\"start_ms\":整数,\"end_ms\":整数,\"label\":\"标题\"}}]`，时间戳必须来自给定区间。\n\n{}",
            compact_lines.join("\n")
        ))],
        temperature: 0.1,
        tools: Vec::new(),
        label: "playback-marks",
    };

    let _permit = crate::scheduler::ResourceScheduler::global()
        .acquire_background_llm(model)
        .await;
    let content = provider.complete(&req).await?.content;
    let parsed = parse_mark_json(&content)?;
    Ok(filter_jev_false_positives(parsed, segments))
}

/// 从一行 Markdown 文本中提取所有 `[mm:ss]` 或 `[hh:mm:ss]` 时间戳（毫秒）。
fn parse_all_bracket_timestamps_ms(line: &str) -> Vec<i64> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            if let Some(rel_end) = line[i + 1..].find(']') {
                let inside = &line[i + 1..i + 1 + rel_end];
                let clock = inside
                    .split(|c: char| c == '-' || c == '~' || c == '～' || c == '—' || c == '–')
                    .next()
                    .unwrap_or("")
                    .trim();
                let parts: Vec<&str> = clock.split(':').collect();
                if (parts.len() == 2 || parts.len() == 3)
                    && parts
                        .iter()
                        .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
                {
                    let mut ok = true;
                    let mut acc: i64 = 0;
                    for p in parts {
                        if let Ok(v) = p.parse::<i64>() {
                            acc = acc * 60 + v;
                        } else {
                            ok = false;
                            break;
                        }
                    }
                    if ok && acc > 0 {
                        let ms = acc * 1000;
                        if !out.contains(&ms) {
                            out.push(ms);
                        }
                    }
                }
                i += rel_end + 2;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn clean_overview_label(raw_line: &str) -> String {
    let trimmed = raw_line
        .trim()
        .trim_start_matches(|c: char| {
            c == '-' || c == '*' || c == '•' || c.is_ascii_digit() || c == '.' || c == '、'
        })
        .trim();
    let mut cleaned = String::with_capacity(trimmed.len());
    let mut in_bracket = false;
    for ch in trimmed.chars() {
        if ch == '[' {
            in_bracket = true;
            continue;
        }
        if ch == ']' && in_bracket {
            in_bracket = false;
            continue;
        }
        if !in_bracket && ch != '*' {
            cleaned.push(ch);
        }
    }
    let cleaned = cleaned
        .trim()
        .trim_matches(|c: char| matches!(c, '。' | '；' | ';' | '，' | ',' | '、' | '：' | ':'))
        .trim();
    if let Some((head, _)) = cleaned.split_once('：') {
        let head_len = head.trim().chars().count();
        if (2..=16).contains(&head_len) {
            return head.trim().to_string();
        }
    }
    for sep in ['，', '；', '。'] {
        if let Some((head, _)) = cleaned.split_once(sep) {
            let head_len = head.trim().chars().count();
            if (4..=24).contains(&head_len) {
                return head.trim().to_string();
            }
        }
    }
    cleaned.chars().take(28).collect::<String>().trim().to_string()
}

/// 判断某句是否为缺乏实质知识点信息量的过渡引导语（如「我们就开始介绍」「看到这一页的PPT吗」「接下来第二步」）。
fn is_trivial_key_lead_in(text: &str) -> bool {
    let trimmed = text
        .trim()
        .trim_matches(|c: char| "，。、；：！？,.!? ".contains(c));
    if trimmed.is_empty() {
        return true;
    }
    let char_count = trimmed.chars().count();
    if char_count <= 3 {
        return true;
    }
    const LEAD_IN_PATTERNS: &[&str] = &[
        "我们就开始介绍",
        "我们来介绍一下",
        "我们要来介绍",
        "我们直接讲",
        "看到这一页的ppt",
        "看到这一页ppt",
        "有看到这一页",
        "同学看到",
        "这是第一部分",
        "这是第二部分",
        "宫位介绍的第二块",
        "接下来第二步",
        "接下来,第二步",
        "接下来，第二步",
        "从这里开始",
        "有一个",
    ];
    let lower = trimmed.to_lowercase();
    if char_count <= 12 && LEAD_IN_PATTERNS.iter().any(|p| lower.contains(p)) {
        return true;
    }
    is_short_neutral_bridge(trimmed)
}

/// 从重点标题中提取 2~4 字的关键词片段，用于在目标时间窗内精准对齐真正讲到该概念的那一句。
fn label_keywords(label: &str) -> Vec<String> {
    let cleaned: String = label
        .chars()
        .map(|c| {
            if "：:、，,。；;（）()“”\"'—-与及和的之".contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let mut out = Vec::new();
    for token in cleaned.split_whitespace() {
        let chars: Vec<char> = token.chars().collect();
        if chars.len() >= 2 {
            let word: String = chars.iter().take(6).collect();
            if !out.contains(&word) {
                out.push(word);
            }
            if chars.len() >= 4 {
                let tail: String = chars[chars.len() - 3..].iter().collect();
                if !out.contains(&tail) {
                    out.push(tail);
                }
            }
        }
    }
    out
}

/// 从选中的重点起始句向后延伸 5~8 秒（由连续非空、非无用的讲稿段组成），让重点高亮与音量增益覆盖完整核心句。
fn extend_key_end_ms(
    start_idx: usize,
    start_ms: i64,
    segments: &[TranscriptSegment],
    fillers: &[DraftMark],
) -> i64 {
    let max_end = start_ms + MAX_KEY_WINDOW_MS;
    let min_target = start_ms + MIN_KEY_WINDOW_MS;
    let mut end_ms = segments[start_idx]
        .end_ms
        .max(start_ms + 1)
        .min(max_end);
    for seg in segments.iter().skip(start_idx + 1) {
        if seg.start_ms >= max_end {
            break;
        }
        if seg.start_ms - end_ms > 2_000 {
            break;
        }
        if fillers
            .iter()
            .any(|f| seg.start_ms < f.end_ms && f.start_ms < seg.end_ms)
        {
            break;
        }
        if !seg.text.trim().is_empty() && seg.end_ms > seg.start_ms {
            end_ms = seg.end_ms.min(max_end);
            if end_ms >= min_target {
                break;
            }
        }
    }
    if end_ms < min_target {
        let next_filler_start = fillers
            .iter()
            .filter(|f| f.start_ms > start_ms)
            .map(|f| f.start_ms)
            .min()
            .unwrap_or(max_end);
        end_ms = end_ms.max(min_target.min(next_filler_start));
    }
    end_ms.max(start_ms + 1).min(max_end)
}

fn extract_segment_key_label(start_idx: usize, segments: &[TranscriptSegment]) -> String {
    let mut combined = String::new();
    for seg in segments.iter().skip(start_idx).take(3) {
        let t = seg
            .text
            .trim()
            .trim_start_matches(|c: char| "，。、；：！？ ".contains(c));
        if t.is_empty() {
            continue;
        }
        if !combined.is_empty() {
            combined.push(' ');
        }
        combined.push_str(t);
        if combined.chars().count() >= 16 {
            break;
        }
    }
    combined.chars().take(16).collect::<String>().trim().to_string()
}

/// 将概览/章节的目标毫秒对齐到附近最匹配、非空且非过渡废话的实质教学句起点。
fn snap_to_key_segment(
    target_ms: i64,
    label: &str,
    segments: &[TranscriptSegment],
    fillers: &[DraftMark],
) -> (i64, i64) {
    if segments.is_empty() {
        return (target_ms, target_ms + 6_000);
    }
    let is_in_filler = |seg: &TranscriptSegment| {
        fillers
            .iter()
            .any(|f| seg.start_ms < f.end_ms && f.start_ms < seg.end_ms)
    };

    let base_idx = segments
        .iter()
        .position(|seg| seg.end_ms > target_ms && !seg.text.trim().is_empty() && !is_in_filler(seg))
        .or_else(|| {
            segments
                .iter()
                .rposition(|seg| !seg.text.trim().is_empty() && !is_in_filler(seg))
        })
        .unwrap_or(0);

    let base_start = segments[base_idx].start_ms;
    let lookahead_limit = base_start + KEY_LOOKAHEAD_MS;
    let keywords = label_keywords(label);

    let mut chosen_idx = base_idx;

    // 1. 若当前句是空泛过渡句（如「我们就开始介绍」「看到这一页的PPT吗」），优先在 22 秒窗口内找包含标题关键词的句子
    if !keywords.is_empty() {
        let current_matches = keywords
            .iter()
            .any(|kw| segments[base_idx].text.contains(kw));
        if !current_matches {
            if let Some(kw_idx) = (base_idx..segments.len()).find(|&idx| {
                let seg = &segments[idx];
                seg.start_ms <= lookahead_limit
                    && !seg.text.trim().is_empty()
                    && !is_in_filler(seg)
                    && !is_trivial_key_lead_in(&seg.text)
                    && keywords.iter().any(|kw| seg.text.contains(kw))
            }) {
                chosen_idx = kw_idx;
            }
        }
    }

    // 2. 若仍停留在空泛过渡句上，顺延到窗口内第一句非空泛的实质讲稿
    if is_trivial_key_lead_in(&segments[chosen_idx].text) {
        if let Some(sub_idx) = (chosen_idx..segments.len()).find(|&idx| {
            let seg = &segments[idx];
            seg.start_ms <= lookahead_limit
                && !seg.text.trim().is_empty()
                && !is_in_filler(seg)
                && !is_trivial_key_lead_in(&seg.text)
        }) {
            chosen_idx = sub_idx;
        }
    }

    let start_ms = segments[chosen_idx].start_ms;
    let end_ms = extend_key_end_ms(chosen_idx, start_ms, segments, fillers);
    (start_ms, end_ms)
}

fn thin_key_drafts(mut drafts: Vec<DraftMark>) -> Vec<DraftMark> {
    drafts.sort_by_key(|d| (d.start_ms, d.end_ms));
    let mut kept: Vec<DraftMark> = Vec::new();
    for draft in drafts {
        if let Some(prev) = kept.last() {
            if draft.start_ms - prev.start_ms < MIN_KEY_MARK_GAP_MS {
                continue;
            }
        }
        kept.push(draft);
        if kept.len() >= MAX_KEY_MARKS {
            break;
        }
    }
    kept
}

async fn overview_key_drafts(
    db: &Db,
    video_id: &str,
    segments: &[TranscriptSegment],
    fillers: &[DraftMark],
) -> AppResult<Vec<DraftMark>> {
    let summary_md: Option<String> =
        sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;

    // 每条摘要要点可能附带多个 [mm:ss] 锚点（如 `[03:18] [13:18]`），全部保留以便在首个时间点冲突时选后续锚点
    let mut bullet_candidates: Vec<(Vec<i64>, String)> = Vec::new();
    if let Some(md) = summary_md.as_deref() {
        for line in md.lines() {
            let t = line.trim();
            let is_bullet = t.starts_with("- ")
                || t.starts_with("* ")
                || t.starts_with("• ")
                || t.chars()
                    .next()
                    .map(|c| c.is_ascii_digit())
                    .unwrap_or(false);
            if !is_bullet {
                continue;
            }
            let timestamps = parse_all_bracket_timestamps_ms(t);
            if !timestamps.is_empty() {
                let label = clean_overview_label(t);
                if !label.is_empty() {
                    bullet_candidates.push((timestamps, label));
                }
            }
        }
    }

    let mut kept: Vec<DraftMark> = Vec::new();
    if !bullet_candidates.is_empty() {
        // 先按每条要点的首个时间戳升序排好，修复此前乱序要点因负数时间差被误删的问题
        bullet_candidates.sort_by_key(|(ts, _)| ts.first().copied().unwrap_or(0));
        for (timestamps, label) in bullet_candidates {
            if kept.len() >= MAX_KEY_MARKS {
                break;
            }
            let mut chosen_mark: Option<DraftMark> = None;
            for target_ms in timestamps {
                let (start_ms, end_ms) = snap_to_key_segment(target_ms, &label, segments, fillers);
                let far_enough = kept
                    .iter()
                    .all(|existing| (start_ms - existing.start_ms).abs() >= MIN_KEY_MARK_GAP_MS);
                if far_enough {
                    chosen_mark = Some(DraftMark {
                        start_ms,
                        end_ms,
                        kind: "key".to_string(),
                        label: label.clone(),
                    });
                    break;
                }
            }
            if let Some(mark) = chosen_mark {
                kept.push(mark);
                kept.sort_by_key(|d| (d.start_ms, d.end_ms));
            }
        }
    }

    // 若摘要要点数量不足（如摘要未附时间戳或仅覆盖局部），用章节起点补充至均衡覆盖全片
    if kept.len() < MAX_KEY_MARKS {
        let chapters: Vec<(i64, String)> = sqlx::query_as(
            "SELECT start_ms, title FROM chapters WHERE video_id=? ORDER BY order_index, start_ms",
        )
        .bind(video_id)
        .fetch_all(&db.pool)
        .await?;
        let total = chapters.len();
        for (start_ms, title) in chapters {
            if kept.len() >= MAX_KEY_MARKS {
                break;
            }
            if start_ms <= 0 && total > 1 {
                continue;
            }
            let label: String = title.trim().chars().take(28).collect();
            if label.is_empty()
                || label.contains("收束")
                || label.contains("答疑安排")
                || label.contains("课程收尾")
            {
                continue;
            }
            let (snapped_start, snapped_end) =
                snap_to_key_segment(start_ms.max(0), &label, segments, fillers);
            let far_enough = kept.iter().all(|existing| {
                (snapped_start - existing.start_ms).abs() >= MIN_KEY_MARK_GAP_MS
            });
            if far_enough {
                kept.push(DraftMark {
                    start_ms: snapped_start,
                    end_ms: snapped_end,
                    kind: "key".to_string(),
                    label,
                });
                kept.sort_by_key(|d| (d.start_ms, d.end_ms));
            }
        }
    }

    Ok(kept)
}

async fn label_key_spans(
    provider: &crate::llm::Provider,
    model: &str,
    segments: &[TranscriptSegment],
    drafts: &mut [DraftMark],
) -> AppResult<()> {
    let excerpts: Vec<String> = drafts
        .iter()
        .filter(|draft| draft.kind == "key")
        .map(|draft| {
            let text = segments
                .iter()
                .filter(|segment| {
                    segment.start_ms >= draft.start_ms && segment.start_ms < draft.end_ms
                })
                .map(|segment| segment.text.trim())
                .collect::<Vec<_>>()
                .join("");
            format!("[{}] {}", draft.start_ms, text)
        })
        .collect();
    if excerpts.is_empty() {
        return Ok(());
    }
    let req = ChatRequest {
        model: model.to_string(),
        system: Some("你给课程重点起标题。只输出 JSON 数组，不要解释或代码围栏。".into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "下面每行是判定的课程重点，行首是开始毫秒。为每行写一个不超过 16 字的标题。\
             输出 [{{\"start_ms\":整数,\"label\":\"标题\"}}]，start_ms 必须原样照抄。\n{}",
            excerpts.join("\n")
        ))],
        temperature: 0.2,
        tools: Vec::new(),
        label: "playback-labels",
    };
    let _permit = crate::scheduler::ResourceScheduler::global()
        .acquire_background_llm(model)
        .await;
    let content = provider.complete(&req).await?.content;
    for (start_ms, label) in parse_labels(&content) {
        if let Some(draft) = drafts
            .iter_mut()
            .find(|draft| draft.kind == "key" && draft.start_ms == start_ms)
        {
            draft.label = label;
        }
    }
    Ok(())
}

fn parse_labels(raw: &str) -> Vec<(i64, String)> {
    let text = strip_code_fence(raw);
    let Some(start) = text.find('[') else {
        return Vec::new();
    };
    let Some(end) = text.rfind(']') else {
        return Vec::new();
    };
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(&text[start..=end]) else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|item| {
            let start_ms = item.get("start_ms")?.as_i64()?;
            let label: String = item.get("label")?.as_str()?.chars().take(16).collect();
            let label = label.trim().to_string();
            if label.is_empty() {
                None
            } else {
                Some((start_ms, label))
            }
        })
        .collect()
}

async fn list_marks(db: &Db, video_id: &str) -> AppResult<Vec<PlaybackMark>> {
    Ok(sqlx::query_as(
        "SELECT id,video_id,start_ms,end_ms,kind,label
         FROM playback_marks WHERE video_id=? ORDER BY start_ms, id",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

async fn store_marks(db: &Db, video_id: &str, drafts: &[DraftMark]) -> AppResult<()> {
    let mut tx = db.pool.begin().await?;
    sqlx::query("DELETE FROM playback_marks WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    for draft in drafts {
        sqlx::query(
            "INSERT INTO playback_marks(video_id,start_ms,end_ms,kind,label)
             VALUES (?,?,?,?,?)",
        )
        .bind(video_id)
        .bind(draft.start_ms)
        .bind(draft.end_ms)
        .bind(&draft.kind)
        .bind(&draft.label)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

fn parse_mark_json(raw: &str) -> AppResult<Vec<DraftMark>> {
    let text = strip_code_fence(raw);
    let Some(start) = text.find('[') else {
        return Ok(Vec::new());
    };
    let Some(end) = text.rfind(']') else {
        return Ok(Vec::new());
    };
    let parsed: Vec<ModelMark> = serde_json::from_str(&text[start..=end])?;
    Ok(parsed
        .into_iter()
        .filter_map(|mark| {
            let kind = match mark.kind.trim() {
                "filler" | "无用" | "废话" => "filler",
                "key" | "重点" => "key",
                _ => return None,
            };
            if mark.end_ms <= mark.start_ms {
                return None;
            }
            let mut label: String = mark.label.chars().take(16).collect();
            label = label.trim().to_string();
            Some(DraftMark {
                start_ms: mark.start_ms,
                end_ms: mark.end_ms,
                kind: kind.to_string(),
                label,
            })
        })
        .collect())
}

fn merge_marks(mut marks: Vec<DraftMark>) -> Vec<DraftMark> {
    marks.sort_by_key(|mark| (mark.start_ms, mark.end_ms));
    let mut merged: Vec<DraftMark> = Vec::new();
    for mark in marks {
        if let Some(previous) = merged.last_mut() {
            if previous.kind == mark.kind && mark.start_ms <= previous.end_ms + MERGE_GAP_MS {
                previous.end_ms = previous.end_ms.max(mark.end_ms);
                if previous.label.is_empty() {
                    previous.label = mark.label;
                }
                continue;
            }
        }
        merged.push(mark);
    }
    merged
        .into_iter()
        .filter(|mark| {
            mark.kind != "filler" || mark.end_ms - mark.start_ms >= MIN_FILLER_DURATION_MS
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(idx: i64, start_ms: i64, end_ms: i64, text: &str) -> TranscriptSegment {
        TranscriptSegment {
            id: idx + 1,
            video_id: "v1".into(),
            segment_idx: idx,
            start_ms,
            end_ms,
            text: text.into(),
        }
    }

    #[test]
    fn parses_fenced_json_and_drops_unknown_kinds() {
        let raw = "```json\n[{\"kind\":\"filler\",\"start_ms\":0,\"end_ms\":4000,\"label\":\"寒暄\"},{\"kind\":\"other\",\"start_ms\":1,\"end_ms\":2,\"label\":\"x\"},{\"kind\":\"key\",\"start_ms\":9000,\"end_ms\":12000,\"label\":\"12345678901234567\"}]\n```";
        let marks = parse_mark_json(raw).unwrap();
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0].kind, "filler");
        assert_eq!(marks[1].kind, "key");
        assert_eq!(marks[1].label, "1234567890123456");
    }

    #[test]
    fn merges_adjacent_filler() {
        let marks = merge_marks(vec![
            DraftMark {
                start_ms: 0,
                end_ms: 2000,
                kind: "filler".into(),
                label: "寒暄".into(),
            },
            DraftMark {
                start_ms: 2500,
                end_ms: 4000,
                kind: "filler".into(),
                label: String::new(),
            },
            DraftMark {
                start_ms: 9000,
                end_ms: 11000,
                kind: "key".into(),
                label: "五行".into(),
            },
        ]);
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0].end_ms, 4000);
        assert_eq!(marks[0].label, "寒暄");
        assert_eq!(marks[1].kind, "key");
    }

    #[test]
    fn coalesces_opening_and_closing_filler_clusters_and_skips_teaching() {
        let segments = vec![
            seg(0, 0, 3120, "嗨 哈喽 同学们好"),
            seg(1, 3120, 5140, "嗨 哈喽"),
            seg(2, 5140, 10440, "有看到我的PPT"),
            seg(3, 10440, 13720, "帮我call一下好吗"),
            seg(4, 13720, 15220, "林峰姐姐好"),
            seg(5, 15220, 18420, "嗨 诗诗如意你好 水明你好"),
            seg(6, 18420, 21300, "有看到吗 好 太好了"),
            seg(7, 21300, 25920, "那我们今天就直接来讲飞宫"),
            seg(8, 25920, 32000, "飞宫的关键公式是一定要记住核心结论"),
            seg(9, 1_800_000, 1_804_000, "我们今天课程就到这里"),
            seg(10, 1_804_000, 1_807_000, "如果还有什么问题的话"),
            seg(11, 1_807_000, 1_811_000, "就在群里发问"),
            seg(12, 1_811_000, 1_814_000, "欢迎答疑课见 拜拜"),
        ];
        let drafts = heuristic_drafts(&segments);
        let fillers: Vec<&DraftMark> = drafts.iter().filter(|d| d.kind == "filler").collect();
        let keys: Vec<&DraftMark> = drafts.iter().filter(|d| d.kind == "key").collect();
        assert_eq!(fillers.len(), 2);
        assert_eq!(fillers[0].start_ms, 0);
        assert_eq!(fillers[0].end_ms, 21300);
        assert_eq!(fillers[1].start_ms, 1_800_000);
        assert_eq!(fillers[1].end_ms, 1_814_000);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].start_ms, 25920);
    }

    #[test]
    fn snaps_key_mark_past_empty_and_lead_in_to_substantive_sentence() {
        let segments = vec![
            seg(0, 588500, 590860, ""),
            seg(1, 590860, 592260, "我们就开始介绍"),
            seg(2, 592260, 595020, "所谓的宫位"),
            seg(3, 595020, 598740, "第一个概念叫做天动地不动"),
            seg(4, 598740, 605320, "什么叫天动地不动呢 这其实是古人的哲学思想"),
        ];
        let (start_ms, end_ms) =
            snap_to_key_segment(591_000, "天动地不动与排盘", &segments, &[]);
        assert_eq!(start_ms, 595020);
        assert_eq!(end_ms, 603020.min(605320));
    }

    #[test]
    fn parses_multiple_timestamps_on_single_bullet_line() {
        let line = "- **飞宫与生年的重点**：生年禄要找能使其飞忌的天干，忌转忌须优先。[03:18] [13:18] [43:24]";
        assert_eq!(
            parse_all_bracket_timestamps_ms(line),
            vec![198_000, 798_000, 2_604_000]
        );
    }

    #[test]
    fn extends_isolated_short_key_segment_to_minimum_window_without_triggering_broken_check() {
        let segments = vec![
            seg(0, 10_000, 12_500, "这个关键公式一定要记住"),
            seg(1, 16_000, 20_000, "后面我们再看一个例子"),
        ];
        let drafts = heuristic_drafts(&segments);
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].kind, "key");
        assert!(drafts[0].end_ms - drafts[0].start_ms >= 5_000);
        let stored = vec![PlaybackMark {
            id: 1,
            video_id: "v1".into(),
            start_ms: drafts[0].start_ms,
            end_ms: drafts[0].end_ms,
            kind: "key".into(),
            label: drafts[0].label.clone(),
        }];
        assert!(!has_legacy_broken_marks(&stored));
    }
}
