import { describe, expect, it } from "vitest";
import {
  buildAttentionZones,
  countSentences,
  deriveAttentionKeyMarks,
  detectOpeningWaitSpan,
  FILLER_FAST_CHAR_THRESHOLD,
  FILLER_FAST_PLAYBACK_RATE,
  FILLER_FAST_SENTENCE_THRESHOLD,
  isFastFillerSpan,
  measureFillerSpanSize,
  qualifiesFillerFastSpan,
  resolveMarkPlaybackRate,
  resolvePlaybackMarks,
  splitMarkByWaitSpan,
} from "./playbackMarks";
import type { TranscriptSegment } from "./types";

let nextId = 1;
function seg(startMs: number, endMs: number, text: string): TranscriptSegment {
  return {
    id: nextId++,
    video_id: "v1",
    segment_idx: nextId,
    start_ms: startMs,
    end_ms: endMs,
    text,
  };
}

describe("countSentences", () => {
  it("splits a segment that carries several sentences", () => {
    expect(countSentences("能听到吗？能看到我的画面吗？")).toBe(2);
    expect(countSentences("先签到，帮我扣个1")).toBe(1);
    expect(countSentences("好。")).toBe(1);
  });

  it("treats blank text as no sentence at all", () => {
    expect(countSentences("")).toBe(0);
    expect(countSentences("   ")).toBe(0);
    expect(countSentences("。！？")).toBe(0);
  });
});

describe("measureFillerSpanSize", () => {
  const segments = [
    seg(0, 5_000, "能听到吗？能看到画面吗？"),
    seg(6_000, 11_000, "先签到"),
    seg(12_000, 17_000, "今天讲生年四化"),
  ];

  it("only counts the sentences that overlap the block", () => {
    const size = measureFillerSpanSize({ start_ms: 0, end_ms: 12_000 }, segments);
    // 第一段两句 + 第二段一句；第三段（12s 之后）不计入。
    expect(size.sentences).toBe(3);
  });

  it("counts characters without punctuation", () => {
    const size = measureFillerSpanSize({ start_ms: 0, end_ms: 6_000 }, segments);
    expect(size.chars).toBe(10); // 「能听到吗能看到画面吗」= 10 个字
  });
});

describe("qualifiesFillerFastSpan", () => {
  it("accepts a block with more than 3 sentences", () => {
    expect(qualifiesFillerFastSpan({ sentences: FILLER_FAST_SENTENCE_THRESHOLD + 1, chars: 4 })).toBe(
      true,
    );
  });

  it("accepts a block with at least 30 characters", () => {
    expect(qualifiesFillerFastSpan({ sentences: 1, chars: FILLER_FAST_CHAR_THRESHOLD })).toBe(true);
  });

  it("rejects a small block that is neither long enough nor dense enough", () => {
    expect(qualifiesFillerFastSpan({ sentences: FILLER_FAST_SENTENCE_THRESHOLD, chars: 4 })).toBe(
      false,
    );
    expect(
      qualifiesFillerFastSpan({
        sentences: 1,
        chars: FILLER_FAST_CHAR_THRESHOLD - 1,
      }),
    ).toBe(false);
  });

  it("reads the block size from the transcript", () => {
    // 第一段含 2 句（问号切开），后面每段 1 句。
    const threeSentences = [
      seg(0, 5_000, "能听到吗？能看到画面吗？"),
      seg(6_000, 11_000, "先签到"),
    ];
    const fourSentences = [...threeSentences, seg(12_000, 17_000, "帮我扣个1")];

    // 2 句 13 字：句数没超过 3、字数没到 30，都不达标。
    expect(isFastFillerSpan({ start_ms: 0, end_ms: 12_000 }, threeSentences)).toBe(false);
    // 加一句凑够 4 句，达标。
    expect(isFastFillerSpan({ start_ms: 0, end_ms: 18_000 }, fourSentences)).toBe(true);
    // 块外的句子不算数：只圈第一段时只有 2 句 10 字。
    expect(isFastFillerSpan({ start_ms: 0, end_ms: 6_000 }, fourSentences)).toBe(false);
  });
});

