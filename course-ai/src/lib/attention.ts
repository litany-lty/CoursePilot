/**
 * 注意力节省：在「重点 / 常规 / 可略」分区（见 `playbackMarks.ts`）之上，
 * 加一层用户能看见、能掌控的东西——模式开关、手动纠正、省下多少时间。
 *
 * 这里全是纯函数，播放器、进度条和控制栏共用，保证「预计省多少」和实际播放用的是同一套倍速。
 */
import type { TranscriptSegment } from "@/lib/types";
import {
  FILLER_FAST_PLAYBACK_RATE,
  FILLER_MAX_PLAYBACK_RATE,
  markAt,
  measureMarkSpeechCps,
  resolveMarkPlaybackRate,
  type AttentionZone,
} from "@/lib/playbackMarks";

/**
 * - `off`：不按重点/可略变速变音量，原样播放（分区仍在进度条上画出来，方便自己拖）；
 * - `standard`：重点放慢、常规微快、可略快放（原有行为）；
 * - `aggressive`：在标准之上，可略段直接跳过。
 */
export type AttentionMode = "off" | "standard" | "aggressive";
export const ATTENTION_MODES: readonly AttentionMode[] = ["off", "standard", "aggressive"];

/** 用户手动纠正：`key` 这段认真听，`normal` 按原速听（不算重点也不略），`filler` 这段可以略。 */
export type AttentionOverrideKind = "key" | "normal" | "filler";
export const ATTENTION_OVERRIDE_KINDS: readonly AttentionOverrideKind[] = ["key", "normal", "filler"];

export type AttentionOverride = {
  id?: number;
  video_id?: string;
  start_ms: number;
  end_ms: number;
  kind: AttentionOverrideKind;
};

/** macOS WKWebView 超过 2× 只渲染关键帧，普通内容的倍速以此封顶（可略段例外，本来就不用看清）。 */
export const APPLE_MAX_PLAYBACK_RATE = 2;

/** 手动标注把机器分区切开后，剩下不到这么长的边角就不要了，免得边缘一两秒来回变速。 */
const MIN_ZONE_SLICE_MS = 3_000;

/** 当前位置不在任何分区里时，「标为重点/可略」默认圈多长。 */
const DEFAULT_OVERRIDE_WINDOW_MS = 20_000;

type SegmentLike = Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">;
type Span = { start_ms: number; end_ms: number };

function cutSpans(spans: Array<[number, number]>, cut: Span): Array<[number, number]> {
  const next: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    if (cut.end_ms <= s || cut.start_ms >= e) {
      next.push([s, e]);
      continue;
    }
    if (cut.start_ms > s) next.push([s, cut.start_ms]);
    if (cut.end_ms < e) next.push([cut.end_ms, e]);
  }
  return next;
}

/**
 * 把一条新的手动标注并进列表：和它重叠的旧标注一律删掉（新的说了算），结果按时间排好。
 * 后端 `cmd_set_attention_override` 用同样的规则，前端据此做乐观更新。
 * `kind` 为 null 表示「恢复自动」：只删重叠的旧标注，不加新的。
 */
