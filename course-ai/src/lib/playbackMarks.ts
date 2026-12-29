import type { TranscriptSegment } from "@/lib/types";
import attentionTerms from "./attentionTerms.json";

export type PlaybackMark = {
  id?: number;
  video_id?: string;
  segment_idx?: number;
  start_ms: number;
  end_ms: number;
  kind: "filler" | "key";
  label: string;
  /** 标记从哪来：`heuristic` 本地规则，`llm` 大模型逐段判断（更可信，前端优先采用）。旧数据没有这个字段。 */
  source?: "heuristic" | "llm";
  /** 大模型给的一句判断理由（例如「首次给出四化的定义」），只有 `llm` 标记才有。 */
  reason?: string;
};

export type AttentionZoneKind = "filler" | "key" | "cruise";

export type AttentionZone = Omit<PlaybackMark, "kind"> & {
  kind: AttentionZoneKind;
  cps?: number;
  /** 这块无用内容够大，整块走固定三倍速快略（见 `FILLER_FAST_PLAYBACK_RATE`）。 */
  fastFiller?: boolean;
  /** 用户手动标的（「标为重点」「标为可略」），不是机器判断的。 */
  userSet?: boolean;
};

/**
 * 科学播放参数（基于认知负荷理论 CPS、三级宏观注意力分配与心理声学 dB 包络）：
 * - Tier 1 重点精讲区（key，28~60s 完整推导块）：以最佳中文听力认知上限（3.8 字/秒）为锚点保护理解度，
 *   高速看课时回落至 1.0x，常速且语速适中时保持 1.0x 原速，仅高语速（>4.0 字/秒）温和降至 0.9x；
 * - Tier 2 常规铺垫巡航区（cruise，>=15s 常规举例/过渡块）：按区间语速密度自动在 1.0x~1.25x 之间平滑巡航（拉齐至 ~4.0 字/秒），平常内容绝不超过 1.25x；
 * - Tier 3 无用快略区（filler，>=8s 整块寒暄/等待/调试）：够大的块（句数 > 3 或字数 >= 30）整块固定 3.0x 快略，
 *   小碎块基于用户当前倍速做单段恒定比例略读加速（上限 2.0x，杜绝微碎段反复变档引起 AVPlayer 重同步卡顿）；
 * - 音量过渡：以 ±1.5 dB 为渐近上限，从 0 dB 无跳变起步，按段落时长自适应过渡深度并在出段前平滑归零，绝不忽大忽低。
 */
export const FILLER_MAX_PLAYBACK_RATE = 2.0;
export const FILLER_RELATIVE_MULTIPLIER = 1.35;
export const KEY_MIN_PLAYBACK_RATE = 0.9;
export const DEFAULT_SPEECH_CPS = 3.6;
export const KEY_TARGET_CPS = 3.8;
export const CRUISE_TARGET_CPS = 4.0;
export const CRUISE_MIN_MULTIPLIER = 1.0;
export const CRUISE_MAX_MULTIPLIER = 1.25;
export const FILLER_SKIM_TARGET_CPS = 5.6;

/**
 * 大块无用内容的「固定三倍速」触发阈值：句数 > 3 或字数 >= 30，任一达标即整块快略。
 *
 * 低于阈值的小碎句（单个寒暄、一句口头禅）不给 3×：那点内容省不下时间，
 * 反而会让人刚进无用段就听见一次剧烈变速，像是播放器出了毛病。
 */
export const FILLER_FAST_SENTENCE_THRESHOLD = 3;
export const FILLER_FAST_CHAR_THRESHOLD = 30;

/**
 * 大块无用内容的固定倍速。整块**一个**速度，段内不再随语速浮动——
 * 与本文件既有的「单段一速（Plateau Rate）」原则一致：段内反复变档会让
 * AVPlayer 反复重建音轨，听感是断断续续的抽动而不是快略。
 */
export const FILLER_FAST_PLAYBACK_RATE = 3;

/** 宏观注意力区间最短持续时长阈值（毫秒），杜绝 2~4 秒单句口头禅引发频繁变速停顿。 */
export const MACRO_MIN_FILLER_DURATION_MS = 8_000;
export const MACRO_MIN_KEY_DURATION_MS = 45_000;
export const MACRO_MAX_KEY_DURATION_MS = 75_000;
export const MACRO_MIN_CRUISE_DURATION_MS = 15_000;

/** 单次倍速切换的最大跨度上限（防止大跨度直接跳变引发 AVPlayer AudioTimePitch 缓冲重置顿挫）。 */
export const MAX_RATE_STEP_DELTA = 0.35;

/** 无用段与重点段的渐近响度偏移上限（分贝 dB）。 */
export const FILLER_MAX_DB_DROP = 1.5;
export const KEY_MAX_DB_BOOST = 1.5;

/** 按段落时长渐近趋近目标音量的时间常数（毫秒）：短段只做轻柔微幅过渡，长段才平稳接近 ±1.5 dB。 */
export const FILLER_DB_REACH_TAU_MS = 18_000;
export const KEY_DB_REACH_TAU_MS = 4_200;

/** 单次音量步进的最大分贝变化率上限（dB/step），防止跨段或边界异常产生听觉阶跃。 */
export const MAX_VOLUME_SLEW_DB_PER_STEP = 0.35;

/** +1.5 dB 对应的正常基准音量动态余量比例（10^(-1.5/20) ≈ 0.8414）。 */
export const NORMAL_VOLUME_HEADROOM_SCALE = Number(Math.pow(10, -KEY_MAX_DB_BOOST / 20).toFixed(4));

/** 兼容旧引用的基准常量。 */
export const KEY_PLAYBACK_RATE = 1.0;
export const FILLER_MIN_PLAYBACK_RATE = 1.5;
export const FILLER_PLAYBACK_RATE = FILLER_MIN_PLAYBACK_RATE;

const MERGE_GAP_MS = 2_500;
const CLUSTER_BRIDGE_GAP_MS = 6_500;
export const MIN_FILLER_DURATION_MS = 2_400;
const STRONG_FILLER_CUE_RE =
  /(?:能听到吗|听得见吗|听得到吗|聽得到嗎|聽得見嗎|声音可以吗|聲音可以嗎|测试一下|试一下麦|喂喂|先签到|先簽到|看得到我的PPT|有看到我的PPT|看到我的PPT|有看到PPT|有看到那个PPT|看到那个PPT|有看到我的画面|有看到我的畫面|看得到我的画面|有看到那个画面|帮我扣个|幫我扣個|帮我扣1|扣个1|帮我call|幫我call|帮我打个|打个三好不好|打个3好不好|按加一|我现在看不太到|看不到你们互动|看不到大家的互动|有同学说看不到|有同學說看不到|退出去再进来|退出去再進來|再等30秒|再等个三十秒|再等一分钟|再等个一分钟|等一下就要开始讲|等一下就开始正式上课|同学陆续进来|同学都进来了|80多个了|将近100个同学|大概60位|在线上的同学|题外话|題外話|闲聊|閒聊|顺便聊|今天差不多就到这|今天的课就到这里|今天课程就到这里|今天课就到这边|今天就先讲到这|^(?:听懂了吗|听懂吗各位|听懂了没|听懂了没有|听透了吗|信通了没|听明白没|这个大家听明白没|这个大家明白没|这个大家听)$)/i;
const OPENING_FILLER_CUE_RE =
  /(?:^(?:嗨|哈喽|哈囉|hello\b)|同学们好|同學們好|同学好|同學好|我们各位同学|大家好|大家晚上好|晚上好|早上好|下午好|又见面了|又見面了|我应该念对了吧|我應該念對了吧|给我反馈说我念对了|是这样念吗|有看到吗|有看到嗎|看得到吗|太开心了|姐姐好|你好$)/i;
const CLOSING_FILLER_CUE_RE =
  /(?:今天差不多就到这|今天的课就到这里|今天课程就到这里|今天课就到这边|今天就先讲到这|我们的课程这样子|我們的課程這樣子|今天的课程|那就先这样|就先这样|就先這樣|就这样子|有问题的话就在群里|如果还有什么问题的话|如果有什么疑问的话|在群里发问|就在群里发问|群里发问|在群里问|我们就群里见|助教会帮大家回答|助教看到会帮大家回答|明天见|明天見|我们明天再见|明天再继续|下周见|欢迎答疑课见|谢谢观看|谢谢各位同学|拜拜|大家拜拜|同学拜拜|再见|晚安)/i;
const CLASS_START_CUE_RE =
  /(?:那我们开始上课|我们要开始上课|我们开始上课了|今天是我们开始课程|那我们今天就直接来讲|直接进入今天的正题|我们先讲的?第一|正式开始上课)/i;
const KEY_CUE_RE =
  /(?:重点|重點|核心结论|核心結論|关键公式|關鍵公式|必考|务必记住|務必記住|特别注意|特別注意|核心考点|核心考點|重要结论|重要結論|一定要记住|一定要記住|唯一要你背|必须背诵|必須背誦)/;
