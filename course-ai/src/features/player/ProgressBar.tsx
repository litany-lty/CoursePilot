import { useMemo, useState } from "react";
import { queries } from "@/lib/queries";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import type { SkipRange } from "@/lib/silenceSkip";
import type { DanmakuEntry, PlaybackMark } from "@/lib/types";
import { markAt, type AttentionZone } from "@/lib/playbackMarks";
import { danmakuHeat, heatAreaPath, heatPeaks } from "@/lib/danmakuHeat";

const ARROW_SEEK_STEP_MS = 5_000;
const MIN_PAGE_SEEK_STEP_MS = 10_000;
const MAX_PAGE_SEEK_STEP_MS = 60_000;
const NO_DANMAKU: DanmakuEntry[] = [];
const NO_KEY_MARKS: PlaybackMark[] = [];
const NO_ZONES: AttentionZone[] = [];

/**
 * 播放进度条。桌面端从控制栏剥离、常驻视频底边：3px 细线，悬停加粗。
 * 在原生 range（键盘/读屏/拖动免费）之上叠加章节刻度：每个章节 start_ms 一条竖线，
 * 悬停显示章节名；跳停顿段灰显（这部分播放时会直接跃过）。
 * 传入弹幕时在轨道上方画弹幕热度曲线，高峰处打点、可点击跳转，悬停显示该处弹幕数。
 */
