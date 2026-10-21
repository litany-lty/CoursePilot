use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::llm::Provider;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// "[mm:ss]" 时间前缀。
fn stamp(start_ms: i64) -> String {
    let total = start_ms.max(0) / 1000;
    format!("[{:02}:{:02}]", total / 60, total % 60)
}

/// 相邻讲稿行合并成一块的时间窗与字数上限。
/// 45 秒足够定位（产物里的时间戳是给人点击跳转的），200 字避免把一整段挤成一行。
const MERGE_WINDOW_MS: i64 = 45_000;
const MERGE_MAX_CHARS: usize = 200;

/// 一行上下文：讲稿或板书。
#[derive(Clone)]
struct ContextLine {
    start_ms: i64,
    /// 板书行排在同一时刻的讲稿前面：先看见写了什么，再看讲解。
    is_slide: bool,
    text: String,
}

/// 把一页 OCR 文本切成行，并去掉与上一页重复的行。
///
/// 递进式动画（bullet 一条条出现）会让相邻页共享绝大部分文字，逐页原样拼进上下文
/// 会让板书内容的字数超过讲稿本身、且几乎全是重复，把真正的信息淹掉。只保留新增行，
/// 顺带把「逐条出现」还原成一次完整的要点列表。纯函数，可单测。
pub fn new_slide_lines(previous: &[String], current: &str) -> Vec<String> {
    current
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| !previous.iter().any(|seen| seen == line))
        .map(str::to_string)
        .collect()
}

/// 从 transcripts 表拼出 "[mm:ss] text" 多行文本。
pub async fn transcript_text(db: &Db, video_id: &str) -> AppResult<String> {
    lecture_context(db, video_id).await
}

/// 喂给 AI 的这一讲的全部可读信息：讲稿 + 课件页上认出来的文字，按时间交织。
///
/// 板书行标 `(板书)`：定义、公式、专有名词通常写在片子上而老师念的时候会省略或口误，
/// 讲稿则承载理解和例子——两类信息可信度不同，模型需要能区分。没有课件 OCR 时
/// 输出与从前完全一致（纯讲稿），所以对未提取课件的视频没有任何行为变化。
pub async fn lecture_context(db: &Db, video_id: &str) -> AppResult<String> {
    let lines = lecture_lines(db, video_id).await?;
    Ok(format_lines(&merge_speech(&lines)))
}

/// 讲稿 + 板书，按时间排好序的原始行（未合并）。
async fn lecture_lines(db: &Db, video_id: &str) -> AppResult<Vec<ContextLine>> {
    let spoken: Vec<(i64, String)> =
        sqlx::query_as("SELECT start_ms, text FROM transcripts WHERE video_id=? ORDER BY start_ms")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?;
    if spoken.is_empty() {
        return Err(AppError::NotFound(format!("no transcript for {video_id}")));
    }
    let slides: Vec<(i64, Option<String>)> = sqlx::query_as(
        "SELECT start_ms, ocr_text FROM slides WHERE video_id=? ORDER BY page_no, start_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;

    let mut lines: Vec<ContextLine> = spoken
        .into_iter()
        .map(|(start_ms, text)| ContextLine {
            start_ms,
            is_slide: false,
            text: text.trim().to_string(),
        })
        .collect();

    let mut seen: Vec<String> = Vec::new();
    for (start_ms, ocr_text) in slides {
        let Some(text) = ocr_text.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
            continue;
        };
        let fresh = new_slide_lines(&seen, text);
        if fresh.is_empty() {
            continue;
        }
        seen.extend(fresh.iter().cloned());
        lines.push(ContextLine {
            start_ms,
            is_slide: true,
            text: fresh.join(" / "),
        });
    }
    // 同一时刻先板书后讲稿；其余按时间。
    lines.sort_by(|a, b| {
        a.start_ms
            .cmp(&b.start_ms)
            .then(b.is_slide.cmp(&a.is_slide))
    });
    Ok(lines)
}

/// 合并讲稿的碎段。板书行不参与合并。
///
/// ASR 大约每 5 秒切一段，一节 90 分钟的课就有上千行，每行都带一个 `[mm:ss] ` 前缀——
/// 光前缀就占掉整份输入的四分之一，而笔记/出题/脑图根本不需要 5 秒粒度的时间锚点
/// （产物里的时间戳是给人点击跳转用的，几十秒完全够）。合并后前缀开销降到约七分之一。
///
/// 必须是纯函数且**结果确定**：五个 AI 任务共用同一份上下文才能命中前缀缓存，
/// 这里一旦引入任何随机/时间/迭代顺序相关的东西，缓存就废了。
fn merge_speech(lines: &[ContextLine]) -> Vec<ContextLine> {
    let mut out: Vec<ContextLine> = Vec::with_capacity(lines.len());
    for line in lines {
        if line.text.is_empty() {
            continue;
        }
        // 板书行原样保留：它们本来就稀疏，且 (板书) 标记要留在自己那一行上。
        if line.is_slide {
            out.push(line.clone());
            continue;
        }
        let can_extend = out.last().is_some_and(|last| {
            !last.is_slide
                && line.start_ms - last.start_ms < MERGE_WINDOW_MS
                && last.text.chars().count() + 1 + line.text.chars().count() <= MERGE_MAX_CHARS
        });
        if can_extend {
            let last = out.last_mut().expect("can_extend 保证非空");
            last.text.push(' ');
            last.text.push_str(&line.text);
        } else {
            out.push(line.clone());
        }
    }
    out
}

fn format_lines(lines: &[ContextLine]) -> String {
    let mut out = String::new();
    for line in lines {
        if line.text.is_empty() {
            continue;
        }
        let marker = if line.is_slide { " (板书)" } else { "" };
        out.push_str(&format!(
            "{}{} {}\n",
            stamp(line.start_ms),
            marker,
            line.text
        ));
    }
    out
}

/// LLM 偶尔会包代码围栏；剥掉再解析。
pub fn strip_code_fence(s: &str) -> &str {
    let t = s.trim();
    let t = t
        .strip_prefix("```json")
        .or_else(|| t.strip_prefix("```"))
        .unwrap_or(t);
    t.trim().strip_suffix("```").unwrap_or(t).trim()
}

/// 模型把 LaTeX（\(、\sqrt 等）放进 JSON 字符串时，常常没按 JSON 规则把反斜杠
/// 写成 \\，导致「invalid escape」。这里只把字符串内的「非法单反斜杠」补成 \\，
/// 合法转义（\" \\ \/ \b \f \n \r \t \u）原样保留。仅在严格解析失败后兜底调用。
pub fn repair_json_backslashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    let mut chars = input.chars().peekable();
    let mut in_string = false;
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                in_string = !in_string;
                out.push('"');
            }
            '\\' if in_string => match chars.peek() {
                Some('"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't' | 'u') => {
                    out.push('\\');
                    out.push(chars.next().unwrap());
                }
                _ => out.push_str("\\\\"),
            },
            _ => out.push(c),
        }
    }
    out
}

/// 宽松解析 LLM 返回的 JSON：先严格解析，失败再修复 LaTeX 反斜杠转义后重试。
/// 适用于含数学公式（LaTeX）的章节/出题等结构化输出。
pub fn parse_lenient_json<T: serde::de::DeserializeOwned>(content: &str) -> AppResult<T> {
    let cleaned = strip_code_fence(content);
    match serde_json::from_str(cleaned) {
        Ok(value) => Ok(value),
        Err(_) => serde_json::from_str(&repair_json_backslashes(cleaned)).map_err(AppError::Json),
    }
}

#[derive(Debug, Serialize, serde::Deserialize)]
pub struct ChapterDraft {
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

pub fn parse_chapters(content: &str) -> AppResult<Vec<ChapterDraft>> {
    let value: serde_json::Value = parse_lenient_json(content)?;
    let items = chapter_items(&value)?;
    let mut drafts = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let title = obj
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            continue;
        }
        let summary = obj
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let start_ms = read_chapter_ms(obj, &["start_ms", "startMs", "start", "begin_ms", "from"])
            .ok_or_else(|| {
                AppError::Pipeline(format!("章节「{title}」缺少可用的 start_ms（开始时间）"))
            })?;
        let end_ms = read_chapter_ms(obj, &["end_ms", "endMs", "end", "to"]).ok_or_else(|| {
            AppError::Pipeline(format!("章节「{title}」缺少可用的 end_ms（结束时间）"))
        })?;
        drafts.push(ChapterDraft {
            title: title.to_string(),
            summary,
            start_ms,
            end_ms: end_ms.max(start_ms),
        });
    }
    if drafts.is_empty() {
        return Err(AppError::Pipeline("章节结果里没有可用章节".into()));
    }
    drafts.sort_by_key(|draft| draft.start_ms);
    for index in 0..drafts.len().saturating_sub(1) {
        if drafts[index].end_ms <= drafts[index].start_ms {
            drafts[index].end_ms = drafts[index + 1].start_ms;
        }
    }
    Ok(drafts)
}

fn chapter_items(value: &serde_json::Value) -> AppResult<&Vec<serde_json::Value>> {
    match value {
        serde_json::Value::Array(items) => Ok(items),
        serde_json::Value::Object(map) => map
            .get("chapters")
            .or_else(|| map.get("items"))
            .and_then(|item| item.as_array())
            .ok_or_else(|| AppError::Pipeline("章节结果不是数组".into())),
        _ => Err(AppError::Pipeline("章节结果不是数组".into())),
    }
}

fn read_chapter_ms(obj: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(value) = obj.get(*key) else {
            continue;
        };
        if let Some(ms) = value.as_i64() {
            return Some(ms.max(0));
        }
        if let Some(ms) = value.as_u64() {
            return Some(ms.min(i64::MAX as u64) as i64);
        }
        if let Some(ms) = value.as_f64() {
            if ms.is_finite() {
                return Some(ms.max(0.0) as i64);
            }
        }
        if let Some(text) = value.as_str() {
            if let Ok(ms) = text.trim().parse::<i64>() {
                return Some(ms.max(0));
            }
            if let Some(ms) = crate::pipeline::concepts::parse_mmss(text) {
                return Some(ms);
            }
        }
    }
    None
}