/** 词表里的字面词拼成一个「命中任意一个」的正则（转义正则元字符）。 */
function anyOf(words: readonly string[]): RegExp {
  const escaped = [...new Set(words)]
    .filter((w) => w.length > 0)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?:${escaped.join("|")})`);
}

type DomainPack = { teaching?: string[]; concepts?: string[]; derivation?: string[] };
const DOMAIN_PACKS = Object.values(attentionTerms.domainPacks as Record<string, DomainPack>);
const domainWords = (field: keyof DomainPack) => DOMAIN_PACKS.flatMap((pack) => pack[field] ?? []);

/** 「已经在讲正课」：通用开讲说法 + 各学科专业词（见 attentionTerms.json，后端共用同一份）。 */
const SUBSTANTIVE_TEACHING_RE = anyOf([...attentionTerms.teachingCues, ...domainWords("teaching")]);
const KEY_DERIVATION_CONTINUE_RE = anyOf([
  "因为",
  "所以",
  "因此",
  "就是",
  "叫做",
  "对应",
  "推演",
  "推导",
  "第一",
  "第二",
  "第三",
  "第四",
  "核心",
  "关键",
  "记住",
  "不要背",
  "代表",
  "表示",
  ...domainWords("derivation"),
]);
/** 核心概念：候场段里出现它们就说明已经开讲，不能整块吞成可略。 */
const CORE_CONCEPT_GUARD_RE = anyOf(["关键公式", "核心结论", ...domainWords("concepts")]);
const TRIVIAL_KEY_LEAD_IN_RE =
  /^(?:我们就开始介绍|我们来介绍一下|我们要来介绍|我们直接讲|看到这一页的?PPT吗?|有看到这一页|同学看到|这是第[一二三]部分|宫位介绍的第[一二三]块|接下来[，,]?第[一二三]步|从这里开始(?:好了)?|有一个|现在|好|OK|可以|听懂了吗|听懂吗各位|听懂了没|听懂了没有|听透了吗|信通了没|听明白没|这个大家听明白没|这个大家明白没|是不是|对不对|对吧|是吧)$/i;
const SHORT_BRIDGE_RE =
  /^(?:好|好的|OK|OK吗|可以|有|对|對|对吧|是吧|是不是|对不对|好不好|那么|这个|那个|然后|来|來|那|谢谢|謝謝|谢谢好|太好了|没关系|没有关系|反正|我再继续往下讲|小心|听懂了吗|听懂吗各位|听透了吗|信通了没|听明白没|我看一下.*|我来看一下.*|我來看一下.*|那我们.*|那我們.*|我们)$/i;

/**
 * 开场点名问候：「嗨沙漠绿洲你好」「娜娜你好」「同学们好」——直播课点名学员的固定说法。
 * 被点到的名字是随机的，所以只能按「中文 1~4 字 + 你好」的形状匹配。
 */
const OPENING_GREETING_CUE_RE =
  /(?:^(?:嗨|哈喽|哈囉|hello\b)|同学们好|同學們好|同学好|同學好|大家好|大家晚上好|晚上好|早上好|下午好|又见面了|[\u4e00-\u9fff]{1,4}你好|你好$)/i;

/** 候场人数：「线上50个人」「目前有50个人」——老师报人数、等学员进场。 */
const WAIT_ROOM_COUNT_RE = /(?:\d+\s*个?人|多少人|几个同学|有几个|陆续进来|都进来了|还在吗)/;

/** 开课倒计时：「我们还有20秒」「20秒之后我们就开始了」。 */
const COUNTDOWN_CUE_RE =
  /(?:还有\s*\d+\s*(?:秒|分钟|分)|再等\s*\d+|\d+\s*秒\s*(?:之?后|以后)|等一下就要开始|等一下就开始|马上开始|稍等)/;

/** 设备/画面检查：「我看一下现在」「能看到我的PPT吗」「试一下麦」。 */
const DEVICE_CHECK_CUE_RE =
  /(?:我看一下|我來看一下|看得到吗|看得到嗎|能看到吗|能听到吗|聽得到嗎|声音可以吗|聲音可以嗎|试一下麦|試一下麥|麦克风|麥克風|测试一下|測試一下)/;

/**
 * 随口应答：「好」「嗯」「呃」「那」……正式讲解里同样满地都是，
 * 所以**绝不能**单独拿来判无用——只有落在候场窗口内才有意义。
 */
const CASUAL_REPLY_RE =
  /^(?:好|好的|好吧|行|OK|ok|Ok|嗯|嗯嗯|呃|额|啊|对|對|那|那我们|那我們|我们就|我們就|那就|就|先|开始吧|直接开始吧|我们直接先开始吧|我们就直接先开始吧|呵呵|哈哈|谢谢|謝謝)$/;

/**
 * 教学引入语：出现它就说明老师已经开口讲内容了，候场段到此为止。
 * 这是把「还没开课」和「开始讲课」切开的那条线。
 */
const TEACHING_LEADIN_RE =
  /(?:我们今天|今天我们|今天要讲|今天讲|今天基础班|接下来|下面我们|首先我们|第一个|第二个|第三个|开始介绍|开始讲|正式开始|我们开始|我们来介绍|直接进入)/;

/** 候场段里「还没开课但也没点名/没报人数」的短句上限（字）。 */
const OPENING_WAIT_MAX_LOOSE_CHARS = 10;

function smoothstep(x: number): number {
  const clamped = Math.min(1, Math.max(0, x));
  return clamped * clamped * (3 - 2 * clamped);
}

const PUNCTUATION_AND_SPACE_RE =
  /[\s，。、；：！？“”‘’（）()【】[\]《》〈〉—…·,.!?;:"'`~@#$%^&*_+=|\\/<>-]+/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const LATIN_TOKEN_RE = /[a-zA-Z0-9]+/g;

/**
 * 统计文本的实际发音音节数（过滤标点符号，避免标点虚增 CPS 导致常速重点段误触发减速）：
 * - 每个汉字计 1 个发音音节；
 * - 全大写短缩略词（如 PPT / AI / UI / OK）按字母数计音节；
 * - 普通英文单词或数字串按约每 3 个字符折算 1 个音节（至少 1 个）。
 */
export function spokenSyllableCount(text: string): number {
  const cleaned = text.replace(PUNCTUATION_AND_SPACE_RE, " ").trim();
  if (!cleaned) return 0;
  const cjkCount = (cleaned.match(CJK_CHAR_RE) ?? []).length;
  const latinTokens = cleaned.replace(CJK_CHAR_RE, " ").match(LATIN_TOKEN_RE) ?? [];
  let latinSyllables = 0;
  for (const token of latinTokens) {
    if (token.length <= 4 && token === token.toUpperCase() && /[A-Z]/.test(token)) {
      latinSyllables += token.length;
    } else {
      latinSyllables += Math.max(1, Math.round(token.length / 3));
    }
  }
  return cjkCount + latinSyllables;
}

/**
 * 统计标记区间内的实际说话语速（音节/秒，CPS）：
 * 按重叠时长比例折算覆盖分句的发音音节数（对已排序分句使用二分查找定位首句），若无分句数据则回退至 `DEFAULT_SPEECH_CPS`。
 */
export function measureMarkSpeechCps(
  mark: Pick<PlaybackMark, "start_ms" | "end_ms">,
  segments: Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">[] = [],
): number {
  const durationSec = (mark.end_ms - mark.start_ms) / 1000;
  if (durationSec <= 0 || segments.length === 0) return DEFAULT_SPEECH_CPS;

  let startIdx = 0;
  if (segments.length > 16) {
    let low = 0;
    let high = segments.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (segments[mid].end_ms <= mark.start_ms) {
        low = mid + 1;
      } else {
        startIdx = mid;
        high = mid - 1;
      }
    }
  }

  let totalSyllables = 0;
  for (let i = startIdx; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.start_ms >= mark.end_ms) {
      if (i === 0 || seg.start_ms >= segments[i - 1].start_ms) break;
      continue;
    }
    if (seg.end_ms <= mark.start_ms) continue;
    const segDur = seg.end_ms - seg.start_ms;
    if (segDur <= 0) continue;
    const syllables = spokenSyllableCount(seg.text);
    if (syllables === 0) continue;
    const overlapStart = Math.max(mark.start_ms, seg.start_ms);
    const overlapEnd = Math.min(mark.end_ms, seg.end_ms);
    const ratio = Math.min(1, Math.max(0, (overlapEnd - overlapStart) / segDur));
    totalSyllables += syllables * ratio;
  }
  if (totalSyllables <= 0.5) return DEFAULT_SPEECH_CPS;
  return Number((totalSyllables / durationSec).toFixed(2));
}

/**
 * 句末标点。ASR 切出的字幕本身往往就是一句，但偶尔会把「能听到吗？能看到 PPT 吗？」
 * 这样的两句合进同一段，所以数句时还要在段内再切一次。
 */
const SENTENCE_BREAK_RE = /[。！？!?…\n]+/;

/** 一段文本里有几句话（按句末标点切，段内无标点也算一句）。 */
export function countSentences(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(SENTENCE_BREAK_RE).filter((part) => part.trim().length > 0).length;
}