describe("resolveMarkPlaybackRate on a big filler block", () => {
  const fastFiller = { start_ms: 0, end_ms: 30_000, kind: "filler" as const, label: "", fastFiller: true };

  it("plays the whole block at a fixed 3x, whatever the base rate is", () => {
    expect(resolveMarkPlaybackRate(fastFiller, { baseRate: 1, cps: 3.6 })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
    expect(resolveMarkPlaybackRate(fastFiller, { baseRate: 1.25, cps: 3.6 })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
    // 用户自己就开 2× 时，进无用块必须更快而不是倒挂变慢。
    expect(resolveMarkPlaybackRate(fastFiller, { baseRate: 2, cps: 3.6 })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
  });

  it("does not follow the speech rate inside the block", () => {
    // 讲得飞快的大块无用内容同样固定 3×，不因语速高就被压回 2×。
    expect(resolveMarkPlaybackRate(fastFiller, { baseRate: 1, cps: 5.5 })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
  });

  it("still honours an explicit cap when the playback kernel needs one", () => {
    expect(resolveMarkPlaybackRate(fastFiller, { baseRate: 1, cps: 3.6, fastMaxRate: 2 })).toBe(2);
  });

  it("leaves small filler blocks on the original speech-rate based path", () => {
    const smallFiller = { start_ms: 0, end_ms: 10_000, kind: "filler" as const, label: "" };
    expect(resolveMarkPlaybackRate(smallFiller, { baseRate: 1.25, cps: 3.6 })).toBe(1.7);
    expect(resolveMarkPlaybackRate(smallFiller, { baseRate: 2, cps: 3.6 })).toBe(2);
  });
});

describe("buildAttentionZones with a big filler block", () => {
  it("flags only the filler blocks that are big enough for the fixed 3x", () => {
    const segments = Array.from({ length: 24 }, (_, i) => {
      const start = i * 10_000;
      return seg(start, start + 9_400, "今天讲生年四化的四化");
    });
    // 0~30s：四句寒暄，超过 3 句。
    segments[0].text = "能听到吗？能看到我的画面吗？";
    segments[1].text = "先签到，帮我扣个1";
    segments[2].text = "稍等一下，马上开始";
    // 40~50s：一句话，四个字，不够大。
    segments[4].text = "等我一下";

    const zones = buildAttentionZones({
      rawMarks: [
        { start_ms: 0, end_ms: 30_000, kind: "filler", label: "" },
        { start_ms: 40_000, end_ms: 50_000, kind: "filler", label: "" },
      ],
      overviewKeyMarks: [],
      segments,
    });

    const fillers = zones.filter((z) => z.kind === "filler");
    const big = fillers.find((z) => z.start_ms <= 1_000);
    const small = fillers.find((z) => z.start_ms >= 39_000);
    expect(big).toBeDefined();
    expect(small).toBeDefined();

    expect(big?.fastFiller).toBe(true);
    expect(small?.fastFiller).toBe(false);

    expect(resolveMarkPlaybackRate(big!, { baseRate: 1, cps: big!.cps })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
    expect(resolveMarkPlaybackRate(small!, { baseRate: 1, cps: small!.cps })).toBeLessThan(
      FILLER_FAST_PLAYBACK_RATE,
    );
  });
});

/**
 * 直播课开场的真实形态：点名问候 → 等学员报人数 → 倒计时 → 设备检查 →
 * 随口应答（喉咙不舒服、等一下、好）→ 老师终于开口讲课。
 * 逐句判断只会认出其中两三句，整片看才认得出。
 */
function liveOpening(): TranscriptSegment[] {
  return [
    seg(0, 6_000, "哈喽 同学好"),
    seg(8_000, 11_000, "嗨沙漠绿洲你好"),
    seg(12_000, 14_000, "嗨罗拉占星你好"),
    seg(17_000, 19_000, "嗨星你好"),
    seg(20_000, 22_000, "我看一下现在"),
    seg(22_000, 23_000, "OK"),
    seg(23_000, 25_000, "大概线上50个人"),
    seg(25_000, 26_000, "目前有50个人"),
    seg(26_000, 28_000, "我们还有20秒"),
    seg(28_000, 29_000, "我们还有20秒"),
    seg(29_000, 32_000, "20秒之后我们就开始了"),
    seg(32_000, 33_000, "OK"),
    seg(34_000, 35_000, "嗨秋秋你好"),
    seg(35_000, 36_000, "嗨薛星你好"),
    seg(36_000, 38_000, "娜娜你好"),
    seg(39_000, 40_000, "嗨"),
    seg(44_000, 45_000, "呃"),
    seg(48_000, 50_000, "今天好像喉咙有点"),
    seg(50_000, 52_000, "希望等一下"),
    seg(54_000, 55_000, "好"),
    seg(55_000, 56_000, "那"),
    seg(56_000, 58_000, "我们就"),
    seg(58_000, 59_000, "开始吧"),
    seg(59_000, 61_000, "我们就直接先开始吧"),
    seg(61_000, 62_000, "好"),
    seg(62_000, 63_000, "呃"),
    seg(63_000, 64_000, "同学们好"),
    // 老师开口讲内容，候场到此为止。
    seg(64_000, 69_000, "我们今天开始介绍基础班的第四讲"),
    seg(70_000, 76_000, "今天基础班的第四讲就是要开始介绍星辰了"),
    seg(77_000, 84_000, "星辰就是命盘里的星曜，代表一个人的先天特质"),
    // 撑起整节课的长度（真实课是几十分钟到几小时）：开场窗口按总时长取 1/10。
    seg(2_400_000, 2_406_000, "接下来我们看第三个知识点"),
    seg(3_000_000, 3_006_000, "这个部分很重要，一定要记住"),
    seg(3_600_000, 3_606_000, "大家把这一页的笔记先记一下"),
  ];
}

describe("detectOpeningWaitSpan", () => {
  it("takes the whole pre-class block as one useless span", () => {
    const span = detectOpeningWaitSpan(liveOpening(), 180_000);
    expect(span).not.toBeNull();
    expect(span?.start_ms).toBe(0);
    // 一直到老师开口讲内容才停——中间那些「喉咙有点」「等一下」也算候场。
    expect(span?.end_ms).toBe(64_000);
  });

  it("does not start a wait span on a casual reply alone", () => {
    // 一上来就是「好」「对不对」——正式讲解里的应答，不能整段判成废话。
    const segs = [
      seg(0, 3_000, "好"),
      seg(4_000, 9_000, "对不对"),
      seg(10_000, 20_000, "我们来看这个概念"),
    ];
    expect(detectOpeningWaitSpan(segs, 180_000)).toBeNull();
  });

  it("stops at the first real teaching lead-in", () => {
    const segs = [
      seg(0, 5_000, "哈喽 同学好"),
      seg(6_000, 12_000, "今天要讲的是生年四化的四化宫"),
      seg(13_000, 20_000, "第一个我们先看四化的定义"),
    ];
    const span = detectOpeningWaitSpan(segs, 180_000);
    expect(span?.end_ms).toBe(5_000);
  });
});

describe("splitMarkByWaitSpan", () => {
  const span = { start_ms: 0, end_ms: 64_000 };

  it("demotes a key mark that sits entirely inside the wait span", () => {
    const { keep, demote } = splitMarkByWaitSpan(
      { start_ms: 48_000, end_ms: 55_000, kind: "key", label: "紫微星系六星与十八星第二阶段入门" },
      span,
    );
    expect(keep).toBeNull();
    expect(demote).toMatchObject({ kind: "filler", start_ms: 48_000, end_ms: 55_000 });
  });

  it("keeps the part of a key mark that reaches beyond the wait span", () => {
    const { keep, demote } = splitMarkByWaitSpan(
      { start_ms: 48_000, end_ms: 80_000, kind: "key", label: "章节" },
      span,
    );
    expect(keep).toMatchObject({ kind: "key", start_ms: 64_000, end_ms: 80_000 });
    expect(demote).toMatchObject({ kind: "filler", start_ms: 48_000, end_ms: 64_000 });
  });

  it("leaves a key mark outside the wait span untouched", () => {
    const { keep, demote } = splitMarkByWaitSpan(
      { start_ms: 70_000, end_ms: 80_000, kind: "key", label: "重点" },
      span,
    );
    expect(keep).toMatchObject({ kind: "key", start_ms: 70_000, end_ms: 80_000 });
    expect(demote).toBeNull();
  });
});

describe("resolvePlaybackMarks on a live opening", () => {
  it("merges the scattered chit-chat into one filler block and demotes a key inside it", () => {
    const explicit = [
      { id: 1, start_ms: 0, end_ms: 14_000, kind: "filler" as const, label: "开场寒暄" },
      { id: 2, start_ms: 23_000, end_ms: 32_000, kind: "filler" as const, label: "" },
      {
        id: 3,
        start_ms: 48_000,
        end_ms: 55_000,
        kind: "key" as const,
        label: "紫微星系六星与十八星第二阶段入门",
      },
    ];
    const marks = resolvePlaybackMarks(explicit, liveOpening());

    const fillers = marks.filter((m) => m.kind === "filler");
    expect(fillers).toHaveLength(1);
    expect(fillers[0].start_ms).toBe(0);
    expect(fillers[0].end_ms).toBe(64_000);

    // 落在候场段里的「重点」被降级，不会再被当成重点段慢放。
    expect(marks.some((m) => m.kind === "key" && m.start_ms === 48_000)).toBe(false);
  });

  it("leaves a real lesson alone even when it is full of short replies", () => {
    const segs = [
      seg(0, 5_000, "好，我们来看这个概念"),
      seg(6_000, 11_000, "对不对"),
      seg(12_000, 18_000, "生年四化的四化宫是命盘里最核心的部分"),
      seg(19_000, 24_000, "嗯，这个一定要记住"),
      seg(25_000, 31_000, "第一宫到第四宫分别代表四种不同的能量"),
      seg(32_000, 38_000, "所以推演的时候要先定宫位再看四化"),
      seg(39_000, 45_000, "好，那我们继续往下看第二个宫位"),
      seg(46_000, 52_000, "这个宫位是财帛宫，主的是收入与资源"),
    ];
    const marks = resolvePlaybackMarks([], segs);
    expect(marks.filter((m) => m.kind === "filler")).toHaveLength(0);
  });
});

describe("marks judged by the model (source = llm)", () => {
  // 30 句、每句 10 秒，全是正常讲解，规则判不出任何东西。
  const lesson = () =>
    Array.from({ length: 30 }, (_, i) => seg(i * 10_000, i * 10_000 + 9_500, "这一段在讲正常的课程内容"));
  const llmKey = (start_ms: number, end_ms: number, label: string) => ({
    start_ms,
    end_ms,
    kind: "key" as const,
    label,
    source: "llm" as const,
    reason: "首次给出定义",
  });

  it("keeps every model key as is instead of thinning them like pins", () => {
    const segments = lesson();
    // 三个重点彼此不到 60 秒——规则推出的「图钉」会被抽稀，大模型判的完整段不会。
    const explicit = [llmKey(20_000, 50_000, "定义"), llmKey(60_000, 80_000, "推导"), llmKey(90_000, 110_000, "例题")];
    const marks = resolvePlaybackMarks(explicit, segments);
    expect(marks.filter((m) => m.kind === "key").map((m) => m.label)).toEqual(["定义", "推导", "例题"]);
    expect(marks.find((m) => m.label === "定义")?.reason).toBe("首次给出定义");
  });

  it("uses model key spans directly as key zones instead of expanding pins to 45-75s", () => {
    const segments = lesson();
    const raw = resolvePlaybackMarks([llmKey(100_000, 130_000, "定义")], segments);
    const keys = deriveAttentionKeyMarks({ summary: "- [00:10] 别的要点", segments, fallbackMarks: raw });
    expect(keys.map((k) => k.label)).toEqual(["定义"]);
    const zones = buildAttentionZones({ rawMarks: raw, overviewKeyMarks: keys, segments });
    const key = zones.find((z) => z.kind === "key");
    expect(key).toBeDefined();
    // 吸附到句间空隙后仍是 100s~130s 附近，不会被扩成 45s 以上的窗。
    expect(Math.abs((key?.start_ms ?? 0) - 100_000)).toBeLessThanOrEqual(500);
    expect(Math.abs((key?.end_ms ?? 0) - 130_000)).toBeLessThanOrEqual(600);
  });

  it("falls back to summary/chapter keys when nothing came from the model", () => {
    const segments = lesson();
    const keys = deriveAttentionKeyMarks({
      chapters: [{ start_ms: 100_000, end_ms: 200_000, title: "第二章" }],
      segments,
      fallbackMarks: [],
    });
    expect(keys.every((k) => k.source !== "llm")).toBe(true);
  });
});