/// 题型。模型偶尔会写成大写或带空格，统一按小写去空白匹配。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QuizKind {
    Single,
    Multi,
    Judge,
}

impl QuizKind {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "single" => Some(Self::Single),
            "multi" | "multiple" => Some(Self::Multi),
            "judge" | "boolean" | "truefalse" | "true_false" => Some(Self::Judge),
            _ => None,
        }
    }
}

/// 一道校验过的题。落库的就是这个结构序列化后的样子，前端拿到的字段形状因此有保证。
#[derive(Debug, Clone, Serialize)]
pub struct QuizQuestion {
    #[serde(rename = "type")]
    pub kind: QuizKind,
    pub stem: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    pub answer: QuizAnswer,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum QuizAnswer {
    Judge(bool),
    One(String),
    Many(Vec<String>),
}

/// 判断题的答案模型经常写成中文/英文字面量而不是布尔。这些都认，其余的丢。
fn parse_judge_answer(value: &serde_json::Value) -> Option<bool> {
    if let Some(flag) = value.as_bool() {
        return Some(flag);
    }
    match value.as_str()?.trim().to_lowercase().as_str() {
        "true" | "正确" | "对" | "是" | "yes" | "t" => Some(true),
        "false" | "错误" | "错" | "否" | "no" | "f" => Some(false),
        _ => None,
    }
}

fn non_empty_string(value: Option<&serde_json::Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn string_list(value: &serde_json::Value) -> Vec<String> {
    match value {
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| non_empty_string(Some(item)))
            .collect(),
        _ => non_empty_string(Some(value)).into_iter().collect(),
    }
}

/// 把一条原始 JSON 校验成一道题；形状不对返回 None（调用方丢掉这一条）。
///
/// 为什么要逐条校验：以前只看「顶层是不是数组」，`[{}]`、`stem: null`、
/// options 写成字符串这些全都能落库，前端直接当成合法题目渲染——`options.map`
/// 在字符串上就是 TypeError，整个出题面板白屏。模型输出不可信，这一层必须挡住。
fn validate_question(raw: &serde_json::Value) -> Option<QuizQuestion> {
    let kind = QuizKind::parse(raw.get("type")?.as_str()?)?;
    let stem = non_empty_string(raw.get("stem"))?;
    let answer_raw = raw.get("answer")?;
    let options: Vec<String> = raw.get("options").map(string_list).unwrap_or_default();

    let (options, answer) = match kind {
        // 判断题不需要选项；答案必须能归成布尔。
        QuizKind::Judge => (None, QuizAnswer::Judge(parse_judge_answer(answer_raw)?)),
        // 选择题至少要两个选项，否则不成其为选择题。
        QuizKind::Single | QuizKind::Multi => {
            if options.len() < 2 {
                return None;
            }
            let answers = string_list(answer_raw);
            if answers.is_empty() {
                return None;
            }
            let answer = if kind == QuizKind::Multi {
                QuizAnswer::Many(answers)
            } else {
                // 单选给了多个答案就取第一个，别把整道题丢掉。
                QuizAnswer::One(answers[0].clone())
            };
            (Some(options), answer)
        }
    };

    Some(QuizQuestion {
        kind,
        stem,
        options,
        answer,
        explanation: non_empty_string(raw.get("explanation")),
        ref_ms: raw
            .get("ref_ms")
            .and_then(serde_json::Value::as_i64)
            .filter(|ms| *ms >= 0),
    })
}

/// 逐题校验后落库。坏题丢掉、好题留下；一道都不剩才算失败——
/// 模型偶尔写坏一道，不该让整套题白生成。
pub fn validate_quiz_json(content: &str) -> AppResult<String> {
    let v: serde_json::Value = parse_lenient_json(content)?;
    let Some(items) = v.as_array() else {
        return Err(AppError::Other("quiz output is not a JSON array".into()));
    };
    let total = items.len();
    let questions: Vec<QuizQuestion> = items.iter().filter_map(validate_question).collect();
    if questions.len() < total {
        tracing::warn!(
            dropped = total - questions.len(),
            total,
            "出题结果里有形状不对的题目，已丢弃"
        );
    }
    if questions.is_empty() {
        return Err(AppError::Other("出题结果里没有一道形状合法的题目".into()));
    }
    serde_json::to_string(&questions).map_err(AppError::Json)
}

pub async fn store_chapters(db: &Db, video_id: &str, drafts: &[ChapterDraft]) -> AppResult<usize> {
    if drafts.is_empty() {
        return Err(AppError::Pipeline(
            "refusing to replace chapters with an empty result".into(),
        ));
    }
    let mut tx = db.pool.begin().await?;
    sqlx::query("DELETE FROM chapters WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    for (idx, d) in drafts.iter().enumerate() {
        sqlx::query(
            "INSERT INTO chapters(video_id,title,summary,start_ms,end_ms,order_index)
             VALUES (?,?,?,?,?,?)",
        )
        .bind(video_id)
        .bind(&d.title)
        .bind(&d.summary)
        .bind(d.start_ms)
        .bind(d.end_ms)
        .bind(idx as i64)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(drafts.len())
}

// ---------- 产物与讲稿的对应关系（用于标「已过期」） ----------

/// 有指纹记录的五种 AI 产物。
pub const TRACKED_ARTIFACTS: &[&str] = &["chapters", "summary", "notes", "quiz", "mindmap"];

/// 讲稿指纹。
///
/// 包一层而不是直接用 `String`：指纹和讲稿正文都是字符串，编译器不会拦住
/// 「把正文当指纹传进去」，而那个错误的后果是产物永远显示「已过期」——
/// 我自己就先踩了一次。
#[derive(Debug, Clone, PartialEq)]
pub struct Fingerprint(pub String);

/// 讲稿指纹：喂给模型的那份文本的 SHA-256 前 16 位。
///
/// 算的是**完整上下文**而不只是字幕表：课件页上认出来的板书文字本来就参与生成
/// （见 [`lecture_context`]），它变了产物同样该标过期。
pub fn context_fingerprint(context: &str) -> Fingerprint {
    let digest = format!("{:x}", Sha256::digest(context.as_bytes()));
    Fingerprint(digest[..16].to_string())
}

/// 记下这份产物是基于哪一版讲稿生成的，并同步更新版本化产物清单 `artifact_manifest`（Batch D）。
///
/// 传的是**原始讲稿**的指纹，不是实际送进模型的那份：长视频送的是提要稿，
/// 但「已过期」判断要跟着字幕和课件文字走，不能跟着我们内部的压缩结果走。
pub async fn record_artifact_source(
    db: &Db,
    video_id: &str,
    artifact: &str,
    fingerprint: &Fingerprint,
) -> AppResult<()> {
    record_artifact_manifest(db, video_id, artifact, fingerprint, "", &fingerprint.0, 0).await
}

pub async fn record_artifact_manifest(
    db: &Db,
    video_id: &str,
    artifact: &str,
    fingerprint: &Fingerprint,
    model_identity: &str,
    input_digest: &str,
    byte_size: usize,
) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO ai_artifact_sources(video_id,artifact,fingerprint,generated_at)
         VALUES (?,?,?,?)
         ON CONFLICT(video_id,artifact) DO UPDATE SET
           fingerprint=excluded.fingerprint, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(artifact)
    .bind(&fingerprint.0)
    .bind(now)
    .execute(&db.pool)
    .await?;

    let artifact_id = format!("{video_id}:{artifact}");
    let location = format!("db:{artifact}");
    sqlx::query(
        "INSERT INTO artifact_manifest(
            artifact_id, video_id, source_version, kind, recipe_version, model_identity,
            input_digest, generation, state, location, byte_size, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'ready', ?, ?, ?)
         ON CONFLICT(video_id, kind) DO UPDATE SET
            source_version = excluded.source_version,
            recipe_version = excluded.recipe_version,
            model_identity = excluded.model_identity,
            input_digest = excluded.input_digest,
            generation = artifact_manifest.generation + 1,
            state = 'ready',
            location = excluded.location,
            byte_size = excluded.byte_size,
            updated_at = excluded.updated_at",
    )
    .bind(&artifact_id)
    .bind(video_id)
    .bind(&fingerprint.0)
    .bind(artifact)
    .bind(CONTEXT_SCHEMA_VERSION)
    .bind(model_identity)
    .bind(input_digest)
    .bind(&location)
    .bind(byte_size as i64)
    .bind(now)
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 判断指定产物在当前 `fingerprint` 下是否已经完整就绪（供「继续处理」命中缓存跳过重复计费调用，
/// 手动「重新生成」命令仍直接调 `generate_*` 强制重算）。
pub async fn is_artifact_manifest_ready(
    db: &Db,
    video_id: &str,
    artifact: &str,
    fingerprint: &Fingerprint,
) -> bool {
    let manifest_ok: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM artifact_manifest
         WHERE video_id = ? AND kind = ? AND state = 'ready' AND source_version = ?
         UNION ALL
         SELECT 1 FROM ai_artifact_sources
         WHERE video_id = ? AND artifact = ? AND fingerprint = ?
         LIMIT 1",
    )
    .bind(video_id)
    .bind(artifact)
    .bind(&fingerprint.0)
    .bind(video_id)
    .bind(artifact)
    .bind(&fingerprint.0)
    .fetch_optional(&db.pool)
    .await
    .ok()
    .flatten();
    if manifest_ok.is_none() {
        return false;
    }
    let has_data: Option<i64> = match artifact {
        "chapters" => {
            sqlx::query_scalar("SELECT 1 FROM chapters WHERE video_id = ? LIMIT 1")
                .bind(video_id)
                .fetch_optional(&db.pool)
                .await
                .ok()
                .flatten()
        }
        "summary" => sqlx::query_scalar(
            "SELECT 1 FROM summaries WHERE video_id = ? AND TRIM(content_md) <> '' LIMIT 1",
        )
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten(),
        "notes" => sqlx::query_scalar(
            "SELECT 1 FROM notes WHERE video_id = ? AND ((content_md IS NOT NULL AND TRIM(content_md) <> '') OR (content_json IS NOT NULL AND TRIM(content_json) <> '')) LIMIT 1",
        )
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten(),
        "quiz" => {
            sqlx::query_scalar("SELECT 1 FROM quizzes WHERE video_id = ? LIMIT 1")
                .bind(video_id)
                .fetch_optional(&db.pool)
                .await
                .ok()
                .flatten()
        }
        "mindmap" => sqlx::query_scalar(
            "SELECT 1 FROM mindmaps WHERE video_id = ? AND TRIM(markmap_md) <> '' LIMIT 1",
        )
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await
        .ok()
        .flatten(),
        _ => None,
    };
    has_data.is_some()
}