/** 无用块的体量：有多少句话、多少个字。 */
export type FillerSpanSize = {
  sentences: number;
  chars: number;
};

/**
 * 统计某条无用块覆盖了多少句话、多少个字。
 *
 * 只统计**与该块时间重叠**的字幕句，块外的字不计入——否则一整节课的文稿
 * 会把每一块都撑成「大块」，阈值就永远为真了。
 *
 * 字数按发声音节计（中文即字数，标点不计）：与本文件算 CPS 用的是同一把尺子，
 * 免得「多少字」和「讲得多快」两套口径互相打架。
 */
export function measureFillerSpanSize(
  mark: Pick<PlaybackMark, "start_ms" | "end_ms">,
  segments: Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">[],
): FillerSpanSize {
  let sentences = 0;
  let chars = 0;
  for (const seg of segments) {
    if (seg.end_ms <= mark.start_ms) continue;
    if (seg.start_ms >= mark.end_ms) continue;
    const text = (seg.text ?? "").trim();
    if (!text) continue;
    sentences += countSentences(text);
    chars += spokenSyllableCount(text);
  }
  return { sentences, chars };
}

/** 体量是否够得上「整块固定三倍速」。 */
export function qualifiesFillerFastSpan(size: FillerSpanSize): boolean {
  return (
    size.sentences > FILLER_FAST_SENTENCE_THRESHOLD ||
    size.chars >= FILLER_FAST_CHAR_THRESHOLD
  );
}

/** 这条无用块是否整块走固定三倍速。 */
export function isFastFillerSpan(
  mark: Pick<PlaybackMark, "start_ms" | "end_ms">,
  segments: Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">[],
): boolean {
  return qualifiesFillerFastSpan(measureFillerSpanSize(mark, segments));
}

/** 这条标记是否属于「大块无用内容」（整块固定三倍速）。只有 AttentionZone 会带这个标记。 */
function isFastFillerMark(mark: PlaybackMark | AttentionZone): boolean {
  return (mark as AttentionZone).fastFiller === true;
}

/** 一段连续的时间区间。 */
export type FillerSpan = {
  start_ms: number;
  end_ms: number;
};

/**
 * 检测开场候场段：点名问候 → 报人数/等学员 → 倒计时 → 设备检查 → 随口应答，
 * 一直到老师真正开口讲内容为止，这一整段都是「还没开课」的废话。
 *
 * 为什么要整段识别：ASR 把寒暄切成一句一句（"嗨" / "OK" / "我看一下现在"），
 * 逐句判断只会认出其中两三句，中间大片的随口话会漏标——用户看到的是
 * 「这明明一整片都是废话，怎么只有几句被加速」。
 */
export function detectOpeningWaitSpan(
  segments: Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">[],
  openingLimitMs: number,
): FillerSpan | null {
  let startMs: number | null = null;
  let endMs = 0;
  for (const seg of segments) {
    if (seg.start_ms > openingLimitMs) break;
    const text = (seg.text ?? "").trim();
    if (!text) continue;
    const greeting = OPENING_GREETING_CUE_RE.test(text);
    const waiting = WAIT_ROOM_COUNT_RE.test(text) || COUNTDOWN_CUE_RE.test(text);
    const device = DEVICE_CHECK_CUE_RE.test(text);
    const casual = CASUAL_REPLY_RE.test(text);
    if (startMs == null) {
      // 候场段的起点必须有明确的「还在寒暄/还在等人」信号；
      // 随口应答（"好"）不能当起点，否则正式讲解会被整段误杀。
      if (greeting || waiting || device) {
        startMs = seg.start_ms;
        endMs = seg.end_ms;
      }
      continue;
    }
    // 老师开口讲内容了，候场段到此为止。
    if (TEACHING_LEADIN_RE.test(text)) break;
    if (greeting || waiting || device || casual) {
      endMs = seg.end_ms;
      continue;
    }
    // 没说引子、又不像随口话的短句，多半还在候场（"今天好像喉咙有点"）；
    // 超过这个长度就不是废话了。
    if (text.replace(/\s+/g, "").length <= OPENING_WAIT_MAX_LOOSE_CHARS) {
      endMs = seg.end_ms;
      continue;
    }
    break;
  }
  if (startMs == null) return null;
  return { start_ms: startMs, end_ms: endMs };
}

/**
 * 把一条标记按候场段切开：落在候场段里的部分不再是「重点」，
 * 整条落在里面就整条降级为无用内容。
 *
 * 整片都是废话的时候，里面不可能还有重点——不降级的话，这段会被按重点段
 * 慢放（0.9×）并挂上「重点」标签，比不处理更糟。
 */
export function splitMarkByWaitSpan(
  mark: PlaybackMark,
  span: FillerSpan | null,
): { keep: PlaybackMark | null; demote: PlaybackMark | null } {
  if (!span) return { keep: mark, demote: null };
  const start = Math.max(mark.start_ms, span.start_ms);
  const end = Math.min(mark.end_ms, span.end_ms);
  if (start >= end) return { keep: mark, demote: null };
  const demote: PlaybackMark = { ...mark, start_ms: start, end_ms: end, kind: "filler", label: "" };
  if (mark.start_ms < span.start_ms) {
    return { keep: { ...mark, end_ms: span.start_ms }, demote };
  }
  if (mark.end_ms > span.end_ms) {
    return { keep: { ...mark, start_ms: span.end_ms }, demote };
  }
  return { keep: null, demote };
}

/**
 * 计算标记段落的科学恒定目标倍速（单段一速 Plateau Rate，杜绝段内反复变档造成 AVPlayer 重建音轨卡顿）：
 * - 重点内容（key）：认知负荷保护——确保折算后有效语速不超过 `KEY_TARGET_CPS`（3.8 字/秒）：
 *   1. 用户高速看课（如 1.25x~2.0x）时平滑回落至 1.0x（高语速段降至 0.9x），避免急刹到 0.9x；
 *   2. 用户常速（1.0x）且讲师语速正常（<= 3.8 字/秒）时保持 1.0x 原速，仅在讲师语速过快（> 4.0 字/秒）时温和降至 0.9x；
 *   3. 用户慢速精听（如 0.75x）时保持 0.75x，绝不反向提速。
 * - 无用内容（filler）：相对略读加速——在用户基准倍速之上按 `FILLER_RELATIVE_MULTIPLIER`（1.35x）与可感知语速上限（5.6 字/秒）提速，
 *   且不低于用户当前倍速（消除 2.0x 下进无用段反降速至 1.8x 的倒挂），上限封顶 `maxRate`（默认 2.0x）。
 *   例外：**够大的无用块**（句数 > 3 或字数 >= 30）不再跟着语速浮动，整块固定 `FILLER_FAST_PLAYBACK_RATE`（3x）快略。
 */
export function resolveMarkPlaybackRate(
  mark: PlaybackMark | AttentionZone | null,
  options: {
    baseRate?: number;
    cps?: number;
    maxRate?: number;
    /** 大块无用内容的倍速上限，默认就是 3x；留这个口子是为了让播放内核能额外收口。 */
    fastMaxRate?: number;
  } = {},
): number {
  const baseRate = options.baseRate ?? 1;
  const maxRate = options.maxRate ?? FILLER_MAX_PLAYBACK_RATE;
  const effectiveCps =
    options.cps != null && Number.isFinite(options.cps) && options.cps > 0
      ? options.cps
      : mark && "cps" in mark && mark.cps != null && Number.isFinite(mark.cps) && mark.cps > 0
        ? mark.cps
        : DEFAULT_SPEECH_CPS;

  if (!mark) {
    return Math.min(maxRate, baseRate);
  }

  if (mark.kind === "key") {
    const cognitiveCapRate = KEY_TARGET_CPS / Math.max(effectiveCps, 2.0);
    const rawKeyRate = Math.min(baseRate, 1.0, cognitiveCapRate);
    const floorRate = Math.min(baseRate, KEY_MIN_PLAYBACK_RATE);
    const quantized = Math.round(rawKeyRate * 20) / 20;
    return Number(Math.min(baseRate, Math.max(floorRate, quantized)).toFixed(2));
  }

  if (mark.kind === "cruise") {
    if (baseRate < 1.0) return Math.min(maxRate, baseRate);
    const cruiseByCps = CRUISE_TARGET_CPS / Math.max(effectiveCps, 2.6);
    const multiplier = Math.min(
      CRUISE_MAX_MULTIPLIER,
      Math.max(CRUISE_MIN_MULTIPLIER, cruiseByCps),
    );
    const rawCruise = baseRate * multiplier;
    const quantized = Math.round(rawCruise * 20) / 20;
    return Number(Math.min(maxRate, Math.max(baseRate, quantized)).toFixed(2));
  }

  if (mark.kind === "filler") {
    // 大块无用内容：整块固定三倍速。用户要的是「这段别浪费我时间」，
    // 不是「这段语速偏慢所以稍微快点」——跟着语速浮动反而达不到快略的目的。
    // 固定 3x 也绝不会比用户自己选的倍速更慢（可选倍速最高 2x），不存在倒挂。
    if (isFastFillerMark(mark)) {
      const fastCap = options.fastMaxRate ?? FILLER_FAST_PLAYBACK_RATE;
      return Number(Math.min(fastCap, FILLER_FAST_PLAYBACK_RATE).toFixed(2));
    }
    const skimCapByCps = FILLER_SKIM_TARGET_CPS / Math.max(effectiveCps, 2.8);
    const relativeBoost = baseRate * FILLER_RELATIVE_MULTIPLIER;
    const maxFillerCap = effectiveCps < 3.2 ? baseRate * 1.75 : baseRate * 1.5;
    const rawFiller = Math.max(relativeBoost, Math.min(skimCapByCps, maxFillerCap));
    const minFillerRate = Math.min(maxRate, Math.max(baseRate, 1.25));
    const quantized = Math.round(rawFiller * 10) / 10;
    return Number(Math.min(maxRate, Math.max(minFillerRate, quantized)).toFixed(1));
  }

  return Math.min(maxRate, baseRate);
}