export function upsertAttentionOverride(
  list: readonly AttentionOverride[],
  next: Span & { kind: AttentionOverrideKind | null },
): AttentionOverride[] {
  const kept = list.filter((o) => o.end_ms <= next.start_ms || o.start_ms >= next.end_ms);
  if (next.kind && next.end_ms > next.start_ms) {
    kept.push({ start_ms: next.start_ms, end_ms: next.end_ms, kind: next.kind });
  }
  return kept.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

/** 防御性整理：丢掉空区间和不认识的类型，彼此重叠时后来的（列表靠后的）说了算。 */
function normalizeOverrides(overrides: readonly AttentionOverride[]): AttentionOverride[] {
  let out: AttentionOverride[] = [];
  for (const o of overrides) {
    if (!(o.end_ms > o.start_ms) || !ATTENTION_OVERRIDE_KINDS.includes(o.kind)) continue;
    out = out.filter((p) => p.end_ms <= o.start_ms || p.start_ms >= o.end_ms);
    out.push(o);
  }
  return out.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

/**
 * 把用户的手动标注叠到机器分区上：标注覆盖到的地方，机器的判断让位。
 * - `key` / `filler`：在该区间生成一个用户分区（`userSet: true`），可略按整块快略处理；
 * - `normal`：只把机器分区挖掉，这段按用户自己的倍速原样播放。
 * 结果按时间排序且互不重叠，可以直接交给 `markAt` 二分查找。
 */
export function applyAttentionOverrides(
  zones: readonly AttentionZone[],
  overrides: readonly AttentionOverride[],
  segments: readonly SegmentLike[] = [],
): AttentionZone[] {
  const clean = normalizeOverrides(overrides);
  if (clean.length === 0) return [...zones];
  const segs = segments as SegmentLike[];
  const out: AttentionZone[] = [];
  for (const zone of zones) {
    let slices: Array<[number, number]> = [[zone.start_ms, zone.end_ms]];
    for (const o of clean) slices = cutSpans(slices, o);
    for (const [s, e] of slices) {
      if (s === zone.start_ms && e === zone.end_ms) {
        out.push(zone);
      } else if (e - s >= MIN_ZONE_SLICE_MS) {
        out.push({ ...zone, start_ms: s, end_ms: e, cps: measureMarkSpeechCps({ start_ms: s, end_ms: e }, segs) });
      }
    }
  }
  for (const o of clean) {
    if (o.kind === "normal") continue;
    out.push({
      ...(o.id != null ? { id: o.id } : {}),
      start_ms: o.start_ms,
      end_ms: o.end_ms,
      kind: o.kind,
      label: "",
      cps: measureMarkSpeechCps(o, segs),
      userSet: true,
      ...(o.kind === "filler" ? { fastFiller: true } : {}),
    });
  }
  return out.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
}

/** 某个分区在当前模式下实际放多快。关掉注意力模式或不在分区里时，就是用户自己选的倍速。 */
export function attentionZoneRate(
  zone: AttentionZone | null,
  options: { baseRate: number; mode: AttentionMode; appleEngine?: boolean; cps?: number },
): number {
  const { baseRate, mode, appleEngine = false, cps } = options;
  if (!zone || mode === "off") return baseRate;
  return resolveMarkPlaybackRate(zone, {
    baseRate,
    cps,
    maxRate: appleEngine ? APPLE_MAX_PLAYBACK_RATE : FILLER_MAX_PLAYBACK_RATE,
    // 大块可略内容整块固定 3×：用户要的是「这段别浪费我时间」，故意不跟普通倍速共用 2× 上限。
    fastMaxRate: FILLER_FAST_PLAYBACK_RATE,
  });
}

/** 这个分区在当前模式下是不是直接跳过（激进模式下的可略段）。 */
export function shouldAutoSkip(zone: AttentionZone | null, mode: AttentionMode): boolean {
  return mode === "aggressive" && zone?.kind === "filler";
}

export type AttentionEstimate = {
  /** 按用户自己选的倍速从头放到尾要多久。 */
  baseMs: number;
  /** 按注意力模式放要多久。 */
  attentionMs: number;
  /** 两者之差。重点放慢会吃掉一部分，所以可能比可略段总长小，极端情况甚至为负。 */
  savedMs: number;
};

/** 估算一节课在当前模式下能省多少时间。只算分区带来的差异，不含智能倍速和跳停顿。 */
export function estimateAttentionTime(
  zones: readonly AttentionZone[],
  options: { baseRate: number; mode: AttentionMode; durationMs: number; appleEngine?: boolean },
): AttentionEstimate {
  const { baseRate, mode, durationMs, appleEngine } = options;
  const safeRate = baseRate > 0 ? baseRate : 1;
  const baseMs = Math.max(0, durationMs) / safeRate;
  if (mode === "off" || durationMs <= 0) return { baseMs, attentionMs: baseMs, savedMs: 0 };
  let delta = 0;
  for (const zone of zones) {
    const s = Math.min(durationMs, Math.max(0, zone.start_ms));
    const e = Math.min(durationMs, Math.max(0, zone.end_ms));
    const dur = e - s;
    if (dur <= 0) continue;
    const plain = dur / safeRate;
    const actual = shouldAutoSkip(zone, mode)
      ? 0
      : dur / attentionZoneRate(zone, { baseRate: safeRate, mode, appleEngine });
    delta += plain - actual;
  }
  return { baseMs, attentionMs: Math.max(0, baseMs - delta), savedMs: delta };
}

export type AttentionSummary = {
  keyCount: number;
  keyMs: number;
  fillerCount: number;
  fillerMs: number;
  userCount: number;
};

/** 一节课的分区概况：几段重点、可略多长，以及用户手动改过几处。 */
export function summarizeAttentionZones(zones: readonly AttentionZone[]): AttentionSummary {
  const summary: AttentionSummary = { keyCount: 0, keyMs: 0, fillerCount: 0, fillerMs: 0, userCount: 0 };
  for (const zone of zones) {
    const dur = Math.max(0, zone.end_ms - zone.start_ms);
    if (zone.kind === "key") {
      summary.keyCount += 1;
      summary.keyMs += dur;
    } else if (zone.kind === "filler") {
      summary.fillerCount += 1;
      summary.fillerMs += dur;
    }
    if (zone.userSet) summary.userCount += 1;
  }
  return summary;
}

/**
 * 「标为重点 / 标为可略」作用在哪一段：当前位置落在某个分区里就用整个分区；
 * 否则从当前这句往后圈大约 20 秒（按句子边界收尾）。没有文稿也没有分区时返回 null。
 */
export function overrideRangeAt(
  zones: readonly AttentionZone[],
  segments: readonly SegmentLike[],
  positionMs: number,
): Span | null {
  const zone = markAt(zones, positionMs);
  if (zone) return { start_ms: zone.start_ms, end_ms: zone.end_ms };
  const index = segments.findIndex((s) => s.end_ms > positionMs);
  if (index < 0) return null;
  const startMs = Math.min(segments[index].start_ms, positionMs);
  let endMs = segments[index].end_ms;
  for (let i = index + 1; i < segments.length && endMs - startMs < DEFAULT_OVERRIDE_WINDOW_MS; i += 1) {
    endMs = segments[i].end_ms;
  }
  return endMs > startMs ? { start_ms: startMs, end_ms: endMs } : null;
}

/** 「1 小时 5 分」「12 分」「40 秒」这类粗粒度时长，用在省时提示里。 */
export function formatSavedDuration(ms: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return t("attention.durationSeconds", { count: totalSec });
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return t("attention.durationMinutes", { count: totalMin });
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  return minutes > 0
    ? t("attention.durationHoursMinutes", { hours, minutes })
    : t("attention.durationHours", { count: hours });
}