/// 哪些产物是基于旧讲稿生成的。
///
/// 「已过期」只表示**内容来源变了**（字幕被改、课件补认了文字），不表示我们的 Prompt
/// 口径变了。曾经想把 Prompt 版本也算进指纹，让改过 Prompt 之后旧产物自动标过期，
/// 但那会让每次调 Prompt 都把所有视频的五个产物一次性标红——这个标记刚建立信任，
/// 一旦掺进「其实内容没问题、只是我们换了写法」的情形，用户就不会再认真看它了。
/// Prompt 口径变更属于版本说明该讲的事，不该挤进这个信号。
///
/// 没有指纹记录的产物**不算过期**：那是这套记录上线之前生成的，无从判断真伪，
/// 与其把所有人的历史产物一律标成过期，不如什么都不说。
pub async fn stale_artifacts(db: &Db, video_id: &str) -> AppResult<Vec<String>> {
    let current = match lecture_context(db, video_id).await {
        Ok(context) => context_fingerprint(&context),
        // 还没有字幕：没有可比对的基准，谈不上过期。
        Err(AppError::NotFound(_)) => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT artifact,fingerprint FROM ai_artifact_sources WHERE video_id=?")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?;
    let mut stale: Vec<String> = rows
        .into_iter()
        .filter(|(_, fingerprint)| fingerprint != &current.0)
        .map(|(artifact, _)| artifact)
        .collect();
    stale.sort();
    Ok(stale)
}

/// 讲稿口径版本。改变 `lecture_context` 输出（合并规则、板书格式…）时要加一，
/// 迁移逻辑据此判断是否需要改写已记录的指纹。
const CONTEXT_SCHEMA_VERSION: &str = "2";

const CONTEXT_SCHEMA_SETTING: &str = "ai_context_schema_version";

/// 未合并的旧口径讲稿。**只给指纹迁移用**，不要用于生成。
async fn legacy_lecture_context(db: &Db, video_id: &str) -> AppResult<String> {
    let lines = lecture_lines(db, video_id).await?;
    Ok(format_lines(&lines))
}

/// 讲稿口径变了之后，把仍然对得上的产物指纹改写成新口径。
///
/// 不做这一步的话：规范化改变了讲稿文本 → 所有已记录的指纹都对不上 → 用户打开任何
/// 视频都看到五个产物全标「已过期」，而内容其实没问题。「已过期」这个标记刚建立信任，
/// 第一次上线就全屏泛红会让它失去意义。
///
/// 判断方式是精确的，不是「一律当成没过期」：用**旧口径**重算当前字幕的指纹，
/// 与记录值比对——相等说明字幕自生成以来没变过，改写成新口径；不相等说明是真过期，
/// 原样留着（它与新指纹同样对不上，继续显示过期）。
pub async fn migrate_context_fingerprints(db: &Db) -> AppResult<usize> {
    let current: Option<String> =
        crate::commands::settings::get_setting(db, CONTEXT_SCHEMA_SETTING).await?;
    if current.as_deref() == Some(CONTEXT_SCHEMA_VERSION) {
        return Ok(0);
    }

    let videos: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT video_id FROM ai_artifact_sources")
            .fetch_all(&db.pool)
            .await?;
    let mut rewritten = 0usize;
    for video_id in videos {
        let (Ok(legacy), Ok(fresh)) = (
            legacy_lecture_context(db, &video_id).await,
            lecture_context(db, &video_id).await,
        ) else {
            continue; // 字幕已被删掉之类，跳过
        };
        let legacy_fingerprint = context_fingerprint(&legacy);
        let fresh_fingerprint = context_fingerprint(&fresh);
        let result = sqlx::query(
            "UPDATE ai_artifact_sources SET fingerprint=?
             WHERE video_id=? AND fingerprint=?",
        )
        .bind(&fresh_fingerprint.0)
        .bind(&video_id)
        .bind(&legacy_fingerprint.0)
        .execute(&db.pool)
        .await?;
        let _ = sqlx::query(
            "UPDATE artifact_manifest
             SET source_version=?, input_digest=?, recipe_version=?
             WHERE video_id=? AND source_version=?",
        )
        .bind(&fresh_fingerprint.0)
        .bind(&fresh_fingerprint.0)
        .bind(CONTEXT_SCHEMA_VERSION)
        .bind(&video_id)
        .bind(&legacy_fingerprint.0)
        .execute(&db.pool)
        .await;
        rewritten += result.rows_affected() as usize;
    }

    // 缓存的提要稿也按旧口径算过指纹，一律作废（内容会在下次需要时按新口径重做）。
    sqlx::query("DELETE FROM transcript_digests")
        .execute(&db.pool)
        .await?;
    let _ = sqlx::query("DELETE FROM chunk_results WHERE node_key='digest'")
        .execute(&db.pool)
        .await;
    crate::commands::settings::set_setting(db, CONTEXT_SCHEMA_SETTING, CONTEXT_SCHEMA_VERSION)
        .await?;
    Ok(rewritten)
}

// ---------- 输入预算与共享 PreparedLecture（P03, P05） ----------

/// 直接整篇送进 Prompt 的上限（字符）。绝大多数单节课在这以下。
const CONTEXT_BUDGET_CHARS: usize = 20_000;
/// 超预算时的分块大小。
const DIGEST_CHUNK_CHARS: usize = 12_000;
/// 每一块提要允许重试多少次。网络抖动用重试兜，而不是放宽「每块都要成功」这条要求。
#[cfg(not(test))]
const DIGEST_CHUNK_BACKOFF_SECS: &[u64] = &[2, 6, 15];
/// 测试里不真睡：**重试次数不变**（这才是被测的逻辑），只是不等。
#[cfg(test)]
const DIGEST_CHUNK_BACKOFF_SECS: &[u64] = &[0, 0, 0];

/// 单节课只读共享输入（P03）：一次性完成字幕 + 板书合并与指纹计算，供五个 AI 产物分支并发复用，
/// 避免五个分支重复查询数据库、重复合并文本、重复计算 SHA-256。
#[derive(Debug, Clone)]
pub struct PreparedLecture {
    pub video_id: String,
    pub full_context: String,
    pub fingerprint: Fingerprint,
}

pub async fn prepare_lecture(
    db: &Db,
    video_id: &str,
) -> AppResult<std::sync::Arc<PreparedLecture>> {
    let full_context = lecture_context(db, video_id).await?;
    let fingerprint = context_fingerprint(&full_context);
    Ok(std::sync::Arc::new(PreparedLecture {
        video_id: video_id.to_string(),
        full_context,
        fingerprint,
    }))
}

/// 送进各生成任务的讲稿，以及它所基于的**原始讲稿**指纹。
///
/// 指纹始终算在原始讲稿上，不是提要稿上：产物的「已过期」判断要跟着字幕和课件文字走，
/// 而不是跟着我们内部的压缩结果走。
#[derive(Debug, Clone)]
pub struct LectureInput {
    pub context: String,
    pub fingerprint: Fingerprint,
}

/// 步骤内进度上报：(0..=1 的完成度, 给用户看的一句话)。None 表示调用方不关心。
pub type Progress<'a> = Option<&'a (dyn Fn(f64, &str) + Send + Sync)>;

/// 报一次进度（没有回调就什么都不做）。
pub fn report(progress: Progress<'_>, at: f64, message: &str) {
    if let Some(sink) = progress {
        sink(at.clamp(0.0, 1.0), message);
    }
}

/// 把子步骤自己的 0..1 映射到父步骤进度条的 [from, to] 区间。
fn scoped<'a>(progress: Progress<'a>, from: f64, to: f64) -> impl Fn(f64, &str) + Send + Sync + 'a {
    move |fraction: f64, message: &str| {
        report(
            progress,
            from + (to - from) * fraction.clamp(0.0, 1.0),
            message,
        );
    }
}

const AT_CONTEXT: f64 = 0.05;
const AT_REQUEST: f64 = 0.55;
const AT_PARSE: f64 = 0.85;
const AT_STORE: f64 = 0.95;