/**
 * 倍速步进平滑限制器（Rate Slew Limiter）：
 * 限制单次倍速变化幅度不超过 `maxStep`（默认 0.35x），
 * 防止从快略无用区（1.7x）直接切入重点区（1.0x）时因跨度过大触发 AVPlayer AudioTimePitch 缓冲重置停顿。
 */
export function smoothPlaybackRateStep(
  currentRate: number,
  targetRate: number,
  maxStep = MAX_RATE_STEP_DELTA,
): number {
  if (!Number.isFinite(currentRate) || currentRate <= 0) return targetRate;
  const diff = targetRate - currentRate;
  if (Math.abs(diff) <= maxStep + 1e-4) {
    return targetRate;
  }
  const stepped = currentRate + Math.sign(diff) * maxStep;
  return Number((Math.round(stepped * 20) / 20).toFixed(2));
}

/**
 * 计算标记段落内部的零跳变平滑过渡包络（`rampProgress` 淡入、`recoveryFactor` 淡出、`reachFactor` 时长渐近系数）：
 * - 在 `mark.start_ms` 处 `rampProgress = 0`（完全贴合正常音量 0 dB，消除入段阶跃）；
 * - 经淡入窗口平滑升至平台区 `1`，并在出段恢复窗口平滑回落至 `0`；
 * - `reachFactor = 1 - exp(-duration / tau)`：短段落仅温和向目标过渡一部分即平滑回落，不强行冲顶，彻底避免忽大忽低。
 */
export function markEnvelope(
  mark: PlaybackMark | AttentionZone,
  positionMs: number,
): { rampProgress: number; recoveryFactor: number; reachFactor: number } {
  if (mark.kind === "cruise") {
    return { rampProgress: 0, recoveryFactor: 0, reachFactor: 0 };
  }
  const duration = Math.max(1, mark.end_ms - mark.start_ms);
  const isFiller = mark.kind === "filler";
  const tauMs = isFiller ? FILLER_DB_REACH_TAU_MS : KEY_DB_REACH_TAU_MS;
  const reachFactor = 1 - Math.exp(-duration / tauMs);

  if (duration < 600 || positionMs <= mark.start_ms || positionMs >= mark.end_ms) {
    return { rampProgress: 0, recoveryFactor: 0, reachFactor };
  }

  const recoveryWindowMs = Math.min(3_000, Math.max(600, Math.round(duration * 0.28)));
  const restoredHoldMs = Math.min(400, Math.max(120, Math.round(recoveryWindowMs * 0.18)));
  const peakEndMs = Math.max(mark.start_ms + 1, mark.end_ms - recoveryWindowMs);
  const restoredAtMs = Math.max(peakEndMs + 1, mark.end_ms - restoredHoldMs);

  const availableAttackMs = Math.max(1, peakEndMs - mark.start_ms);
  const fadeInWindowMs = Math.min(isFiller ? 8_000 : 2_400, availableAttackMs);

  const elapsedMs = Math.max(0, Math.min(fadeInWindowMs, positionMs - mark.start_ms));
  const rampProgress = smoothstep(elapsedMs / fadeInWindowMs);

  if (positionMs <= peakEndMs) {
    return { rampProgress, recoveryFactor: 1, reachFactor };
  }
  if (positionMs >= restoredAtMs) {
    return { rampProgress, recoveryFactor: 0, reachFactor };
  }
  const recRaw = (positionMs - peakEndMs) / Math.max(1, restoredAtMs - peakEndMs);
  return {
    rampProgress,
    recoveryFactor: 1 - smoothstep(recRaw),
    reachFactor,
  };
}

/**
 * 计算播放位置在标记区间内的平滑过渡进度 [0, 1]。
 */
export function markProgress(mark: PlaybackMark | AttentionZone, positionMs: number): number {
  return markEnvelope(mark, positionMs).rampProgress;
}

/**
 * 无用内容（filler）的恒定目标倍速（兼容旧签名，内部委托给 `resolveMarkPlaybackRate`）。
 */
export function fillerPlaybackRateAt(
  mark: PlaybackMark | AttentionZone,
  _positionMs?: number,
  baseRate = 1,
  cps = DEFAULT_SPEECH_CPS,
): number {
  if (mark.kind !== "filler") return baseRate;
  return resolveMarkPlaybackRate(mark, { baseRate, cps });
}

/**
 * 计算当前位置相对正常音量的平滑分贝偏移（dB）：
 * - 普通内容、巡航区（cruise）与进出段落边界：0 dB（零突变）
 * - 无用内容（filler）：按段落时长与包络丝滑向 -1.5 dB 渐近过渡，出段前平滑回到 0 dB
 * - 重点内容（key）：按段落时长与包络丝滑向 +1.5 dB 渐近过渡，出段前平滑回到 0 dB
 */
export function markVolumeDbAt(
  mark: PlaybackMark | AttentionZone | null,
  positionMs: number,
): number {
  if (!mark || mark.kind === "cruise" || positionMs <= mark.start_ms || positionMs >= mark.end_ms) {
    return 0;
  }
  const { rampProgress, recoveryFactor, reachFactor } = markEnvelope(mark, positionMs);
  const envelope = rampProgress * recoveryFactor * reachFactor;
  if (envelope <= 1e-3) return 0;
  const targetDb = mark.kind === "filler" ? -FILLER_MAX_DB_DROP : mark.kind === "key" ? KEY_MAX_DB_BOOST : 0;
  return Number((targetDb * envelope).toFixed(3));
}

/**
 * 将当前标记段的平滑分贝偏移转换为线性音量变化比例 `delta`（`10^(dB/20) - 1`）。
 */
export function markVolumeDeltaAt(
  mark: PlaybackMark | AttentionZone | null,
  positionMs: number,
): number {
  const db = markVolumeDbAt(mark, positionMs);
  if (Math.abs(db) < 0.02) return 0;
  const linearRatio = Math.pow(10, db / 20);
  return Number((linearRatio - 1).toFixed(4));
}

/**
 * 计算普通内容的基准输出音量（0~1）：
 * 当存在重点/无用标记且用户音量接近满格时，按 -1.5 dB（≈ 0.8414）为普通内容预留动态余量，
 * 使重点内容向 +1.5 dB 丝滑提升时不触顶削波，且回到普通内容时严密恢复正常基准音量。
 */
export function normalVolumeAt(baseVolume: number, hasMarks = true): number {
  const clampedBase = Math.min(1, Math.max(0, baseVolume));
  if (!hasMarks || clampedBase === 0) return clampedBase;
  return clampedBase > NORMAL_VOLUME_HEADROOM_SCALE
    ? Number((clampedBase * NORMAL_VOLUME_HEADROOM_SCALE).toFixed(4))
    : clampedBase;
}

/**
 * 由用户基础音量与当前音量变化比例 `delta` 计算实际输出给播放器的有效音量（0~1）。
 */
export function effectiveVolumeFromDelta(
  baseVolume: number,
  delta: number,
  hasMarks = true,
): number {
  const normal = normalVolumeAt(baseVolume, hasMarks);
  if (normal === 0 || delta === 0) return normal;
  return Number(Math.min(1, Math.max(0, normal * (1 + delta))).toFixed(4));
}

/**
 * 根据用户设定的基础音量（0~1）与当前标记段计算实际输出到播放器的有效音量（0~1）。
 */
export function effectiveVolumeAt(
  baseVolume: number,
  mark: PlaybackMark | AttentionZone | null,
  positionMs: number,
  hasMarks = true,
): number {
  const delta = markVolumeDeltaAt(mark, positionMs);
  return effectiveVolumeFromDelta(baseVolume, delta, hasMarks);
}

/**
 * 一阶分贝变化率限制器（Slew-Rate Limiter）：
 * 限制相邻两次连续播放更新之间的最大音量跳变不超过 `maxStepDb`（默认 0.35 dB），
 * 即使遇到标记提前退出或紧邻切换，也保证听感丝滑过渡、绝不忽大忽低。
 */