export function ProgressBar({
  videoId,
  skipRanges,
  danmaku = NO_DANMAKU,
  keyMarks = NO_KEY_MARKS,
  zones = NO_ZONES,
  attentionOff = false,
  onSeek,
}: {
  videoId: string;
  skipRanges: SkipRange[];
  /** 弹幕开着时传入；不足以成曲线（太少）时不画。 */
  danmaku?: DanmakuEntry[];
  /** 重点句标记（赭石琥珀色圆点），悬停显示重点摘要。 */
  keyMarks?: PlaybackMark[];
  /**
   * 注意力地图：重点（琥珀）、可略（灰）分区画在轨道下方一条细带上，
   * 一眼看出哪里该认真听、哪里可以略。常规巡航段不画。
   */
  zones?: AttentionZone[];
  /** 注意力模式关着：地图照画但更淡，提示「这些段现在不会变速」。 */
  attentionOff?: boolean;
  onSeek: (ms: number) => void;
}) {
  const { t } = useTranslation();
  // 只让进度条订阅进度（每秒约 4 次重渲染），不波及整个播放器。
  const currentMs = usePlayer((s) => s.currentMs);
  const durationMs = usePlayer((s) => s.durationMs);
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  // 章节刻度数据与章节面板共用同一查询键，缓存命中即零成本。
  const { data: chapters = [] } = useQuery(queries.chapters(videoId));
  const safeDuration = Math.max(0, durationMs);
  const safeCurrentMs = Math.min(safeDuration, Math.max(0, currentMs));
  const progressPercent =
    safeDuration > 0 ? (safeCurrentMs / safeDuration) * 100 : 0;
  const pct = (ms: number) =>
    safeDuration > 0 ? Math.min(100, Math.max(0, (ms / safeDuration) * 100)) : 0;
  const heat = useMemo(() => danmakuHeat(danmaku, safeDuration), [danmaku, safeDuration]);
  const heatPath = useMemo(() => (heat ? heatAreaPath(heat.levels) : ""), [heat]);
  const peaks = useMemo(() => (heat ? heatPeaks(heat) : []), [heat]);

  const hoverMs =
    hoverPct != null && safeDuration > 0 ? (hoverPct / 100) * safeDuration : null;
  const hoverChapter =
    hoverMs != null && chapters.length > 0
      ? (chapters.find((c) => c.start_ms <= hoverMs && hoverMs < c.end_ms) ??
        (hoverMs >= (chapters[chapters.length - 1]?.start_ms ?? 0)
          ? chapters[chapters.length - 1]
          : null))
      : null;
  const hoverKeyMark = useMemo(() => {
    if (hoverPct == null || hoverMs == null || keyMarks.length === 0) return null;
    const direct = keyMarks.find((m) => m.start_ms <= hoverMs && hoverMs <= m.end_ms);
    if (direct) return direct;
    let closest: PlaybackMark | null = null;
    let closestDist = 1.25;
    for (const m of keyMarks) {
      const dist = Math.abs(pct(m.start_ms) - hoverPct);
      if (dist <= closestDist) {
        closestDist = dist;
        closest = m;
      }
    }
    return closest;
  }, [hoverMs, hoverPct, keyMarks, safeDuration]);
  const mapZones = useMemo(
    () => zones.filter((z) => z.kind === "key" || z.kind === "filler"),
    [zones],
  );
  const hoverZone = hoverMs != null && mapZones.length > 0 ? markAt(mapZones, hoverMs) : null;
  const hoverDanmakuCount =
    heat && hoverMs != null
      ? heat.counts[Math.min(heat.counts.length - 1, Math.floor(hoverMs / heat.binMs))]
      : 0;

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    setHoverPct(
      Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100)),
    );
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const pageStepMs = Math.min(
      safeDuration,
      Math.max(
        MIN_PAGE_SEEK_STEP_MS,
        Math.min(MAX_PAGE_SEEK_STEP_MS, safeDuration * 0.1),
      ),
    );
    let nextMs: number;

    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        nextMs = safeCurrentMs - ARROW_SEEK_STEP_MS;
        break;
      case "ArrowRight":
      case "ArrowUp":
        nextMs = safeCurrentMs + ARROW_SEEK_STEP_MS;
        break;
      case "PageDown":
        nextMs = safeCurrentMs - pageStepMs;
        break;
      case "PageUp":
        nextMs = safeCurrentMs + pageStepMs;
        break;
      case "Home":
        nextMs = 0;
        break;
      case "End":
        nextMs = safeDuration;
        break;
      default:
        return;
    }

    event.preventDefault();
    onSeek(Math.min(safeDuration, Math.max(0, Math.round(nextMs))));
  }

  return (
    <div className="ca-progress-shell flex items-center">
      <div
        className="group/progress relative h-6 flex-1 cursor-pointer"
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverPct(null)}
      >
        {/* 原生 range：透明盖住整条命中区，键盘/读屏/拖动全交给它。 */}
        <input
          aria-label={t("videoPlayer.progress")}
          type="range"
          min={0}
          max={safeDuration}
          step={1}
          value={safeCurrentMs}
          aria-valuetext={`${formatMs(safeCurrentMs)} / ${formatMs(safeDuration)}`}
          onChange={(event) => onSeek(Number(event.target.value))}
          onKeyDown={handleKeyDown}
          className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
        {/* 弹幕热度：轨道上方一条面积曲线，平时淡、悬停清晰。 */}
        {heat && (
          <svg
            data-testid="danmaku-heat"
            aria-hidden="true"
            viewBox="0 0 1000 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-x-0 bottom-[calc(50%+3px)] h-3 w-full text-[var(--video-accent)] opacity-50 transition-opacity duration-150 group-hover/progress:opacity-80"
          >
            <path d={heatPath} fill="currentColor" />
          </svg>
        )}
        {/* 视觉轨：3px 细线，悬停加粗成 5px。 */}
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-[var(--surface-card-hover)] transition-[height] duration-150 group-hover/progress:h-[5px]">
          <div
            className="ca-fill-video-grad h-full rounded-full"
            style={{ width: `${progressPercent}%` }}
          />
          {/* 跳停顿段灰显：这部分播放时会直接跃过。 */}
          {skipRanges.map((range, index) => (
            <div
              key={`skip-${index}`}
              className="absolute top-0 h-full rounded-sm bg-[var(--text-faint)]"
              style={{
                left: `${pct(range.start_ms)}%`,
                width: `${Math.max(0.5, pct(range.end_ms) - pct(range.start_ms))}%`,
              }}
            />
          ))}
          {/* 章节刻度：竖线，悬停可读章节名。 */}
          {chapters.map((chapter) => (
            <div
              key={chapter.id}
              className="absolute top-[-2px] h-[calc(100%+4px)] w-px bg-[var(--border-strong)]"
              style={{ left: `${pct(chapter.start_ms)}%` }}
            />
          ))}
          {/* v2 §5.4：重点句标记（赭石琥珀色圆点），悬停显示重点摘要。 */}
          {keyMarks.map((mark) => (
            <div
              key={`key-${mark.segment_idx}-${mark.start_ms}`}
              data-testid="key-mark-dot"
              className="absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--highlight-key-marker)] ring-1 ring-black/35"
              style={{ left: `${pct(mark.start_ms)}%` }}
            />
          ))}
        </div>
        {/* 注意力地图：轨道下方 2px 细带。重点琥珀色、可略灰色，用户手动标的更亮一点。 */}
        {mapZones.length > 0 && (
          <div
            data-testid="attention-map"
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-0 top-[calc(50%+4px)] h-[2px] transition-opacity duration-150 group-hover/progress:top-[calc(50%+5px)] ${
              attentionOff ? "opacity-35" : "opacity-90"
            }`}
          >
            {mapZones.map((zone) => (
              <div
                key={`zone-${zone.kind}-${zone.start_ms}-${zone.end_ms}`}
                data-testid={`attention-zone-${zone.kind}`}
                className={`absolute top-0 h-full rounded-full ${
                  zone.kind === "key"
                    ? "bg-[var(--highlight-key-marker)]"
                    : zone.userSet
                      ? "bg-white/55"
                      : "bg-white/28"
                } ${zone.userSet ? "ring-1 ring-white/60" : ""}`}
                style={{
                  left: `${pct(zone.start_ms)}%`,
                  width: `${Math.max(0.3, pct(zone.end_ms) - pct(zone.start_ms))}%`,
                }}
              />
            ))}
          </div>
        )}
        {/* 播放头圆点：平时隐去保持极简，悬停或键盘聚焦时浮现，贴合 Apple QuickTime / TV+ 触感。 */}
        <div
          aria-hidden="true"
          className="ca-progress-thumb pointer-events-none absolute top-1/2 z-[2] h-3 w-3 -translate-x-1/2 -translate-y-1/2 scale-75 rounded-full bg-white opacity-0 shadow-[0_1px_4px_rgb(0_0_0/0.45)] ring-2 ring-[var(--video-accent)]/60 transition-[opacity,transform] duration-150 group-hover/progress:scale-100 group-hover/progress:opacity-100 peer-focus-visible:scale-100 peer-focus-visible:opacity-100"
          style={{ left: `${progressPercent}%` }}
        />
        {/* 弹幕高峰：曲线顶上的小圆点，点击直接跳过去。 */}
        {peaks.map((peak) => (
          <button
            key={`peak-${peak.ms}`}
            type="button"
            aria-label={t("videoPlayer.danmakuPeak", { time: formatMs(peak.ms) })}
            title={`${formatMs(peak.ms)} · ${t("videoPlayer.danmakuCount", { count: peak.count })}`}
            onClick={() => onSeek(peak.ms)}
            className="absolute z-[1] h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--video-accent)] ring-2 ring-[var(--surface-panel)]"
            // 曲线占轨道上方 12px（顶边在命中区 -3px 处），圆点落在该处曲线高度上。
            style={{ left: `${pct(peak.ms)}%`, top: `${-3 + (1 - peak.level) * 12}px` }}
          />
        ))}
        {/* 悬停提示：指针处时间点、章节名与弹幕数，锚在指针 x 处，边缘夹回可见范围。 */}
        {hoverPct != null && hoverMs != null && (
          <div
            className="pointer-events-none absolute -top-8 z-10 max-w-[65%] -translate-x-1/2 truncate rounded-full bg-[var(--surface-panel)] px-2.5 py-0.5 font-mono ca-t-2xs text-[var(--text-strong)] tabular-nums shadow-[var(--shadow-pop)] ring-1 ring-[var(--border-subtle)] backdrop-blur-md"
            style={{ left: `${Math.min(88, Math.max(12, hoverPct))}%` }}
          >
            <span>{formatMs(hoverMs)}</span>
            {hoverChapter && hoverChapter.title !== hoverKeyMark?.label && (
              <span className="font-sans"> · {hoverChapter.title}</span>
            )}
            {hoverKeyMark && (
              <span className="font-sans text-[var(--highlight-key-text)]">
                {" · ★ "}
                {hoverKeyMark.label || t("transcript.keyTag")}
              </span>
            )}
            {!hoverKeyMark && hoverZone?.kind === "key" && (
              <span className="font-sans text-[var(--highlight-key-text)]">
                {" · ★ "}
                {hoverZone.label || t("transcript.keyTag")}
                {hoverZone.userSet ? t("attention.userSetSuffix") : ""}
              </span>
            )}
            {hoverZone?.kind === "filler" && (
              <span className="font-sans text-[var(--text-muted)]">
                {" · "}
                {t("transcript.fillerTag")}
                {hoverZone.userSet ? t("attention.userSetSuffix") : ""}
              </span>
            )}
            {hoverZone?.reason && (
              <span className="font-sans text-[var(--text-muted)]">{` · ${hoverZone.reason}`}</span>
            )}
            {hoverDanmakuCount > 0 && (
              <span className="font-sans">
                {" · "}
                {t("videoPlayer.danmakuCount", { count: hoverDanmakuCount })}
              </span>
            )}
          </div>
        )}
        {/* 焦点环：input 透明看不见，键盘聚焦时给整条命中区一个可见轮廓。 */}
        <div className="pointer-events-none absolute inset-0 rounded-full opacity-0 ring-2 ring-[var(--video-accent)] transition-opacity peer-focus-visible:opacity-100" />
      </div>
    </div>
  );
}