fn digest_inflight_lock(video_id: &str, fingerprint: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    static LOCKS: OnceLock<Mutex<HashMap<(String, String), std::sync::Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    if guard.len() > 256 {
        guard.clear();
    }
    guard
        .entry((video_id.to_string(), fingerprint.to_string()))
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// 基于已准备好的 `PreparedLecture` 获取符合上下文预算的输入（短片零拷贝/零查询直接返回，
/// 长片通过进程内单飞锁 + 分块持久化缓存确保并发分支只生成一次提要稿）。
pub async fn budgeted_context_from_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    prepared: &PreparedLecture,
    progress: Progress<'_>,
) -> AppResult<LectureInput> {
    if prepared.full_context.chars().count() <= CONTEXT_BUDGET_CHARS {
        return Ok(LectureInput {
            context: prepared.full_context.clone(),
            fingerprint: prepared.fingerprint.clone(),
        });
    }

    let lock = digest_inflight_lock(&prepared.video_id, &prepared.fingerprint.0);
    let _guard = lock.lock().await;

    if let Some(cached) = cached_digest(db, &prepared.video_id, &prepared.fingerprint.0).await? {
        return Ok(LectureInput {
            context: cached,
            fingerprint: prepared.fingerprint.clone(),
        });
    }

    let digest = build_digest(
        db,
        provider,
        model,
        &prepared.video_id,
        &prepared.fingerprint.0,
        &prepared.full_context,
        progress,
    )
    .await?;
    sqlx::query(
        "INSERT INTO transcript_digests(video_id,fingerprint,content,generated_at)
         VALUES (?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET
           fingerprint=excluded.fingerprint, content=excluded.content,
           generated_at=excluded.generated_at",
    )
    .bind(&prepared.video_id)
    .bind(&prepared.fingerprint.0)
    .bind(&digest)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;

    Ok(LectureInput {
        context: digest,
        fingerprint: prepared.fingerprint.clone(),
    })
}

/// 取一份送得进模型的讲稿。
pub async fn budgeted_context(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<LectureInput> {
    let prepared = prepare_lecture(db, video_id).await?;
    budgeted_context_from_prepared(db, provider, model, &prepared, progress).await
}

async fn cached_digest(db: &Db, video_id: &str, fingerprint: &str) -> AppResult<Option<String>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT fingerprint,content FROM transcript_digests WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    Ok(row
        .filter(|(stored, _)| stored == fingerprint)
        .map(|(_, content)| content))
}

fn short_hash(text: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
    digest[..16].to_string()
}

/// 按课件换页（`(板书)` 行）与自然段落边界切分长讲稿，并在后续分块头部附上简短只读前文衔接（§5.4）。
///
/// 规则：
/// 1. 当当前分块已累计达到 `max_chars * 3 / 4` 且遇到新的 `(板书)` 换页行时，优先在换页前切开，避免把同一页推导切碎；
/// 2. 否则在不超过 `max_chars` 的行边界切分；单行超长时退回字符切分；
/// 3. 从第 2 块起，在块首附上上一块末尾一行的只读衔接提示（最多 120 字符），避免跨块例题或公式丢失指代。
pub fn split_lecture_on_boundaries(full: &str, max_chars: usize) -> Vec<String> {
    let trimmed = full.trim();
    if trimmed.is_empty() || max_chars == 0 {
        return Vec::new();
    }
    if trimmed.chars().count() <= max_chars {
        return vec![trimmed.to_string()];
    }

    let soft_slide_split = (max_chars * 3) / 4;
    let mut raw_chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_chars = 0usize;

    for line in trimmed.lines() {
        let line = line.trim_end();
        if line.is_empty() {
            continue;
        }
        let line_chars = line.chars().count();
        let is_slide_boundary = line.contains(" (板书) ");

        if current_chars > 0
            && ((is_slide_boundary && current_chars >= soft_slide_split)
                || current_chars + 1 + line_chars > max_chars)
        {
            raw_chunks.push(std::mem::take(&mut current));
            current_chars = 0;
        }

        if line_chars > max_chars {
            if !current.is_empty() {
                raw_chunks.push(std::mem::take(&mut current));
                current_chars = 0;
            }
            for piece in crate::pipeline::rag::split_by_chars(line, max_chars) {
                if !piece.trim().is_empty() {
                    raw_chunks.push(piece);
                }
            }
            continue;
        }

        if !current.is_empty() {
            current.push('\n');
            current_chars += 1;
        }
        current.push_str(line);
        current_chars += line_chars;
    }
    if !current.is_empty() {
        raw_chunks.push(current);
    }

    let mut out = Vec::with_capacity(raw_chunks.len());
    let mut prev_tail: Option<String> = None;
    for chunk in raw_chunks {
        let tail_line = chunk
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .map(|l| l.chars().take(120).collect::<String>());
        if let Some(prev) = &prev_tail {
            out.push(format!(
                "[前文衔接（只读参考，勿重复摘录）] {prev}\n{chunk}"
            ));
        } else {
            out.push(chunk);
        }
        prev_tail = tail_line;
    }
    out
}

/// 分块压缩（P05, §5.4）：
/// 1. 优先按课件换页与段落边界切分（带只读邻接衔接）；
/// 2. 每一块校验非空后立即写入 `chunk_results`（按 `video_id + node_key + source_range + chunk_key + input_digest` 索引），
///    若最后一块因网络抖动失败，下次重试直接复用前面已落库的分块，不再整份推倒重算；
/// 3. 未命中的分块以受控并发（`DIGEST_AND_REVIEW_CONCURRENCY = 2`）在全局调度器配额下执行，
///    完成后严格按 `chunk_idx` 顺序拼接；若拼接后仍超出 `CONTEXT_BUDGET_CHARS`，执行有界二层归并，禁止硬截断尾部。
async fn build_digest(
    db: &Db,
    fallback_provider: &Provider,
    fallback_model: &str,
    video_id: &str,
    source_version: &str,
    full: &str,
    progress: Progress<'_>,
) -> AppResult<String> {
    let routed = crate::commands::ai::resolved_provider_for_db(db, AiTask::Digest).await?;
    let (provider, model, profile_id) = match &routed {
        Some(resolved) => (
            &resolved.provider,
            resolved.model.as_str(),
            Some(resolved.profile_id.as_str()),
        ),
        None => (fallback_provider, fallback_model, None),
    };

    let chunks = split_lecture_on_boundaries(full, DIGEST_CHUNK_CHARS);
    if chunks.is_empty() {
        return Err(AppError::Other("讲稿为空，无法生成提要".into()));
    }
    let level1 = digest_chunk_batch(
        db,
        provider,
        model,
        profile_id,
        video_id,
        source_version,
        "digest",
        chunks,
        progress,
    )
    .await?;

    // 有界分层归并（§5.4）：当超长视频的一层分块提要拼接后仍超过 CONTEXT_BUDGET_CHARS 时，
    // 按同样规则做第二层归并（缓存于 node_key='digest_l2'），保留 [mm:ss] 锚点且绝不硬截断尾部。
    if level1.chars().count() > CONTEXT_BUDGET_CHARS {
        let l2_chunks = split_lecture_on_boundaries(&level1, DIGEST_CHUNK_CHARS);
        if l2_chunks.len() > 1 {
            return digest_chunk_batch(
                db,
                provider,
                model,
                profile_id,
                video_id,
                source_version,
                "digest_l2",
                l2_chunks,
                progress,
            )
            .await;
        }
    }
    Ok(level1)
}

async fn digest_chunk_batch(
    db: &Db,
    provider: &Provider,
    model: &str,
    profile_id: Option<&str>,
    video_id: &str,
    source_version: &str,
    node_key: &str,
    chunks: Vec<String>,
    progress: Progress<'_>,
) -> AppResult<String> {
    use futures_util::stream::StreamExt;
    use std::sync::atomic::{AtomicBool, Ordering};

    let total = chunks.len();
    let cached_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT chunk_key, input_digest, payload_ref
         FROM chunk_results
         WHERE video_id = ? AND node_key = ? AND source_range = ?",
    )
    .bind(video_id)
    .bind(node_key)
    .bind(source_version)
    .fetch_all(&db.pool)
    .await
    .unwrap_or_default();
    let mut cached_by_idx: std::collections::HashMap<usize, (String, String)> = cached_rows
        .into_iter()
        .filter_map(|(key, hash, payload)| {
            key.parse::<usize>()
                .ok()
                .filter(|_| !payload.trim().is_empty())
                .map(|i| (i, (hash, payload)))
        })
        .collect();

    let halted = std::sync::Arc::new(AtomicBool::new(false));
    let indexed_chunks: Vec<(usize, String, String, Option<String>)> = chunks
        .into_iter()
        .enumerate()
        .map(|(index, chunk)| {
            let c_hash = short_hash(&chunk);
            let cached = cached_by_idx
                .remove(&index)
                .filter(|(stored_hash, _)| stored_hash == &c_hash)
                .map(|(_, text)| text);
            (index, chunk, c_hash, cached)
        })
        .collect();

    let mut stream = futures_util::stream::iter(indexed_chunks)
        .map(|(index, chunk, chunk_hash, cached)| {
            let halted = std::sync::Arc::clone(&halted);
            async move {
                if let Some(existing) = cached {
                    return Ok::<(usize, String), (usize, AppError)>((index, existing));
                }
                if halted.load(Ordering::SeqCst) {
                    return Err((
                        index,
                        AppError::Other("前序分块已因永久或账号错误中止".into()),
                    ));
                }
                match digest_one_chunk(provider, model, &chunk).await {
                    Ok(text) => {
                        let now = chrono::Utc::now().timestamp_millis();
                        let _ = sqlx::query(
                            "INSERT INTO chunk_results (
                                video_id, node_key, chunk_key, source_range,
                                input_digest, payload_ref, validated_at
                             )
                             VALUES (?, ?, ?, ?, ?, ?, ?)
                             ON CONFLICT(video_id, node_key, chunk_key) DO UPDATE SET
                                source_range = excluded.source_range,
                                input_digest = excluded.input_digest,
                                payload_ref = excluded.payload_ref,
                                validated_at = excluded.validated_at",
                        )
                        .bind(video_id)
                        .bind(node_key)
                        .bind(index.to_string())
                        .bind(source_version)
                        .bind(&chunk_hash)
                        .bind(&text)
                        .bind(now)
                        .execute(&db.pool)
                        .await;
                        Ok((index, text))
                    }
                    Err(error) => {
                        if error.is_permanent() || error.is_account_failure() {
                            halted.store(true, Ordering::SeqCst);
                        }
                        Err((index, error))
                    }
                }
            }
        })
        .buffered(crate::scheduler::DIGEST_AND_REVIEW_CONCURRENCY);

    let mut completed_parts: Vec<(usize, String)> = Vec::with_capacity(total);
    let mut first_error: Option<(usize, AppError)> = None;
    while let Some(item) = stream.next().await {
        match item {
            Ok((index, text)) => {
                completed_parts.push((index, text));
                let done = completed_parts.len();
                report(
                    progress,
                    done as f64 / total as f64,
                    &format!("压缩长讲稿 {done}/{total} 块"),
                );
            }
            Err((index, error)) => {
                let replace = match &first_error {
                    None => true,
                    Some((_, prev)) => {
                        !prev.is_permanent() && (error.is_permanent() || error.is_account_failure())
                    }
                };
                if replace {
                    first_error = Some((index, error));
                }
            }
        }
    }

    if let Some((index, error)) = first_error {
        return Err(error
            .rewrap(format!(
                "讲稿提要第 {}/{total} 块失败，整份作废（缺一块会让五个产物都漏掉那一段）：{error}",
                index + 1
            ))
            .with_account_profile(profile_id));
    }
    if completed_parts.len() != total {
        return Err(AppError::Pipeline(format!(
            "讲稿提要块数不完整（{}/{total}），整份作废",
            completed_parts.len()
        )));
    }
    completed_parts.sort_by_key(|(index, _)| *index);
    let parts: Vec<String> = completed_parts.into_iter().map(|(_, text)| text).collect();
    Ok(parts.join("\n\n"))
}