export function smoothVolumeStep(
  currentVolume: number,
  targetVolume: number,
  maxStepDb = MAX_VOLUME_SLEW_DB_PER_STEP,
): number {
  if (currentVolume <= 0 || targetVolume <= 0) return targetVolume;
  if (Math.abs(currentVolume - targetVolume) < 1e-4) return targetVolume;
  const currentDb = 20 * Math.log10(Math.max(1e-4, currentVolume));
  const targetDb = 20 * Math.log10(Math.max(1e-4, targetVolume));
  const diffDb = targetDb - currentDb;
  if (Math.abs(diffDb) <= maxStepDb) {
    return targetVolume;
  }
  const steppedDb = currentDb + Math.sign(diffDb) * maxStepDb;
  return Number(Math.min(1, Math.max(0, Math.pow(10, steppedDb / 20))).toFixed(4));
}

/**
 * 二分查找距离 `positionMs` 最近的下一个标记边界时间点（`start_ms` 或 `end_ms`），
 * 供播放器在普通段落零轮询休眠、仅按边界精准唤醒。
 */
export function nextMarkBoundaryMs(
  marks: ReadonlyArray<Pick<PlaybackMark, "start_ms" | "end_ms">>,
  positionMs: number,
): number | null {
  if (marks.length === 0) return null;
  let low = 0;
  let high = marks.length - 1;
  let nextIdx = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const m = marks[mid];
    if (positionMs < m.start_ms) {
      nextIdx = mid;
      high = mid - 1;
    } else if (positionMs < m.end_ms) {
      return m.end_ms;
    } else {
      low = mid + 1;
    }
  }
  return nextIdx >= 0 ? marks[nextIdx].start_ms : null;
}

export function markAt<T extends Pick<PlaybackMark, "start_ms" | "end_ms">>(
  marks: readonly T[],
  positionMs: number,
): T | null {
  let low = 0;
  let high = marks.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const mark = marks[middle];
    if (positionMs < mark.start_ms) high = middle - 1;
    else if (positionMs >= mark.end_ms) low = middle + 1;
    else return mark;
  }
  return null;
}

/** 一句文稿落在哪条标记里。用这句的开始时间判断。 */
export function markForSegment(marks: PlaybackMark[], startMs: number): PlaybackMark | null {
  return markAt(marks, startMs);
}

/** 进度条与文稿重点起点标记的最小间隔与上限，避免密密麻麻连成串。 */
export const MIN_KEY_MARK_GAP_MS = 60_000;
export const MAX_KEY_MARKS = 8;

const OVERVIEW_TIMESTAMP_RE =
  /\[(\d{1,3}:\d{2}(?::\d{2})?)(?:\s*[-~～—–]\s*\d{1,3}:\d{2}(?::\d{2})?)?\]/g;

function parseOverviewClock(clock: string): number {
  const parts = clock.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
}

function cleanOverviewPointLabel(rawLine: string): string {
  const withoutBullet = rawLine
    .trim()
    .replace(/^([-*•]|\d+[.、])\s+/, "")
    .replace(new RegExp(OVERVIEW_TIMESTAMP_RE.source, "g"), "")
    .replace(/\*\*/g, "")
    .trim()
    .replace(/^[：:、，,；;。\s]+|[：:、，,；;。\s]+$/g, "");
  if (!withoutBullet) return "";

  const colonIdx = withoutBullet.indexOf("：");
  if (colonIdx >= 2 && colonIdx <= 16) {
    return withoutBullet.slice(0, colonIdx).trim();
  }
  for (const sep of ["，", "；", "。"]) {
    const idx = withoutBullet.indexOf(sep);
    if (idx >= 4 && idx <= 24) {
      return withoutBullet.slice(0, idx).trim();
    }
  }
  return withoutBullet.slice(0, 28).trim();
}

type OverviewChapterLike = {
  start_ms: number;
  end_ms?: number;
  title: string;
};

type SegmentLike = {
  id?: number;
  segment_idx?: number;
  start_ms: number;
  end_ms: number;
  text?: string;
};

function parseAllOverviewTimestamps(line: string): number[] {
  const out: number[] = [];
  const regex = new RegExp(OVERVIEW_TIMESTAMP_RE.source, "g");
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(line)) !== null) {
    const ms = parseOverviewClock(match[1]);
    if (ms > 0 && !out.includes(ms)) {
      out.push(ms);
    }
  }
  return out;
}

function extractLabelKeywords(label: string): string[] {
  const tokens = label
    .replace(/[：:、，,。；;（）()“”"'—\-与及和的之]/g, " ")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const out: string[] = [];
  for (const token of tokens) {
    const head = token.slice(0, 6);
    if (!out.includes(head)) out.push(head);
    if (token.length >= 4) {
      const tail = token.slice(-3);
      if (!out.includes(tail)) out.push(tail);
    }
  }
  return out;
}

function isTrivialLeadInSegment(text?: string): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim().replace(/^[，。、；：！？,.!?\s]+|[，。、；：！？,.!?\s]+$/g, "");
  if (!trimmed) return true;
  if (trimmed.length <= 3) return true;
  return TRIVIAL_KEY_LEAD_IN_RE.test(trimmed);
}

function snapToStartSegment(
  targetMs: number,
  segments: SegmentLike[],
  label = "",
  fillerMarks: PlaybackMark[] = [],
): { start_ms: number; end_ms: number; segment_idx?: number } {
  if (segments.length === 0) {
    return { start_ms: targetMs, end_ms: targetMs + 4_000 };
  }
  const inFiller = (seg: SegmentLike) =>
    fillerMarks.some((f) => seg.start_ms < f.end_ms && f.start_ms < seg.end_ms);
  const isNonEmpty = (seg: SegmentLike) =>
    typeof seg.text !== "string" || seg.text.trim().length > 0;

  let baseIdx = segments.findIndex(
    (seg) => seg.end_ms > targetMs && isNonEmpty(seg) && !inFiller(seg),
  );
  if (baseIdx === -1) {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (isNonEmpty(segments[i]) && !inFiller(segments[i])) {
        baseIdx = i;
        break;
      }
    }
  }
  if (baseIdx === -1) baseIdx = segments.length - 1;

  let chosenIdx = baseIdx;
  const baseStart = segments[baseIdx].start_ms;
  const lookaheadLimit = baseStart + 22_000;
  const keywords = label ? extractLabelKeywords(label) : [];

  if (keywords.length > 0 && typeof segments[baseIdx].text === "string") {
    const baseText = segments[baseIdx].text ?? "";
    const baseMatches = keywords.some((kw) => baseText.includes(kw));
    if (!baseMatches) {
      for (let i = baseIdx; i < segments.length; i += 1) {
        const seg = segments[i];
        if (seg.start_ms > lookaheadLimit) break;
        const txt = seg.text?.trim() ?? "";
        if (!txt || inFiller(seg) || isTrivialLeadInSegment(txt)) continue;
        if (keywords.some((kw) => txt.includes(kw))) {
          chosenIdx = i;
          break;
        }
      }
    }
  }

  if (isTrivialLeadInSegment(segments[chosenIdx].text)) {
    for (let i = chosenIdx; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.start_ms > lookaheadLimit) break;
      if (isNonEmpty(seg) && !inFiller(seg) && !isTrivialLeadInSegment(seg.text)) {
        chosenIdx = i;
        break;
      }
    }
  }

  const chosen = segments[chosenIdx];
  const start_ms = chosen.start_ms;
  const maxEnd = start_ms + 8_000;
  let end_ms = Math.max(start_ms + 1, Math.min(chosen.end_ms, maxEnd));

  if (typeof chosen.text === "string") {
    for (let i = chosenIdx + 1; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.start_ms >= maxEnd) break;
      if (seg.start_ms - end_ms > 2_000) break;
      if (inFiller(seg)) break;
      if (isNonEmpty(seg) && seg.end_ms > seg.start_ms) {
        end_ms = Math.min(maxEnd, seg.end_ms);
        if (end_ms >= start_ms + 5_000) break;
      }
    }
  }

  return { start_ms, end_ms, segment_idx: chosen.segment_idx };
}

function thinKeyMarks(marks: PlaybackMark[], minGapMs = MIN_KEY_MARK_GAP_MS): PlaybackMark[] {
  const sorted = [...marks].sort((a, b) => a.start_ms - b.start_ms);
  const kept: PlaybackMark[] = [];
  for (const mark of sorted) {
    const prev = kept[kept.length - 1];
    if (prev && mark.start_ms - prev.start_ms < minGapMs) {
      continue;
    }
    kept.push({
      ...mark,
      end_ms: Math.max(mark.start_ms + 1, Math.min(mark.end_ms, mark.start_ms + 8_000)),
    });
    if (kept.length >= MAX_KEY_MARKS) break;
  }
  return kept;
}

/**
 * 根据「概览」（整体摘要核心要点 + 重点章节）提取特别重要内容的起点标记。
 * 只标记每个核心要点的起始句（起点），不把整段讲解每一句都标成重点。
 */
export function deriveOverviewKeyMarks({
  summary,
  chapters = [],
  segments = [],
  fallbackMarks = [],
}: {
  summary?: string | null;
  chapters?: OverviewChapterLike[];
  segments?: SegmentLike[];
  fallbackMarks?: PlaybackMark[];
}): PlaybackMark[] {
  const fillerMarks = fallbackMarks.filter((m) => m.kind === "filler");
  const sortedSegments = [...segments].sort((a, b) => a.start_ms - b.start_ms);
  const bulletCandidates: Array<{ timestamps: number[]; label: string }> = [];

  if (summary && summary.trim()) {
    for (const line of summary.split("\n")) {
      const trimmed = line.trim();
      if (!/^([-*•]|\d+[.、])\s+/.test(trimmed)) continue;
      const timestamps = parseAllOverviewTimestamps(trimmed);
      if (timestamps.length === 0) continue;
      const label = cleanOverviewPointLabel(trimmed);
      if (!label) continue;
      bulletCandidates.push({ timestamps, label });
    }
  }

  const kept: PlaybackMark[] = [];
  if (bulletCandidates.length > 0) {
    bulletCandidates.sort((a, b) => (a.timestamps[0] ?? 0) - (b.timestamps[0] ?? 0));
    for (const item of bulletCandidates) {
      if (kept.length >= MAX_KEY_MARKS) break;
      for (const targetMs of item.timestamps) {
        const snapped = snapToStartSegment(targetMs, sortedSegments, item.label, fillerMarks);
        const farEnough = kept.every(
          (existing) => Math.abs(snapped.start_ms - existing.start_ms) >= MIN_KEY_MARK_GAP_MS,
        );
        if (farEnough) {
          const nextIdx = kept.length;
          kept.push({
            id: -(nextIdx + 1),
            segment_idx: snapped.segment_idx ?? nextIdx,
            start_ms: snapped.start_ms,
            end_ms: snapped.end_ms,
            kind: "key",
            label: item.label,
          });
          kept.sort((a, b) => a.start_ms - b.start_ms);
          break;
        }
      }
    }
  }

  if ((kept.length === 0 || (kept.length < 4 && chapters.length > 0)) && chapters.length > 0) {
    const sortedChapters = [...chapters].sort((a, b) => a.start_ms - b.start_ms);
    for (const chapter of sortedChapters) {
      if (kept.length >= MAX_KEY_MARKS) break;
      if (chapter.start_ms <= 0 && sortedChapters.length > 1) continue;
      const label = chapter.title.trim().slice(0, 28);
      if (!label || /收束|答疑安排|课程收尾/.test(label)) continue;
      const snapped = snapToStartSegment(
        Math.max(0, chapter.start_ms),
        sortedSegments,
        label,
        fillerMarks,
      );
      const farEnough = kept.every(
        (existing) => Math.abs(snapped.start_ms - existing.start_ms) >= MIN_KEY_MARK_GAP_MS,
      );
      if (farEnough) {
        const nextIdx = kept.length;
        kept.push({
          id: -(nextIdx + 1),
          segment_idx: snapped.segment_idx ?? nextIdx,
          start_ms: snapped.start_ms,
          end_ms: snapped.end_ms,
          kind: "key",
          label,
        });
        kept.sort((a, b) => a.start_ms - b.start_ms);
      }
    }
  }

  if (kept.length > 0) {
    return kept.map((mark, idx) => ({
      ...mark,
      id: -(idx + 1),
      end_ms: Math.max(mark.start_ms + 1, Math.min(mark.end_ms, mark.start_ms + 8_000)),
    }));
  }

  const keyFallbacks = fallbackMarks.filter((m) => m.kind === "key");
  if (keyFallbacks.length === 0) return [];
  return thinKeyMarks(keyFallbacks);
}

/** 这批重点是不是都来自大模型逐段判断：是的话它们本身就是完整的重点段，不要再抽稀、扩窗。 */
export function isTrustedKeySet(keys: PlaybackMark[]): boolean {
  return keys.length > 0 && keys.every((k) => k.kind === "key" && k.source === "llm");
}

/**
 * 重点从哪来：大模型逐段判断出的重点（`source = llm`）最可信，直接用；
 * 没有时才从摘要要点 / 章节时间戳推导（`deriveOverviewKeyMarks`）。
 */
export function deriveAttentionKeyMarks(
  args: Parameters<typeof deriveOverviewKeyMarks>[0],
): PlaybackMark[] {
  const llmKeys = (args.fallbackMarks ?? []).filter((m) => m.kind === "key" && m.source === "llm");
  return llmKeys.length > 0 ? llmKeys : deriveOverviewKeyMarks(args);
}