/// 压一块，失败重试。空回复也算失败——它和「跳过这一块」是一样的后果。
async fn digest_one_chunk(provider: &Provider, model: &str, chunk: &str) -> AppResult<String> {
    let mut attempt = 0u32;
    loop {
        let outcome = {
            let _permit = crate::scheduler::ResourceScheduler::global()
                .acquire_background_llm(model)
                .await;
            provider
                .complete(&crate::llm::prompts::digest_request(model, chunk))
                .await
        }
        .and_then(|response| {
            let text = response.content.trim().to_string();
            if text.is_empty() {
                Err(AppError::Other("模型对这一块返回了空提要".into()))
            } else {
                Ok(text)
            }
        });
        match outcome {
            Ok(text) => return Ok(text),
            // 余额不足、密钥不对这类错误再等三轮也是同一句话。退避是为抖动准备的，
            // 拿它去撞一个 402，只是让整份提要多花二十多秒才宣告失败。
            Err(error) if error.is_permanent() => return Err(error),
            Err(error) if (attempt as usize) < DIGEST_CHUNK_BACKOFF_SECS.len() => {
                let backoff =
                    std::time::Duration::from_secs(DIGEST_CHUNK_BACKOFF_SECS[attempt as usize]);
                tracing::warn!(
                    attempt = attempt + 1,
                    %error,
                    "讲稿分块提要失败，{backoff:?} 后重试"
                );
                tokio::time::sleep(backoff).await;
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

async fn resolve_lecture_input(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<LectureInput> {
    match prepared {
        Some(prep) => budgeted_context_from_prepared(db, provider, model, prep, progress).await,
        None => budgeted_context(db, provider, model, video_id, progress).await,
    }
}

pub async fn generate_chapters(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<usize> {
    generate_chapters_with_prepared(db, provider, model, video_id, None, progress).await
}

pub async fn generate_chapters_with_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<usize> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input =
        resolve_lecture_input(db, provider, model, video_id, prepared, Some(&prep)).await?;
    let transcript = &input.context;
    let req = crate::llm::prompts::chapters_request(model, transcript);
    report(progress, AT_REQUEST, "正在请求模型划分章节");
    let resp = {
        let _permit = crate::scheduler::ResourceScheduler::global()
            .acquire_background_llm(model)
            .await;
        provider.complete(&req).await?
    };
    report(progress, AT_PARSE, "解析章节");
    let drafts = match parse_chapters(&resp.content) {
        Ok(drafts) => drafts,
        Err(error) => {
            tracing::warn!("章节第一次解析失败，要求模型补上时间: {error}");
            let mut retry = req.clone();
            retry
                .messages
                .push(crate::llm::ChatMessage::assistant(resp.content));
            retry.messages.push(crate::llm::ChatMessage::user(
                "上面的 JSON 不能用。每一项都必须带整数 start_ms 和 end_ms（毫秒）。\
                 用讲稿行首的 [mm:ss] 换算，不要省略时间，不要改成别的字段名。\
                 只重新输出 JSON 数组。",
            ));
            let retried = {
                let _permit = crate::scheduler::ResourceScheduler::global()
                    .acquire_background_llm(model)
                    .await;
                provider.complete(&retry).await?
            };
            parse_chapters(&retried.content)?
        }
    };
    report(progress, AT_STORE, "写入章节");
    let count = store_chapters(db, video_id, &drafts).await?;
    let input_digest = short_hash(transcript);
    let byte_size = serde_json::to_string(&drafts)
        .map(|s| s.len())
        .unwrap_or(0);
    record_artifact_manifest(
        db,
        video_id,
        "chapters",
        &input.fingerprint,
        model,
        &input_digest,
        byte_size,
    )
    .await?;
    Ok(count)
}

pub async fn generate_quiz(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    generate_quiz_with_prepared(db, provider, model, video_id, None, progress).await
}

pub async fn generate_quiz_with_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input =
        resolve_lecture_input(db, provider, model, video_id, prepared, Some(&prep)).await?;
    let transcript = &input.context;
    let req = crate::llm::prompts::quiz_request(model, transcript);
    report(progress, AT_REQUEST, "正在请求模型出题");
    let resp = {
        let _permit = crate::scheduler::ResourceScheduler::global()
            .acquire_background_llm(model)
            .await;
        provider.complete(&req).await?
    };
    report(progress, AT_PARSE, "校验题目");
    let json = validate_quiz_json(&resp.content)?;
    let byte_size = json.len();
    report(progress, AT_STORE, "写入题库");
    sqlx::query(
        "INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET questions_json=excluded.questions_json, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(json)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    let input_digest = short_hash(transcript);
    record_artifact_manifest(
        db,
        video_id,
        "quiz",
        &input.fingerprint,
        model,
        &input_digest,
        byte_size,
    )
    .await?;
    Ok(())
}

pub async fn generate_mindmap(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    generate_mindmap_with_prepared(db, provider, model, video_id, None, progress).await
}

pub async fn generate_mindmap_with_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input =
        resolve_lecture_input(db, provider, model, video_id, prepared, Some(&prep)).await?;
    let transcript = &input.context;
    let req = crate::llm::prompts::mindmap_request(model, transcript);
    report(progress, AT_REQUEST, "正在请求模型生成脑图");
    let md = {
        let _permit = crate::scheduler::ResourceScheduler::global()
            .acquire_background_llm(model)
            .await;
        provider.complete(&req).await?.content
    };
    report(progress, AT_STORE, "写入脑图");
    let md = strip_code_fence(&md).to_string();
    let byte_size = md.len();
    sqlx::query(
        "INSERT INTO mindmaps(video_id,markmap_md,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET markmap_md=excluded.markmap_md, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(md)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    let input_digest = short_hash(transcript);
    record_artifact_manifest(
        db,
        video_id,
        "mindmap",
        &input.fingerprint,
        model,
        &input_digest,
        byte_size,
    )
    .await?;
    Ok(())
}

pub async fn generate_summary(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    generate_summary_with_prepared(db, provider, model, video_id, None, progress).await
}

pub async fn generate_summary_with_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input =
        resolve_lecture_input(db, provider, model, video_id, prepared, Some(&prep)).await?;
    let transcript = &input.context;
    let req = crate::llm::prompts::summary_request(model, transcript);
    report(progress, AT_REQUEST, "正在请求模型写摘要");
    let md = {
        let _permit = crate::scheduler::ResourceScheduler::global()
            .acquire_background_llm(model)
            .await;
        provider.complete(&req).await?.content
    };
    report(progress, AT_STORE, "写入摘要");
    let md = strip_code_fence(&md).to_string();
    let byte_size = md.len();
    sqlx::query(
        "INSERT INTO summaries(video_id,content_md,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET content_md=excluded.content_md, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(md)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    let input_digest = short_hash(transcript);
    record_artifact_manifest(
        db,
        video_id,
        "summary",
        &input.fingerprint,
        model,
        &input_digest,
        byte_size,
    )
    .await?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NotesEditSnapshot {
    row_exists: bool,
    content_json: Option<String>,
    user_edited_at: Option<i64>,
}

fn notes_edit_snapshot_from_row(row: Option<(Option<String>, Option<i64>)>) -> NotesEditSnapshot {
    match row {
        Some((content_json, user_edited_at)) => NotesEditSnapshot {
            row_exists: true,
            content_json,
            user_edited_at,
        },
        None => NotesEditSnapshot {
            row_exists: false,
            content_json: None,
            user_edited_at: None,
        },
    }
}

async fn capture_notes_edit_snapshot(db: &Db, video_id: &str) -> AppResult<NotesEditSnapshot> {
    let row = sqlx::query_as("SELECT content_json,user_edited_at FROM notes WHERE video_id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?;
    Ok(notes_edit_snapshot_from_row(row))
}

async fn store_generated_notes_if_unchanged(
    db: &Db,
    video_id: &str,
    markdown: &str,
    expected: &NotesEditSnapshot,
    generated_at: i64,
) -> AppResult<()> {
    // The model can run for minutes. Take the SQLite write lock before the final
    // read so no manual save can slip between the comparison and replacement.
    let mut tx = db.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current = notes_edit_snapshot_from_row(
        sqlx::query_as("SELECT content_json,user_edited_at FROM notes WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&mut *tx)
            .await?,
    );
    if &current != expected {
        return Err(AppError::Other(
            "笔记在生成期间已被修改，已保留新的人工编辑；本次生成结果未覆盖笔记，请确认后重试"
                .into(),
        ));
    }

    let result = if current.row_exists {
        sqlx::query(
            "UPDATE notes
             SET content_md=?, ai_generated_at=?, content_json=NULL
             WHERE video_id=?",
        )
        .bind(markdown)
        .bind(generated_at)
        .bind(video_id)
        .execute(&mut *tx)
        .await?
    } else {
        sqlx::query("INSERT INTO notes(video_id,content_md,ai_generated_at) VALUES (?,?,?)")
            .bind(video_id)
            .bind(markdown)
            .bind(generated_at)
            .execute(&mut *tx)
            .await?
    };
    if result.rows_affected() != 1 {
        return Err(AppError::Other(
            "笔记在生成期间已变化，本次生成结果未写入".into(),
        ));
    }
    tx.commit().await?;
    Ok(())
}

pub async fn generate_notes(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    generate_notes_with_prepared(db, provider, model, video_id, None, progress).await
}

pub async fn generate_notes_with_prepared(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    prepared: Option<&PreparedLecture>,
    progress: Progress<'_>,
) -> AppResult<()> {
    // Capture only the user-owned fields. AI metadata may legitimately change in
    // parallel, but any manual note save during this request must win.
    let edit_snapshot = capture_notes_edit_snapshot(db, video_id).await?;
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input =
        resolve_lecture_input(db, provider, model, video_id, prepared, Some(&prep)).await?;
    let transcript = &input.context;
    let req = crate::llm::prompts::notes_request(model, transcript);
    report(progress, AT_REQUEST, "正在请求模型整理笔记");
    let md = {
        let _permit = crate::scheduler::ResourceScheduler::global()
            .acquire_background_llm(model)
            .await;
        provider.complete(&req).await?.content
    };
    report(progress, AT_STORE, "写入笔记");
    let md = strip_code_fence(&md).to_string();
    let byte_size = md.len();
    let now = chrono::Utc::now().timestamp_millis();
    store_generated_notes_if_unchanged(db, video_id, &md, &edit_snapshot, now).await?;
    let input_digest = short_hash(transcript);
    record_artifact_manifest(
        db,
        video_id,
        "notes",
        &input.fingerprint,
        model,
        &input_digest,
        byte_size,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use tempfile::tempdir;

    async fn seed_video_with_transcript() -> (Db, String, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = add_local_video(&db, &course.id, vpath, None).await.unwrap();
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,0,5000,?)",
        )
        .bind(&video.id)
        .bind("讲解第一部分")
        .execute(&db.pool)
        .await
        .unwrap();
        (db, video.id, dir)
    }

    #[test]
    fn new_slide_lines_drops_lines_already_seen() {
        // 递进式动画：第二页只是多出一条，重复的两行不该再进上下文。
        let previous = vec!["贝叶斯定理".to_string(), "先验与后验".to_string()];
        assert_eq!(
            new_slide_lines(&previous, "贝叶斯定理\n先验与后验\n似然函数\n\n  "),
            vec!["似然函数".to_string()]
        );
        assert!(new_slide_lines(&previous, "先验与后验").is_empty());
    }

    #[tokio::test]
    async fn lecture_context_interleaves_slide_text_with_speech() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,1,65000,70000,?)",
        )
        .bind(&vid)
        .bind("这里说到似然")
        .execute(&db.pool)
        .await
        .unwrap();
        for (page, start_ms, text) in [
            (0_i64, 0_i64, "贝叶斯定理\n先验与后验"),
            // 第二页含上一页重复行 + 新增行；重复的不应再出现。
            (1, 65_000, "先验与后验\n似然函数"),
            // 空 OCR（判废或没认过）的页直接跳过，不留空行。
            (2, 90_000, ""),
        ] {
            sqlx::query(
                "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
                 VALUES (?,?,?,NULL,?,?)",
            )
            .bind(&vid)
            .bind(format!("/tmp/{page}.jpg"))
            .bind(start_ms)
            .bind(page)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let context = lecture_context(&db, &vid).await.unwrap();
        let lines: Vec<&str> = context.lines().collect();
        // 同一时刻先板书后讲稿：先看见写了什么，再看讲解。
        assert_eq!(lines[0], "[00:00] (板书) 贝叶斯定理 / 先验与后验");
        assert_eq!(lines[1], "[00:00] 讲解第一部分");
        assert_eq!(lines[2], "[01:05] (板书) 似然函数");
        assert_eq!(lines[3], "[01:05] 这里说到似然");
        assert_eq!(lines.len(), 4);
    }

    /// 造一份超出输入预算的讲稿（很多行，每行带时间戳）。
    async fn seed_long_transcript(db: &Db, video_id: &str, lines: usize) {
        for idx in 1..=lines {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(video_id)
            .bind(idx as i64)
            .bind((idx * 5_000) as i64)
            .bind((idx * 5_000 + 4_000) as i64)
            .bind("这一句是为了把讲稿撑到超过输入预算而反复出现的内容".repeat(3))
            .execute(&db.pool)
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn speech_lines_merge_into_blocks_but_slides_do_not() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 每 5 秒一句（ASR 的真实粒度），跨过 45 秒窗口。
        for (idx, start) in [(1_i64, 5_000_i64), (2, 10_000), (3, 15_000), (4, 60_000)] {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&vid)
            .bind(idx)
            .bind(start)
            .bind(start + 4_000)
            .bind(format!("第{idx}句"))
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
             VALUES (?,?,12000,NULL,0,?)",
        )
        .bind(&vid)
        .bind("/tmp/p0.jpg")
        .bind("板书内容")
        .execute(&db.pool)
        .await
        .unwrap();

        let lines: Vec<String> = lecture_context(&db, &vid)
            .await
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();

        // 0/5/10 秒三句并进一块（块首时间戳）；板书行自成一行、不被合并；
        // 12 秒之后的讲稿重新起块（板书打断了合并）；60 秒那句超出 45 秒窗口，另起一块。
        assert_eq!(lines[0], "[00:00] 讲解第一部分 第1句 第2句");
        assert_eq!(lines[1], "[00:12] (板书) 板书内容");
        assert_eq!(lines[2], "[00:15] 第3句");
        assert_eq!(lines[3], "[01:00] 第4句");
        assert_eq!(lines.len(), 4);
    }

    #[tokio::test]
    async fn merging_is_deterministic() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 40).await;
        // 前缀缓存的前提：同一份输入永远产出逐字节相同的上下文。
        let a = lecture_context(&db, &vid).await.unwrap();
        let b = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(a, b);
        assert_eq!(context_fingerprint(&a), context_fingerprint(&b));
    }

    #[tokio::test]
    async fn the_schema_migration_keeps_unchanged_products_out_of_the_stale_list() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 20).await;
        // 模拟升级前的记录：指纹按**旧口径**（未合并）算。
        let legacy = legacy_lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&legacy))
            .await
            .unwrap();
        // 新口径下它对不上，所以升级后本来会被标成过期。
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["summary".to_string()]
        );

        assert_eq!(migrate_context_fingerprints(&db).await.unwrap(), 1);
        assert!(
            stale_artifacts(&db, &vid).await.unwrap().is_empty(),
            "字幕没变过的产物不该因为我们换了讲稿口径而被标成过期"
        );
        // 只跑一次。
        assert_eq!(migrate_context_fingerprints(&db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn the_schema_migration_leaves_genuinely_stale_products_alone() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 20).await;
        // 记录一份「既不是旧口径也不是新口径」的指纹：代表产物生成之后字幕真的改过。
        record_artifact_source(&db, &vid, "notes", &Fingerprint("stale0000000000".into()))
            .await
            .unwrap();

        migrate_context_fingerprints(&db).await.unwrap();

        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["notes".to_string()],
            "真过期的产物不该被迁移顺手洗白"
        );
    }

    #[tokio::test]
    async fn a_short_lecture_is_sent_whole() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let provider = Provider::Mock {
            canned: "不该被用到".into(),
        };
        let input = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        // 短片不压缩：内容与讲稿逐字相同（这也是五个任务命中前缀缓存的前提）。
        assert_eq!(input.context, lecture_context(&db, &vid).await.unwrap());
    }

    #[tokio::test]
    async fn a_long_lecture_falls_back_to_a_cached_digest() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let full = lecture_context(&db, &vid).await.unwrap();
        assert!(
            full.chars().count() > CONTEXT_BUDGET_CHARS,
            "这份讲稿要超预算才测得到分块提要"
        );
        let provider = Provider::Mock {
            canned: "要点：这一块讲了什么。".into(),
        };

        let first = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert!(first.context.chars().count() < full.chars().count());
        // 指纹算在**原始讲稿**上：产物过期要跟字幕走，不跟我们内部的压缩结果走。
        assert_eq!(first.fingerprint, context_fingerprint(&full));

        // 第二次必须命中缓存：不缓存的话五个任务各压一轮，比原来更贵。
        let stored: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_digests WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored, 1);
        let second = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(second.context, first.context);
    }

    fn failing_provider(permanent: bool, message: &str) -> Provider {
        Provider::Failing {
            permanent,
            message: message.into(),
            calls: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    #[tokio::test]
    async fn a_permanent_failure_is_not_retried() {
        // 真实遇到的：402 Insufficient Balance。退避重试是为网络抖动准备的，
        // 拿它去撞一个余额不足，只是让用户白等三轮，最后拿到同一句话。
        let provider = failing_provider(true, "OpenAI 402 Payment Required: Insufficient Balance");

        let error = digest_one_chunk(&provider, "m", "一块讲稿")
            .await
            .unwrap_err();

        assert!(error.is_permanent());
        assert_eq!(provider.call_count(), 1, "余额不足不该重试");
    }

    #[tokio::test]
    async fn a_transient_failure_still_gets_its_full_retry_budget() {
        // 反过来也要守住：别为了「失败快」把抖动重试一并砍掉——
        // 那正是「缺一块整份作废」赖以成立的前提。
        let provider = failing_provider(false, "OpenAI 503: upstream unavailable");

        let error = digest_one_chunk(&provider, "m", "一块讲稿")
            .await
            .unwrap_err();

        assert!(!error.is_permanent());
        assert_eq!(
            provider.call_count(),
            1 + DIGEST_CHUNK_BACKOFF_SECS.len(),
            "首次加上每一档退避，一次都不能少"
        );
    }

    #[tokio::test]
    async fn a_permanent_failure_stays_permanent_after_being_wrapped() {
        // build_digest 会给错误加一句「第几块失败、整份作废」。这层包装如果把分类
        // 丢了，流水线就看不出这是账号问题，会接着把剩下四个任务各撞一遍同样的 402。
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let provider = failing_provider(true, "OpenAI 402 Payment Required: Insufficient Balance");

        let error = match budgeted_context(&db, &provider, "m", &vid, None).await {
            Err(error) => error,
            Ok(_) => panic!("每一块都失败，不该交付提要"),
        };

        assert!(error.to_string().contains("整份作废"), "说明文字要保留");
        assert!(error.is_permanent(), "包装之后仍然是「重试没用」");
    }

    #[tokio::test]
    async fn a_digest_missing_even_one_chunk_is_not_delivered() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        // Mock 一律回空串：每一块都算失败。原来门槛是「八成成功即交付」，
        // 于是缺一整段内容的提要仍会被五个下游产物复用，界面上看不出来。
        let provider = Provider::Mock { canned: " ".into() };

        let result = budgeted_context(&db, &provider, "m", &vid, None).await;

        assert!(result.is_err(), "有块失败就该整份作废");
        let stored: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_digests WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored, 0, "失败的提要不该落库，否则下次直接读到残缺版本");
    }

    #[tokio::test]
    async fn a_changed_transcript_invalidates_the_cached_digest() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let provider = Provider::Mock {
            canned: "旧提要".into(),
        };
        let before = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();

        sqlx::query("UPDATE transcripts SET text=? WHERE video_id=? AND segment_idx=1")
            .bind("改过的一句")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();

        let provider = Provider::Mock {
            canned: "新提要".into(),
        };
        let after = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_ne!(after.fingerprint, before.fingerprint);
        assert!(after.context.contains("新提要"), "指纹不匹配就该重做提要");
    }

    #[tokio::test]
    async fn editing_the_transcript_marks_the_products_stale() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let context = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&context))
            .await
            .unwrap();
        record_artifact_source(&db, &vid, "quiz", &context_fingerprint(&context))
            .await
            .unwrap();

        // 讲稿没动：两份产物都还算数。
        assert!(stale_artifacts(&db, &vid).await.unwrap().is_empty());

        // 人工改了一句字幕（或重跑了 AI 纠错）。摘要和题库讲的还是旧稿的内容，
        // 界面上却看不出来——这正是要标出来的情况。
        sqlx::query("UPDATE transcripts SET text=? WHERE video_id=?")
            .bind("改过的一句")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["quiz".to_string(), "summary".to_string()]
        );

        // 重新生成其中一份：它回到最新，另一份仍然过期。
        let fresh = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&fresh))
            .await
            .unwrap();
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["quiz".to_string()]
        );
    }

    #[tokio::test]
    async fn slide_text_changes_also_make_the_products_stale() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let context = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "notes", &context_fingerprint(&context))
            .await
            .unwrap();

        // 课件页上认出来的板书文字本来就参与生成，补认了文字就等于换了讲稿。
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
             VALUES (?,?,0,NULL,0,?)",
        )
        .bind(&vid)
        .bind("/tmp/p0.jpg")
        .bind("贝叶斯定理")
        .execute(&db.pool)
        .await
        .unwrap();

        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["notes".to_string()]
        );
    }

    #[tokio::test]
    async fn products_without_a_recorded_source_are_not_flagged() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 这套记录上线之前生成的产物没有指纹：无从判断，就什么都不说，
        // 而不是把所有人的历史产物一律标成过期。
        assert!(stale_artifacts(&db, &vid).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn lecture_context_without_slides_is_plain_transcript() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 没提取课件的视频，上下文与从前完全一致（不含任何板书标记）。
        let context = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(context, "[00:00] 讲解第一部分\n");
    }

    #[test]
    fn strips_json_fence() {
        assert_eq!(strip_code_fence("```json\n[1,2]\n```"), "[1,2]");
        assert_eq!(strip_code_fence("[3]"), "[3]");
    }

    #[test]
    fn parses_chapters_from_mmss_when_start_ms_is_missing() {
        let raw = r#"[
  {
    "title": "阴阳",
    "summary": "讲阴阳",
    "start": "01:05",
    "end": "02:00"
  }
]"#;
        let drafts = parse_chapters(raw).unwrap();
        assert_eq!(drafts[0].start_ms, 65_000);
        assert_eq!(drafts[0].end_ms, 120_000);
    }

    #[test]
    fn rejects_chapters_with_missing_times_instead_of_dropping_them() {
        for (missing, raw) in [
            (
                "start_ms",
                r#"[{"title":"缺开始","end_ms":1000},{"title":"完整","start_ms":1000,"end_ms":2000}]"#,
            ),
            (
                "end_ms",
                r#"[{"title":"完整","start_ms":0,"end_ms":1000},{"title":"缺结束","start_ms":1000}]"#,
            ),
        ] {
            let error = parse_chapters(raw).unwrap_err();
            assert!(error.to_string().contains(missing));
        }
    }

    #[test]
    fn parses_chapters_with_camel_case_times_and_numeric_strings() {
        let raw = r#"{"chapters":[{"title":"开场","startMs":"65000","endMs":120000}]}"#;
        let drafts = parse_chapters(raw).unwrap();
        assert_eq!(drafts[0].start_ms, 65_000);
        assert_eq!(drafts[0].end_ms, 120_000);
    }

    #[test]
    fn parses_chapters_array() {
        let c = r#"[{"title":"A","summary":"s","start_ms":0,"end_ms":1000}]"#;
        let drafts = parse_chapters(c).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].title, "A");
    }

    #[test]
    fn validates_quiz_array() {
        assert!(validate_quiz_json(r#"{"not":"array"}"#).is_err());
        // 以前这条是 ok 的：只看顶层是不是数组，缺字段的题照样落库，
        // 前端拿到它就崩在 options.map / 空题干上。
        assert!(validate_quiz_json(r#"[{"stem":"q"}]"#).is_err());
    }

    #[test]
    fn malformed_questions_are_dropped_instead_of_crashing_the_panel() {
        let raw = r#"[
            {},
            {"type":"single","stem":null,"options":["a","b"],"answer":"a"},
            {"type":"single","stem":"选项写成了字符串","options":"a、b","answer":"a"},
            {"type":"single","stem":"只有一个选项","options":["a"],"answer":"a"},
            {"type":"single","stem":"没有答案","options":["a","b"]},
            {"type":"魔法","stem":"题型不认识","options":["a","b"],"answer":"a"},
            {"type":"single","stem":"好题","options":["a","b"],"answer":"a","ref_ms":1200}
        ]"#;
        let out = validate_quiz_json(raw).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        let items = parsed.as_array().unwrap();
        // 六条坏题全丢掉，只留下唯一一道形状合法的。
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["stem"], "好题");
        assert_eq!(items[0]["ref_ms"], 1200);
    }

    #[test]
    fn a_quiz_with_nothing_usable_is_an_error_not_an_empty_panel() {
        // 全是坏题时报错，让上层保留上一次的题库，而不是把空数组写进去。
        assert!(validate_quiz_json(r#"[{},{"stem":"只有题干"}]"#).is_err());
        assert!(validate_quiz_json("[]").is_err());
    }

    #[test]
    fn judge_answers_written_as_text_are_normalized_to_booleans() {
        // 模型写「正确」「错误」比写 true/false 更常见；一律丢掉会白扔大半判断题。
        let out = validate_quiz_json(r#"[{"type":"judge","stem":"地球是圆的","answer":"正确"}]"#)
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed[0]["answer"], serde_json::Value::Bool(true));
        // 判断题不该带选项。
        assert!(parsed[0].get("options").is_none());

        let out = validate_quiz_json(r#"[{"type":"judge","stem":"x","answer":false}]"#).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed[0]["answer"], serde_json::Value::Bool(false));

        // 归不成布尔的判断题丢掉，否则前端答案栏显示空白。
        assert!(validate_quiz_json(r#"[{"type":"judge","stem":"x","answer":"也许"}]"#).is_err());
    }

    #[test]
    fn multi_answers_are_always_a_list_and_single_always_one_string() {
        let out = validate_quiz_json(
            r#"[{"type":"multi","stem":"多选","options":["a","b","c"],"answer":"a"},
                {"type":"single","stem":"单选","options":["a","b"],"answer":["b","c"]}]"#,
        )
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        // 多选答案即便只有一个也是数组，前端不必再判断类型。
        assert!(parsed[0]["answer"].is_array());
        // 单选给了多个答案取第一个，别为这个把整道题丢了。
        assert_eq!(parsed[1]["answer"], "b");
    }

    #[test]
    fn quiz_and_chapters_tolerate_unescaped_latex_backslashes() {
        // 题干里含未转义的 LaTeX 反斜杠，严格 JSON 会失败，宽松解析应修复。
        let quiz =
            r#"[{"type":"single","stem":"求 \(v^2\) 的值","options":["1","2"],"answer":"1"}]"#;
        assert!(validate_quiz_json(quiz).is_ok());
        let chapters =
            r#"[{"title":"速度变换 \(v_x'\)","summary":"s","start_ms":0,"end_ms":1000}]"#;
        let drafts = parse_chapters(chapters).unwrap();
        assert_eq!(drafts.len(), 1);
        assert!(drafts[0].title.contains(r"\(v_x'\)"));
    }

    #[tokio::test]
    async fn transcript_text_formats_timestamps() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let t = transcript_text(&db, &vid).await.unwrap();
        assert!(t.starts_with("[00:00] 讲解第一部分"));
    }

    #[tokio::test]
    async fn generate_chapters_with_mock_stores_rows() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let provider = Provider::Mock {
            canned: r#"[{"title":"开场","summary":"导论","start_ms":0,"end_ms":5000}]"#.into(),
        };
        let n = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(n, 1);
        let count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM chapters WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(count.0, 1);
    }

    #[tokio::test]
    async fn generate_chapters_repairs_missing_times_once_before_storing() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(
                [
                    r#"[{"title":"开场","start_ms":0,"end_ms":1000},{"title":"主题","end_ms":5000}]"#,
                    r#"[{"title":"开场","start_ms":0,"end_ms":1000},{"title":"主题","start_ms":1000,"end_ms":5000}]"#,
                ]
                .into_iter()
                .map(|content| crate::llm::ChatResponse {
                    content: content.into(),
                    tool_calls: Vec::new(),
                    usage: None,
                })
                .collect(),
            ),
        };

        let count = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(count, 2);
        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["开场", "主题"]);
        let Provider::Scripted { steps } = &provider else {
            unreachable!();
        };
        assert!(steps.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn generate_chapters_stops_after_one_failed_repair_and_keeps_existing() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        store_chapters(
            &db,
            &vid,
            &[ChapterDraft {
                title: "原章节".into(),
                summary: String::new(),
                start_ms: 0,
                end_ms: 5000,
            }],
        )
        .await
        .unwrap();
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(
                [
                    r#"[{"title":"缺时间"}]"#,
                    r#"[{"title":"仍缺时间"}]"#,
                    r#"[{"title":"不应再调用","start_ms":0,"end_ms":5000}]"#,
                ]
                .into_iter()
                .map(|content| crate::llm::ChatResponse {
                    content: content.into(),
                    tool_calls: Vec::new(),
                    usage: None,
                })
                .collect(),
            ),
        };

        let error = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("start_ms"));
        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["原章节"]);
        let Provider::Scripted { steps } = &provider else {
            unreachable!();
        };
        assert_eq!(steps.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn empty_chapter_result_keeps_existing_chapters() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let old = vec![ChapterDraft {
            title: "old".into(),
            summary: "kept".into(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        store_chapters(&db, &vid, &old).await.unwrap();

        assert!(store_chapters(&db, &vid, &[]).await.is_err());

        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["old"]);
    }

    #[tokio::test]
    async fn chapter_replacement_rolls_back_when_an_insert_fails() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let old = vec![ChapterDraft {
            title: "old".into(),
            summary: "kept".into(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        store_chapters(&db, &vid, &old).await.unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_second_chapter BEFORE INSERT ON chapters
             WHEN NEW.order_index=1 BEGIN SELECT RAISE(ABORT, 'test failure'); END",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let replacement = vec![
            ChapterDraft {
                title: "new one".into(),
                summary: String::new(),
                start_ms: 0,
                end_ms: 1_000,
            },
            ChapterDraft {
                title: "new two".into(),
                summary: String::new(),
                start_ms: 1_000,
                end_ms: 2_000,
            },
        ];

        assert!(store_chapters(&db, &vid, &replacement).await.is_err());

        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["old"]);
    }

    #[tokio::test]
    async fn generate_reports_phase_progress() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(f64, String)>::new()));
        let sink = {
            let seen = std::sync::Arc::clone(&seen);
            move |at: f64, message: &str| {
                seen.lock().unwrap().push((at, message.to_string()));
            }
        };

        generate_summary(
            &db,
            &Provider::Mock {
                canned: "# 摘要".into(),
            },
            "m",
            &vid,
            Some(&sink),
        )
        .await
        .unwrap();

        let seen = seen.lock().unwrap().clone();
        // 单次模型调用切不出内部进度，但进度条至少要在几个阶段之间动过——
        // 此前它整段停在 0.1「生成中」，长视频上和卡死无从分辨。
        assert!(seen.len() >= 3, "阶段太少，实际 {seen:?}");
        assert!(
            seen.windows(2).all(|pair| pair[0].0 <= pair[1].0),
            "进度不能倒退，实际 {seen:?}"
        );
        assert!(
            seen.iter().any(|(_, message)| message.contains("请求模型")),
            "要说清正在等模型，实际 {seen:?}"
        );
        assert!(
            seen.last().unwrap().0 > 0.5,
            "写库那一步该到后段，实际 {seen:?}"
        );
    }

    #[tokio::test]
    async fn generate_quiz_and_mindmap_and_notes_persist() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        generate_quiz(
            &db,
            &Provider::Mock {
                canned: r#"[{"type":"judge","stem":"q","answer":true}]"#.into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        generate_mindmap(
            &db,
            &Provider::Mock {
                canned: "# 主题\n- 点".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        generate_notes(
            &db,
            &Provider::Mock {
                canned: "# 笔记\n- 要点 [00:00]".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        let q: (String,) = sqlx::query_as("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(q.0.contains("judge"));
        let m: (String,) = sqlx::query_as("SELECT markmap_md FROM mindmaps WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(m.0.contains("主题"));
        let n: (String,) = sqlx::query_as("SELECT content_md FROM notes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(n.0.contains("要点"));
    }

    #[tokio::test]
    async fn regenerating_notes_clears_user_edited_json() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 模拟用户编辑（含「删空」）后保存的 content_json。
        sqlx::query("INSERT INTO notes(video_id,content_json,user_edited_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#)
            .bind(1_000_i64)
            .execute(&db.pool)
            .await
            .unwrap();
        generate_notes(
            &db,
            &Provider::Mock {
                canned: "# 新笔记\n- 重新生成的要点".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        // 重新生成后 content_json 必须被清空，否则会盖住新的 content_md。
        let row: (Option<String>, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT content_json, content_md, user_edited_at FROM notes WHERE video_id=?",
        )
        .bind(&vid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert!(
            row.0.is_none(),
            "content_json should be cleared on regenerate"
        );
        assert!(row.1.unwrap().contains("重新生成的要点"));
        assert_eq!(row.2, Some(1_000), "原有的人工编辑时钟不应被伪造成新编辑");
    }

    #[tokio::test]
    async fn concurrent_manual_note_edit_wins_over_a_stale_generation() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let original = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"请求开始前"}]}]}"#;
        let manual = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"生成期间的人工修改"}]}]}"#;
        sqlx::query(
            "INSERT INTO notes(video_id,content_json,content_md,user_edited_at) VALUES (?,?,?,?)",
        )
        .bind(&vid)
        .bind(original)
        .bind("# 上一版 AI 笔记")
        .bind(1_000_i64)
        .execute(&db.pool)
        .await
        .unwrap();
        let request_snapshot = capture_notes_edit_snapshot(&db, &vid).await.unwrap();

        // 模型请求在外部运行时，用户又保存了新文档。
        sqlx::query("UPDATE notes SET content_json=?,user_edited_at=? WHERE video_id=?")
            .bind(manual)
            .bind(2_000_i64)
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();

        let error = store_generated_notes_if_unchanged(
            &db,
            &vid,
            "# 已经过期的生成结果",
            &request_snapshot,
            3_000,
        )
        .await
        .unwrap_err();

        assert!(error.to_string().contains("已保留新的人工编辑"));
        let row: (Option<String>, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT content_json,content_md,user_edited_at FROM notes WHERE video_id=?",
        )
        .bind(&vid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(row.0.as_deref(), Some(manual));
        assert_eq!(row.1.as_deref(), Some("# 上一版 AI 笔记"));
        assert_eq!(row.2, Some(2_000));
    }

    #[tokio::test]
    async fn artifact_manifest_ready_tracks_fingerprint_and_invalidates_on_edit() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let prepared = prepare_lecture(&db, &vid).await.unwrap();
        assert!(
            !is_artifact_manifest_ready(&db, &vid, "summary", &prepared.fingerprint).await,
            "生成前不应标为就绪"
        );
        generate_summary_with_prepared(
            &db,
            &Provider::Mock {
                canned: "核心摘要".into(),
            },
            "mock-model",
            &vid,
            Some(&prepared),
            None,
        )
        .await
        .unwrap();
        assert!(
            is_artifact_manifest_ready(&db, &vid, "summary", &prepared.fingerprint).await,
            "生成后同一讲稿指纹应命中就绪缓存"
        );
        sqlx::query("UPDATE transcripts SET text='修改后的讲稿' WHERE video_id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let next_prepared = prepare_lecture(&db, &vid).await.unwrap();
        assert!(
            !is_artifact_manifest_ready(&db, &vid, "summary", &next_prepared.fingerprint).await,
            "讲稿改动后旧清单不应再算就绪"
        );
    }

    #[test]
    fn split_lecture_on_boundaries_prefers_slide_transitions_and_adds_continuity_header() {
        let lecture = concat!(
            "[00:00] 第一页讲解上半部分内容足够长以达到四分之三阈值\n",
            "[00:30] 第一页讲解下半部分推导结束\n",
            "[01:00] (板书) 第二页标题与核心公式\n",
            "[01:10] 第二页展开讲解与例题说明"
        );
        let chunks = split_lecture_on_boundaries(lecture, 60);
        assert_eq!(chunks.len(), 2, "应在 (板书) 换页前切开: {chunks:?}");
        assert!(
            !chunks[0].contains("(板书)"),
            "第一块不应吞入第二页的板书行: {}",
            chunks[0]
        );
        assert!(
            chunks[1].starts_with("[前文衔接（只读参考，勿重复摘录）] [00:30] 第一页讲解下半部分推导结束"),
            "第二块应附带上一块末行只读衔接: {}",
            chunks[1]
        );
        assert!(
            chunks[1].contains("[01:00] (板书) 第二页标题与核心公式"),
            "第二块正文应从换页板书开始: {}",
            chunks[1]
        );
    }
}