/** 保留无用加速区间（filler），并将重点标记替换为概览起点标记；若两者重叠则重点优先并裁剪无用段。 */
export function mergePlaybackMarksWithOverview(
  marks: PlaybackMark[],
  overviewKeyMarks: PlaybackMark[],
): PlaybackMark[] {
  const keys =
    overviewKeyMarks.length > 0
      ? overviewKeyMarks
      : thinKeyMarks(marks.filter((m) => m.kind === "key"));
  const rawFillers = marks.filter(
    (m) => m.kind === "filler" && m.end_ms - m.start_ms >= MIN_FILLER_DURATION_MS,
  );
  const cleanFillers: PlaybackMark[] = [];
  for (const filler of rawFillers) {
    let slices: Array<[number, number]> = [[filler.start_ms, filler.end_ms]];
    for (const key of keys) {
      const nextSlices: Array<[number, number]> = [];
      for (const [s, e] of slices) {
        if (key.end_ms <= s || key.start_ms >= e) {
          nextSlices.push([s, e]);
        } else {
          if (key.start_ms > s) nextSlices.push([s, key.start_ms]);
          if (key.end_ms < e) nextSlices.push([key.end_ms, e]);
        }
      }
      slices = nextSlices;
    }
    for (const [s, e] of slices) {
      if (e - s >= MIN_FILLER_DURATION_MS) {
        cleanFillers.push({
          ...filler,
          start_ms: s,
          end_ms: e,
        });
      }
    }
  }
  return [...cleanFillers, ...keys].sort(
    (a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms,
  );
}

/**
 * 若后端已存储合理的 `playback_marks` 则直接采用（同时过滤不足 3s 的旧版残片）；
 * 若尚未生成，则根据文稿开场寒暄、设备确认、收尾道别与强重点词自动识别重点与无用段落。
 */
export function resolvePlaybackMarks(
  explicitMarks: PlaybackMark[],
  segments: Pick<TranscriptSegment, "segment_idx" | "start_ms" | "end_ms" | "text">[],
): PlaybackMark[] {
  const validExplicitFillers = explicitMarks.filter(
    (m) => m.kind === "filler" && m.end_ms - m.start_ms >= MIN_FILLER_DURATION_MS,
  );
  const validExplicitKeys = explicitMarks.filter(
    (m) => m.kind === "key" && m.end_ms > m.start_ms,
  );
  if (segments.length === 0) {
    if (validExplicitFillers.length + validExplicitKeys.length > 0) {
      return mergePlaybackMarksWithOverview(
        validExplicitFillers,
        isTrustedKeySet(validExplicitKeys) ? validExplicitKeys : thinKeyMarks(validExplicitKeys),
      );
    }
    return explicitMarks;
  }

  const firstMs = segments[0]?.start_ms ?? 0;
  const lastMs = segments[segments.length - 1]?.end_ms ?? 0;
  const totalDuration = Math.max(1, lastMs - firstMs);
  const openingLimitMs = firstMs + Math.min(180_000, Math.max(45_000, Math.floor(totalDuration / 10)));
  const closingStartMs = Math.max(
    firstMs,
    lastMs - Math.min(100_000, Math.max(45_000, Math.floor(totalDuration / 12))),
  );

  // 开场候场段：点名问候 → 等学员/报人数 → 倒计时 → 设备检查连成的一片废话。
  const openingWaitSpan = detectOpeningWaitSpan(segments, openingLimitMs);

  const PRE_CLASS_WAIT_RE =
    /(?:再等|陆续进来|都进来了|现在有几个|80多个|将近100个|大概60位|看到.*PPT|有看到吗|帮我call|帮我扣)/i;

  const isFillerSeg = segments.map((seg) => {
    if (seg.end_ms <= seg.start_ms) return false;
    const text = seg.text.trim();
    if (!text) return true;
    if (KEY_CUE_RE.test(text) || SUBSTANTIVE_TEACHING_RE.test(text)) return false;
    if (STRONG_FILLER_CUE_RE.test(text)) return true;
    if (
      seg.start_ms <= openingLimitMs &&
      (OPENING_FILLER_CUE_RE.test(text) || PRE_CLASS_WAIT_RE.test(text))
    ) {
      return true;
    }
    if (seg.end_ms >= closingStartMs && CLOSING_FILLER_CUE_RE.test(text)) return true;
    return false;
  });

  // 候场段里的句子一律算无用（包括夹在中间的随口话）。
  // 不这么做，这些随口话会被当成「实质内容」，把候场段拦腰截断成几段——
  // 用户看到的就是「整片都是废话，却只有零星几句被加速」。
  if (openingWaitSpan) {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.start_ms >= openingWaitSpan.start_ms && seg.end_ms <= openingWaitSpan.end_ms) {
        isFillerSeg[i] = true;
      }
    }
  }

  // 开场直播等待整块聚合：在开场窗口内，若首尾均出现等学员进场/点名/设备确认信号，且中间未进入实质概念推导，则整块归入开场快略区
  let firstOpenFiller = -1;
  let lastOpenWait = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].start_ms > openingLimitMs) break;
    if (isFillerSeg[i] && firstOpenFiller === -1) {
      firstOpenFiller = i;
    }
    if (PRE_CLASS_WAIT_RE.test(segments[i].text)) {
      lastOpenWait = i;
    }
  }
  if (firstOpenFiller !== -1 && lastOpenWait > firstOpenFiller) {
    const hasCoreBetween = segments
      .slice(firstOpenFiller, lastOpenWait + 1)
      .some((s) => KEY_CUE_RE.test(s.text) || CORE_CONCEPT_GUARD_RE.test(s.text));
    if (!hasCoreBetween) {
      for (let k = firstOpenFiller; k <= lastOpenWait; k += 1) {
        if (!CLASS_START_CUE_RE.test(segments[k].text)) {
          isFillerSeg[k] = true;
        }
      }
    }
  }

  for (let i = 0; i < segments.length; i += 1) {
    if (!isFillerSeg[i]) continue;
    let nextFiller = -1;
    for (let j = i + 1; j < segments.length; j += 1) {
      if (segments[j].start_ms - segments[i].end_ms > CLUSTER_BRIDGE_GAP_MS) break;
      if (isFillerSeg[j]) {
        nextFiller = j;
        break;
      }
      const bridgeText = segments[j].text
        .trim()
        .replace(/^[，。、；：！？,.!?\s]+|[，。、；：！？,.!?\s]+$/g, "");
      if (
        bridgeText &&
        (KEY_CUE_RE.test(bridgeText) ||
          SUBSTANTIVE_TEACHING_RE.test(bridgeText) ||
          !SHORT_BRIDGE_RE.test(bridgeText))
      ) {
        break;
      }
    }
    if (nextFiller !== -1) {
      for (let k = i + 1; k < nextFiller; k += 1) {
        isFillerSeg[k] = true;
      }
      i = nextFiller - 1;
    }
  }

  const drafts: PlaybackMark[] = [];
  let lastFillerSegIdx = -2;
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (seg.end_ms <= seg.start_ms) continue;
    const text = seg.text.trim();
    let kind: "filler" | "key" | null = null;
    if (isFillerSeg[idx]) {
      kind = "filler";
    } else if (text && KEY_CUE_RE.test(text)) {
      kind = "key";
    }
    if (!kind) continue;
    const cleanLabel =
      kind === "key"
        ? text.replace(/^[，。、；：！？\s]+/, "").slice(0, 16).trim()
        : "";
    const previous = drafts[drafts.length - 1];
    const isContiguousFiller =
      kind === "filler" && lastFillerSegIdx === idx - 1;
    if (kind === "filler") {
      lastFillerSegIdx = idx;
    }
    if (
      previous &&
      previous.kind === kind &&
      (kind !== "filler" || isContiguousFiller) &&
      seg.start_ms <= previous.end_ms + MERGE_GAP_MS
    ) {
      previous.end_ms = Math.max(previous.end_ms, seg.end_ms);
      if (!previous.label && cleanLabel) {
        previous.label = cleanLabel;
      }
      continue;
    }
    drafts.push({
      id: -(drafts.length + 1),
      segment_idx: seg.segment_idx,
      start_ms: seg.start_ms,
      end_ms: seg.end_ms,
      kind,
      label: cleanLabel,
    });
  }
  const minFillerMs =
    segments.length >= 20 ? MACRO_MIN_FILLER_DURATION_MS : MIN_FILLER_DURATION_MS;
  const heuristicFillers = drafts.filter(
    (d) => d.kind === "filler" && d.end_ms - d.start_ms >= minFillerMs,
  );
  const filteredExplicitFillers = validExplicitFillers.filter(
    (d) => d.end_ms - d.start_ms >= minFillerMs,
  );
  const hasNonFillerBetween = (endMs: number, startMs: number) =>
    segments.some(
      (s, i) =>
        !isFillerSeg[i] &&
        s.text.trim().length > 0 &&
        s.start_ms >= endMs &&
        s.end_ms <= startMs &&
        (KEY_CUE_RE.test(s.text) || SUBSTANTIVE_TEACHING_RE.test(s.text) || !SHORT_BRIDGE_RE.test(s.text.trim())),
    );
  const mergeGap = segments.length >= 20 ? 8_000 : MERGE_GAP_MS;

  // 落在候场段里的「重点」不是重点：整条降级为无用内容。
  // 不降级的话，这段会被按重点段慢放（0.9×）还挂上「重点」标签，比不处理更糟。
  const waitDemotedFillers: PlaybackMark[] = [];
  const keptExplicitKeys: PlaybackMark[] = [];
  for (const key of validExplicitKeys) {
    const { keep, demote } = splitMarkByWaitSpan(key, openingWaitSpan);
    if (keep) keptExplicitKeys.push(keep);
    if (demote) waitDemotedFillers.push(demote);
  }

  // 候场段整体作为一个无用块，保证它被当成**一整块**处理，而不是零星几句。
  const waitSpanFillers: PlaybackMark[] = openingWaitSpan
    ? [
        {
          id: -900_001,
          segment_idx: 0,
          start_ms: openingWaitSpan.start_ms,
          end_ms: openingWaitSpan.end_ms,
          kind: "filler",
          label: "开场候场",
        },
      ]
    : [];

  const combinedFillers: PlaybackMark[] = [];
  for (const item of [
    ...filteredExplicitFillers,
    ...heuristicFillers,
    ...waitDemotedFillers,
    ...waitSpanFillers,
  ].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms)) {
    const prev = combinedFillers[combinedFillers.length - 1];
    if (
      prev &&
      item.start_ms <= prev.end_ms + mergeGap &&
      !hasNonFillerBetween(prev.end_ms, item.start_ms)
    ) {
      prev.end_ms = Math.max(prev.end_ms, item.end_ms);
      if (!prev.label && item.label) prev.label = item.label;
    } else {
      combinedFillers.push({ ...item });
    }
  }
  const fillers = combinedFillers.slice(0, 80);
  // 大模型逐段判出的重点是完整的段，原样保留；规则/摘要推出的重点是「图钉」，要抽稀（≥60s、最多 8 个）。
  const keys = isTrustedKeySet(keptExplicitKeys)
    ? keptExplicitKeys
    : keptExplicitKeys.length > 0
      ? thinKeyMarks(keptExplicitKeys)
      : thinKeyMarks(drafts.filter((d) => d.kind === "key"));
  const merged = mergePlaybackMarksWithOverview(fillers, keys);
  return merged.length > 0 ? merged : explicitMarks;
}

/**
 * 将变速边界时间点吸附到最近的「句间换气静音间隙」（`seg[i].end_ms .. seg[i+1].start_ms` 的中点），
 * 避免在讲师发音字词中间硬切 `playbackRate` 造成音画顿挫。
 */
export function snapToSentenceGap(
  targetMs: number,
  segments: Pick<TranscriptSegment, "start_ms" | "end_ms">[],
  maxShiftMs = 800,
): number {
  if (segments.length === 0) return targetMs;
  if (targetMs <= segments[0].start_ms) return targetMs;
  const lastEnd = segments[segments.length - 1].end_ms;
  if (targetMs >= lastEnd) return targetMs;
  let bestMs = targetMs;
  let bestDist = maxShiftMs + 1;
  let low = 0;
  let high = segments.length - 1;
  let center = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    center = mid;
    if (segments[mid].end_ms < targetMs) {
      low = mid + 1;
    } else if (segments[mid].start_ms > targetMs) {
      high = mid - 1;
    } else {
      break;
    }
  }
  const from = Math.max(0, center - 4);
  const to = Math.min(segments.length - 1, center + 4);
  for (let i = from; i <= to; i += 1) {
    const seg = segments[i];
    const prevEnd = i > 0 ? segments[i - 1].end_ms : seg.start_ms;
    const gapBeforeMid = prevEnd <= seg.start_ms ? Math.round((prevEnd + seg.start_ms) / 2) : seg.start_ms;
    const distBefore = Math.abs(gapBeforeMid - targetMs);
    if (distBefore < bestDist) {
      bestDist = distBefore;
      bestMs = gapBeforeMid;
    }
    const nextStart = i + 1 < segments.length ? segments[i + 1].start_ms : seg.end_ms;
    const gapAfterMid = seg.end_ms <= nextStart ? Math.round((seg.end_ms + nextStart) / 2) : seg.end_ms;
    const distAfter = Math.abs(gapAfterMid - targetMs);
    if (distAfter < bestDist) {
      bestDist = distAfter;
      bestMs = gapAfterMid;
    }
  }
  return bestMs;
}

/**
 * 将精简的重点起点标记（5~8s 图钉）扩展为完整的「重点精讲段落」（28~60s 核心概念推导块），
 * 使播放器在整个核心概念阐述期间保持认知保护倍速与 +1.5 dB 临场增益，而不是刚听完标题句就匆忙加速。
 */
export function expandKeyFocusZones(
  keyAnchors: PlaybackMark[],
  segments: Pick<TranscriptSegment, "segment_idx" | "start_ms" | "end_ms" | "text">[],
  fillerMarks: PlaybackMark[] = [],
): PlaybackMark[] {
  if (keyAnchors.length === 0 || segments.length < 15) {
    return keyAnchors;
  }
  const sortedKeys = [...keyAnchors].sort((a, b) => a.start_ms - b.start_ms);
  const inFiller = (startMs: number, endMs: number) =>
    fillerMarks.some((f) => startMs < f.end_ms && f.start_ms < endMs);

  return sortedKeys.map((key, idx) => {
    const nextKeyStart =
      idx + 1 < sortedKeys.length ? sortedKeys[idx + 1].start_ms - 4_000 : Number.POSITIVE_INFINITY;
    const maxEnd = Math.min(nextKeyStart, key.start_ms + MACRO_MAX_KEY_DURATION_MS);
    const minTarget = Math.min(maxEnd, key.start_ms + MACRO_MIN_KEY_DURATION_MS);
    const keywords = extractLabelKeywords(key.label);

    const startSegIdx = segments.findIndex((s) => s.end_ms > key.start_ms);
    if (startSegIdx === -1) return key;

    let endMs = Math.max(key.end_ms, segments[startSegIdx].end_ms);
    for (let i = startSegIdx + 1; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.start_ms >= maxEnd) break;
      if (inFiller(seg.start_ms, seg.end_ms)) break;
      const gap = seg.start_ms - endMs;
      if (gap > 4_000 && endMs >= minTarget) break;
      const text = seg.text.trim();
      if (!text) continue;
      if (CLOSING_FILLER_CUE_RE.test(text) || STRONG_FILLER_CUE_RE.test(text)) break;

      const withinMinWindow = seg.end_ms <= minTarget;
      const matchesConcept =
        keywords.some((kw) => text.includes(kw)) ||
        KEY_DERIVATION_CONTINUE_RE.test(text) ||
        KEY_CUE_RE.test(text) ||
        SUBSTANTIVE_TEACHING_RE.test(text);

      if (withinMinWindow || (matchesConcept && gap <= 2_800)) {
        endMs = Math.min(maxEnd, seg.end_ms);
      } else if (endMs >= minTarget) {
        break;
      } else {
        endMs = Math.min(maxEnd, seg.end_ms);
      }
    }

    const snappedStart = snapToSentenceGap(key.start_ms, segments, 500);
    const snappedEnd = Math.max(snappedStart + 5_000, snapToSentenceGap(endMs, segments, 600));
    return {
      ...key,
      start_ms: snappedStart,
      end_ms: snappedEnd,
    };
  });
}

/**
 * 构建覆盖全片的「三级宏观注意力时间轴（AttentionZones）」：
 * - Tier 1 `key`（重点精讲区，28~60s）：100% 注意力投入，回落 1.0x（高语速段 0.9x~0.95x）+ 渐近 +1.5 dB；
 * - Tier 2 `cruise`（常规铺垫巡航区，>=15s）：按语速密度自动 1.25x~1.40x 轻快巡航，0 dB 基准音量；
 * - Tier 3 `filler`（无用快略区，>=8s）：整块寒暄/等待/互动快略——够大的块（句数 > 3 或字数 >= 30）固定 3.0x，其余按语速 1.5x~1.8x，两者都渐近 -1.5 dB。
 */
export function buildAttentionZones({
  rawMarks,
  overviewKeyMarks,
  segments,
}: {
  rawMarks: PlaybackMark[];
  overviewKeyMarks: PlaybackMark[];
  segments: Pick<TranscriptSegment, "segment_idx" | "start_ms" | "end_ms" | "text">[];
}): AttentionZone[] {
  if (segments.length < 15) {
    const basic = mergePlaybackMarksWithOverview(rawMarks, overviewKeyMarks);
    return basic.map((m) => ({
      ...m,
      cps: measureMarkSpeechCps(m, segments),
      ...(m.kind === "filler" ? { fastFiller: isFastFillerSpan(m, segments) } : {}),
    }));
  }

  const rawFillers = rawMarks
    .filter((m) => m.kind === "filler" && m.end_ms - m.start_ms >= MACRO_MIN_FILLER_DURATION_MS)
    .map((m) => ({
      ...m,
      start_ms: snapToSentenceGap(m.start_ms, segments, 500),
      end_ms: snapToSentenceGap(m.end_ms, segments, 500),
    }))
    .filter((m) => m.end_ms - m.start_ms >= MACRO_MIN_FILLER_DURATION_MS);

  const rawKeys = rawMarks.filter((m) => m.kind === "key");
  const keySeeds =
    overviewKeyMarks.length > 0
      ? overviewKeyMarks
      : isTrustedKeySet(rawKeys)
        ? rawKeys
        : thinKeyMarks(rawKeys);
  // 大模型判出的重点本来就是完整的段：只把边界吸到句间空隙，不再按「图钉」扩成 45~75s 的窗。
  const expandedKeys = isTrustedKeySet(keySeeds)
    ? keySeeds.map((k) => ({
        ...k,
        start_ms: snapToSentenceGap(k.start_ms, segments, 500),
        end_ms: Math.max(
          snapToSentenceGap(k.start_ms, segments, 500) + 5_000,
          snapToSentenceGap(k.end_ms, segments, 600),
        ),
      }))
    : expandKeyFocusZones(keySeeds, segments, rawFillers);

  const cleanFillers: PlaybackMark[] = [];
  for (const filler of rawFillers) {
    let slices: Array<[number, number]> = [[filler.start_ms, filler.end_ms]];
    for (const key of expandedKeys) {
      const nextSlices: Array<[number, number]> = [];
      for (const [s, e] of slices) {
        if (key.end_ms <= s || key.start_ms >= e) {
          nextSlices.push([s, e]);
        } else {
          if (key.start_ms > s) nextSlices.push([s, key.start_ms]);
          if (key.end_ms < e) nextSlices.push([key.end_ms, e]);
        }
      }
      slices = nextSlices;
    }
    for (const [s, e] of slices) {
      if (e - s >= MACRO_MIN_FILLER_DURATION_MS) {
        cleanFillers.push({ ...filler, start_ms: s, end_ms: e });
      }
    }
  }

  const primaryZones: AttentionZone[] = [...cleanFillers, ...expandedKeys]
    .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms)
    .map((z) => ({
      ...z,
      cps: measureMarkSpeechCps(z, segments),
      // 无用块够大才整块固定三倍速；小碎句仍走按语速浮动的轻快略。
      ...(z.kind === "filler" ? { fastFiller: isFastFillerSpan(z, segments) } : {}),
    }));

  const firstMs = segments[0]?.start_ms ?? 0;
  const lastMs = segments[segments.length - 1]?.end_ms ?? 0;
  const cruiseZones: AttentionZone[] = [];
  const CRUISE_WINDOW_TARGET_MS = 45_000;

  let cursorMs = firstMs;
  for (const zone of [...primaryZones, { start_ms: lastMs, end_ms: lastMs, kind: "key" as const, label: "" }]) {
    const gapEnd = Math.min(lastMs, zone.start_ms);
    if (gapEnd - cursorMs >= MACRO_MIN_CRUISE_DURATION_MS) {
      let winStart = cursorMs;
      while (gapEnd - winStart >= MACRO_MIN_CRUISE_DURATION_MS) {
        const remaining = gapEnd - winStart;
        const rawWinEnd =
          remaining < CRUISE_WINDOW_TARGET_MS * 1.4 ? gapEnd : winStart + CRUISE_WINDOW_TARGET_MS;
        const winEnd =
          rawWinEnd >= gapEnd
            ? gapEnd
            : Math.min(gapEnd, Math.max(winStart + MACRO_MIN_CRUISE_DURATION_MS, snapToSentenceGap(rawWinEnd, segments, 1_200)));
        const span = { start_ms: winStart, end_ms: winEnd };
        const cps = measureMarkSpeechCps(span, segments);
        const prevCruise = cruiseZones[cruiseZones.length - 1];
        if (prevCruise && prevCruise.end_ms === winStart) {
          const prevRate = resolveMarkPlaybackRate(prevCruise, { baseRate: 1, cps: prevCruise.cps });
          const nextRate = resolveMarkPlaybackRate({ ...span, kind: "cruise", label: "常规铺垫巡航", cps }, { baseRate: 1, cps });
          if (Math.abs(prevRate - nextRate) < 0.08) {
            prevCruise.end_ms = winEnd;
            prevCruise.cps = measureMarkSpeechCps(prevCruise, segments);
            winStart = winEnd;
            continue;
          }
        }
        cruiseZones.push({
          id: -(1000 + cruiseZones.length + 1),
          start_ms: winStart,
          end_ms: winEnd,
          kind: "cruise",
          label: "常规铺垫巡航",
          cps,
        });
        winStart = winEnd;
      }
    }
    cursorMs = Math.max(cursorMs, zone.end_ms);
  }

  return [...primaryZones, ...cruiseZones].sort(
    (a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms,
  );
}
