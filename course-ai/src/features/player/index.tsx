import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AudioLines } from "lucide-react";
import { cropStyle } from "@/lib/blackBars";
import { useSilenceSkip } from "@/lib/useSilenceSkip";
import { useSmartRate } from "@/lib/useSmartRate";
import {
  buildAttentionZones,
  DEFAULT_SPEECH_CPS,
  deriveAttentionKeyMarks,
  effectiveVolumeAt,
  markAt,
  measureMarkSpeechCps,
  nextMarkBoundaryMs,
  resolvePlaybackMarks,
  smoothPlaybackRateStep,
  smoothVolumeStep,
  type AttentionZone,
  type PlaybackMark,
} from "@/lib/playbackMarks";
import {
  applyAttentionOverrides,
  attentionZoneRate,
  estimateAttentionTime,
  formatSavedDuration,
  overrideRangeAt,
  shouldAutoSkip,
  summarizeAttentionZones,
  upsertAttentionOverride,
  type AttentionOverride,
  type AttentionOverrideKind,
} from "@/lib/attention";
import { ipc } from "@/lib/ipc";
import { useAttentionPrefs } from "@/stores/attentionPrefs";
import { useVideoCrop } from "./useVideoCrop";
import type { AttentionControl } from "./AttentionMenu";
import { posKey, durKey, syncPlaybackProgress } from "@/lib/playback";
import { isIOS } from "@/lib/platform";
import { findActiveSegmentIndex, resolveActiveCaptionText } from "@/lib/transcript";
import type { DanmakuEntry, TranscriptSegment } from "@/lib/types";
import { useWatchLogger } from "@/lib/useWatchLogger";
import { usePlayer } from "@/stores/player";
import { actionForKey, normalizeKey, useShortcuts } from "@/stores/shortcuts";
import { CaptionOverlay } from "./CaptionOverlay";
import { Controls } from "./Controls";
import { DanmakuOverlay } from "./DanmakuOverlay";
import { useCaptionPrefs } from "@/stores/captionPrefs";
import { Button } from "@/ui/button";
import { ProgressBar } from "./ProgressBar";

// 距片尾 15s 内不再续播（视为看完），从头开始。
const RESUME_TAIL_GUARD = 15;
const TAP_DELAY_MS = 240;
const LONG_PRESS_MS = 360;
const TAP_MOVE_TOLERANCE_PX = 12;
const AXIS_LOCK_PX = 16;
const SCRUB_MS_PER_PIXEL = 100;
const BRIGHTNESS_STEP = 0.0025;
const VOLUME_STEP = 0.0025;
const APPLE_MAX_PLAYBACK_RATE = 2;
const PLAYBACK_RATE_KEY = "quick-learning-playback-rate";
const DANMAKU_ENABLED_KEY = "quick-learning-danmaku-enabled";
const SUPPORTED_PLAYBACK_RATES = new Set([0.5, 0.75, 1, 1.25, 1.5, 2]);
const EMPTY_TRANSCRIPT_SEGMENTS: TranscriptSegment[] = [];
const EMPTY_PLAYBACK_MARKS: PlaybackMark[] = [];
const EMPTY_ATTENTION_OVERRIDES: AttentionOverride[] = [];
/** 跳过 / 手动标注后的提示条停留多久。 */
const ATTENTION_NOTICE_MS = 4_500;

/** 分区的身份：同一段在重算后对象会换，但起止和类型不变。 */
function zoneKey(zone: Pick<AttentionZone, "start_ms" | "end_ms" | "kind">): string {
  return `${zone.kind}:${zone.start_ms}-${zone.end_ms}`;
}

type AttentionNotice = { text: string; undo?: () => void; nonce: number };
const EMPTY_DANMAKU: DanmakuEntry[] = [];

function loadPlaybackRate() {
  try {
    const stored = Number(localStorage.getItem(PLAYBACK_RATE_KEY));
    return SUPPORTED_PLAYBACK_RATES.has(stored) ? stored : 1;
  } catch {
    return 1;
  }
}

function persistPlaybackRate(rate: number) {
  try {
    localStorage.setItem(PLAYBACK_RATE_KEY, String(rate));
  } catch {
    // 隐私模式无法持久化时，本次播放器会话内仍然生效。
  }
}

// 弹幕开关：全局偏好（跨视频记住），默认开。
function loadDanmakuEnabled() {
  try {
    return localStorage.getItem(DANMAKU_ENABLED_KEY) !== "0";
  } catch {
    return true;
  }
}

function persistDanmakuEnabled(enabled: boolean) {
  try {
    localStorage.setItem(DANMAKU_ENABLED_KEY, enabled ? "1" : "0");
  } catch {
    // 同上：持久化失败不挡本次会话。
  }
}

function usesApplePlaybackEngine() {
  if (isIOS()) return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent ?? "";
  return (
    /Macintosh|Mac OS X/i.test(ua) &&
    /AppleWebKit/i.test(ua) &&
    !/Chrome|Chromium|Edg|OPR/i.test(ua)
  );
}

/**
 * 始终开启「变速不变调」（preservesPitch / webkitPreservesPitch / mozPreservesPitch），
 * 确保在 0.9x 重点慢放及 1.8x~3.5x 无用段加速播放时保留原始人声基频，避免出现「小黄人」尖锐变调。
 */
function applyPreservesPitch(video: HTMLVideoElement, preserve: boolean) {
  video.preservesPitch = preserve;
  const legacyVideo = video as HTMLVideoElement & {
    webkitPreservesPitch?: boolean;
    mozPreservesPitch?: boolean;
  };
  if ("webkitPreservesPitch" in legacyVideo) {
    legacyVideo.webkitPreservesPitch = preserve;
  }
  if ("mozPreservesPitch" in legacyVideo) {
    legacyVideo.mozPreservesPitch = preserve;
  }
}

type GestureMode = "idle" | "brightness" | "volume" | "scrub";

type GestureState = {
  pointerId: number;
  startX: number;
  startY: number;
  startTime: number;
  startRate: number;
  startPreservesPitch: boolean;
  startVolume: number;
  startBrightness: number;
  mode: GestureMode;
  side: "left" | "right";
  tapTimer?: number;
  longPressTimer?: number;
  longPressActive: boolean;
  swiped: boolean;
};

export function VideoPlayer({
  src,
  videoId,
  immersive = false,
  onFullscreenChange,
  onNextEpisode,
  onOpenPractice,
}: {
  src: string;
  videoId: string;
  immersive?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  /** 片尾动作：只在用户点击时前进，默认不自动连播。 */
  onNextEpisode?: () => void;
  onOpenPractice?: () => void;
}) {
  const { t } = useTranslation();
  const regionRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLVideoElement>(null);
  const lastSavedRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  // 片尾动作卡：播放结束时常驻，直到用户选择重播/下一集/练习或关闭。
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    setEnded(false);
  }, [videoId]);
  // 纯音频源（播客、本地音频导入）：没有画面，舞台换成音频卡片而不是一整块空白。
  const [audioOnly, setAudioOnly] = useState(false);
  useEffect(() => setAudioOnly(false), [src]);
  // 把「播放中时长」记入学习事件日志（供仪表盘统计 / 间隔重复排期）。
  useWatchLogger(videoId, playing);
  // 离开/切换视频时把进度同步进库（暂停时也同步一次，见 onPause）。
  useEffect(() => {
    if (!videoId) return;
    return () => syncPlaybackProgress(videoId);
  }, [videoId]);
  const [rate, setRate] = useState(loadPlaybackRate);
  const silenceSkip = useSilenceSkip(videoId);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    onFullscreenChange?.(fullscreen);
  }, [fullscreen, onFullscreenChange]);
  useEffect(
    () => () => {
      onFullscreenChange?.(false);
    },
    [onFullscreenChange],
  );
  // 控制栏可见性：常态桌面稳定可见且暂停常显；全屏或沉浸式（手机）在播放中 3 秒无操作才收起（v3 D02 / §6.3）。
  const [controlsVisible, setControlsVisible] = useState(true);
  const [desktopControlsVisible, setDesktopControlsVisible] = useState(true);
  const hideControlsTimer = useRef<number | undefined>(undefined);
  const desktopHideTimer = useRef<number | undefined>(undefined);
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  // 去黑边：状态、后台探测、stageBox 几何全在 hook 里，播放器只管把结果套到 video 上。
  const {
    aspect,
    cropOn,
    cropInsets,
    cropNotice,
    effectiveCrop,
    stageBox,
    toggleCrop,
    markMetadata,
    markPlayable,
  } = useVideoCrop(videoId, regionRef);
  // 沉浸式单/双击判定：单击切控制栏、双击左右两侧 ±10s（中间播放/暂停）。
  const tapRef = useRef<{ t: number; timer?: number }>({ t: 0 });
  const gestureRef = useRef<GestureState | null>(null);
  const setCurrentMs = usePlayer((s) => s.setCurrentMs);
  const setDurationMs = usePlayer((s) => s.setDurationMs);
  const seekRequest = usePlayer((s) => s.seekRequest);
  // 不在这里订阅 currentMs（否则播放时整个播放器每秒重渲染 4 次）。
  // 进度由 Controls 自己订阅；字幕只在「跨段」时更新。
  const [caption, setCaption] = useState<string | undefined>(undefined);
  const [captionTranslation, setCaptionTranslation] = useState<string | undefined>(undefined);
  const [brightness, setBrightness] = useState(1);
  const [gestureHint, setGestureHint] = useState<{
    kind: "brightness" | "volume" | "scrub" | "rate" | "rewind";
    value: number;
  } | null>(null);
  const gestureHintTimerRef = useRef<number | undefined>(undefined);
  // 方向键长按快进/快退（B 站式）的进行中状态（见键盘快捷键 effect）。
  const keyScanRef = useRef<{
    action: "seekBack" | "seekForward";
    engaged: boolean;
    timer: number;
    interval?: number;
    prevRate?: number;
    prevPitch?: boolean;
  } | null>(null);

  const { data: queriedSegments } = useQuery(queries.transcripts(videoId));
  // 弹幕：B 站视频才有数据（其余源后端直接返回空）。库里没有时后端会先在线
  // 抓一次并缓存，首开可能慢几秒——抓到前开关不出现，不打扰本地视频。
  const { data: queriedDanmaku } = useQuery({
    queryKey: qk.danmaku(videoId),
    queryFn: () => ipc.danmaku.list(videoId),
    staleTime: Infinity,
  });
  const danmaku = queriedDanmaku ?? EMPTY_DANMAKU;
  // 字幕译文：本地库里读，翻过才有。原文模式下也读，用来决定要不要出「原文/双语/译文」切换。
  const captionMode = useCaptionPrefs((s) => s.mode);
  const translationLang = useCaptionPrefs((s) => s.lang);
  const cycleCaptionMode = useCaptionPrefs((s) => s.cycleMode);
  const { data: translations } = useQuery({
    queryKey: qk.translations(videoId, translationLang),
    queryFn: () => ipc.translation.list(videoId, translationLang),
  });
  const translationByIdx = useMemo(
    () => new Map((translations ?? []).map((row) => [row.segment_idx, row.text])),
    [translations],
  );
  const [danmakuOn, setDanmakuOn] = useState(loadDanmakuEnabled);
  // 查询 pending 时保持同一个空数组引用，避免智能倍率计划被当作“新文稿”反复重建。
  const segments = queriedSegments ?? EMPTY_TRANSCRIPT_SEGMENTS;
  const { data: playbackMarks } = useQuery({
    queryKey: qk.playbackMarks(videoId),
    queryFn: () => ipc.playbackMarks.list(videoId),
  });
  const { data: queriedSummary } = useQuery({
    queryKey: qk.artifact("summary", videoId),
    queryFn: () => ipc.ai?.getSummary?.(videoId) ?? Promise.resolve(null),
  });
  const { data: queriedChapters } = useQuery({
    queryKey: qk.artifact("chapters", videoId),
    queryFn: () => ipc.ai?.getChapters?.(videoId) ?? Promise.resolve([]),
  });
  // 字幕跳转用：始终持有按 start_ms 排好序的最新分句，供键盘处理器读取（避免闭包过期）。
  const sortedSegments = useMemo(
    () => [...segments].sort((a, b) => a.start_ms - b.start_ms),
    [segments],
  );
  const rawMarks = useMemo(
    () => resolvePlaybackMarks(playbackMarks ?? EMPTY_PLAYBACK_MARKS, sortedSegments),
    [playbackMarks, sortedSegments],
  );
  const [activeMark, setActiveMark] = useState<AttentionZone | null>(null);
  const appliedEffectiveVolumeRef = useRef<number | null>(null);
  const applePlaybackEngine = useMemo(usesApplePlaybackEngine, []);
  const smartRate = useSmartRate(segments, {
    resetKey: videoId,
    maxEffectiveRate: applePlaybackEngine ? APPLE_MAX_PLAYBACK_RATE : undefined,
  });
  const activeMarkCps = useMemo(
    () =>
      activeMark
        ? (activeMark.cps ?? measureMarkSpeechCps(activeMark, sortedSegments))
        : DEFAULT_SPEECH_CPS,
    [activeMark, sortedSegments],
  );
  const attentionMode = useAttentionPrefs((s) => s.mode);
  const attentionModeRef = useRef(attentionMode);
  attentionModeRef.current = attentionMode;
  // 关掉注意力模式时分区照样算（进度条要画、可以手动跳），只是不再拿它变速变音量。
  const modulatingMark = attentionMode === "off" ? null : activeMark;
  // 大块可略内容整块固定 3×（Apple 内核超 2× 会退化成关键帧播放，但这段本就没人要看清，
  // 快略掉才是目的）；其余按语速和用户倍速算，规则见 attentionZoneRate。
  const activeMarkRate = useMemo(
    () =>
      attentionZoneRate(modulatingMark, {
        baseRate: rate,
        mode: attentionMode,
        appleEngine: applePlaybackEngine,
        cps: activeMarkCps,
      }),
    [modulatingMark, rate, attentionMode, activeMarkCps, applePlaybackEngine],
  );
  const fillerPlaying = modulatingMark?.kind === "filler";
  const keyPlaying = modulatingMark?.kind === "key";
  const effectiveRate = modulatingMark
    ? activeMarkRate
    : applePlaybackEngine
      ? Math.min(APPLE_MAX_PLAYBACK_RATE, rate * smartRate.multiplier)
      : rate * smartRate.multiplier;
  const overviewKeyMarks = useMemo(
    () =>
      deriveAttentionKeyMarks({
        summary: queriedSummary,
        chapters: queriedChapters,
        segments: sortedSegments,
        fallbackMarks: rawMarks,
      }),
    [queriedSummary, queriedChapters, sortedSegments, rawMarks],
  );
  const machineZones = useMemo(
    () =>
      buildAttentionZones({
        rawMarks,
        overviewKeyMarks,
        segments: sortedSegments,
      }),
    [rawMarks, overviewKeyMarks, sortedSegments],
  );
  // 用户手动纠正（「标为重点 / 可略 / 原速」）叠在机器分区之上，重新标记也不会冲掉。
  const { data: attentionOverrides } = useQuery({
    queryKey: qk.attentionOverrides(videoId),
    queryFn: () =>
      ipc.playbackMarks.overrides?.(videoId) ?? Promise.resolve(EMPTY_ATTENTION_OVERRIDES),
  });
  const marks = useMemo(
    () =>
      applyAttentionOverrides(
        machineZones,
        attentionOverrides ?? EMPTY_ATTENTION_OVERRIDES,
        sortedSegments,
      ),
    [machineZones, attentionOverrides, sortedSegments],
  );
  const segmentsRef = useRef<typeof segments>([]);
  useEffect(() => {
    segmentsRef.current = sortedSegments;
  }, [sortedSegments]);

  const activeMarkRef = useRef<AttentionZone | null>(null);
  const lastExitedMarkRef = useRef<AttentionZone | null>(null);
  // 激进模式自动跳过可略段：用户自己拖进（或倒回）某段可略内容时，说明想听，这段就不再自动跳。
  const skipExemptRef = useRef<string | null>(null);
  // 刚自动跳过的那段：防止跳转落点因关键帧对齐又落回段内而反复跳。
  const lastAutoSkipRef = useRef<string | null>(null);
  const autoSkipRef = useRef<((zone: AttentionZone, fromMs: number) => void) | null>(null);
  const maxForwardMsRef = useRef<number>(0);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const marksRef = useRef(marks);
  volumeRef.current = volume;
  mutedRef.current = muted;
  marksRef.current = marks;

  const syncSmoothVolume = (ms: number, mark: AttentionZone | null, immediate = false) => {
    const video = ref.current;
    if (!video) return false;
    // 注意力模式关掉时不做任何音量包络，音量就是用户拉的那个值。
    const attentionOff = attentionModeRef.current === "off";
    const hasMarks = !attentionOff && marksRef.current.length > 0;
    const volumeMark = attentionOff ? null : mark;
    const effectiveMs = volumeMark ? Math.max(ms, volumeMark.start_ms) : ms;
    const targetVolume = effectiveVolumeAt(volumeRef.current, volumeMark, effectiveMs, hasMarks);
    const nextVolume =
      immediate || appliedEffectiveVolumeRef.current === null
        ? targetVolume
        : smoothVolumeStep(appliedEffectiveVolumeRef.current, targetVolume);
    if (
      appliedEffectiveVolumeRef.current === null ||
      Math.abs(video.volume - nextVolume) >= 1e-3
    ) {
      appliedEffectiveVolumeRef.current = nextVolume;
      video.volume = nextVolume;
    }
    const nextMuted = mutedRef.current || volumeRef.current === 0;
    if (video.muted !== nextMuted) {
      video.muted = nextMuted;
    }
    return Math.abs(nextVolume - targetVolume) >= 1e-3;
  };

  useEffect(() => {
    activeMarkRef.current = null;
    lastExitedMarkRef.current = null;
    maxForwardMsRef.current = 0;
  }, [videoId]);

  useEffect(() => {
    const resolveStableMark = (ms: number): AttentionZone | null => {
      const prevMax = maxForwardMsRef.current;
      const jumpedBack = prevMax - ms > 2500;
      if (jumpedBack) {
        activeMarkRef.current = null;
        lastExitedMarkRef.current = null;
        maxForwardMsRef.current = ms;
        // 倒回来重看，说明想听：落进去的那段可略内容不再自动跳，之后的照跳。
        lastAutoSkipRef.current = null;
        const landed = markAt(marks, ms);
        skipExemptRef.current = landed?.kind === "filler" ? zoneKey(landed) : null;
      } else if (ms > prevMax) {
        maxForwardMsRef.current = ms;
      }

      const candidate = markAt(marks, ms);
      const prevActive = activeMarkRef.current;
      const prevExited = lastExitedMarkRef.current;

      // 防止 AVPlayer 在退出标记切回常速瞬间因音画时钟重对齐（回跳 0.5~2s）再次落回刚播完的标记段导致循环重播两次。
      if (
        candidate &&
        prevExited &&
        candidate.start_ms === prevExited.start_ms &&
        candidate.end_ms === prevExited.end_ms &&
        ms >= prevExited.end_ms - 2500
      ) {
        return null;
      }

      // 防止刚进入标记段切倍速瞬间因时钟微幅回跳（<=2.5s）掉出标记段引发倍速来回震荡。
      if (
        !candidate &&
        prevActive &&
        ms < prevActive.start_ms &&
        prevActive.start_ms - ms <= 2500
      ) {
        return prevActive;
      }

      if (prevActive && (!candidate || candidate.start_ms !== prevActive.start_ms)) {
        if (ms >= prevActive.end_ms - 250) {
          lastExitedMarkRef.current = prevActive;
        }
      }
      activeMarkRef.current = candidate;
      return candidate;
    };

    const compute = (ms: number, immediateVolume = false) => {
      const next = resolveStableMark(ms);
      if (skipExemptRef.current && (!next || zoneKey(next) !== skipExemptRef.current)) {
        skipExemptRef.current = null;
      }
      const video = ref.current;
      if (
        next &&
        shouldAutoSkip(next, attentionModeRef.current) &&
        skipExemptRef.current !== zoneKey(next) &&
        lastAutoSkipRef.current !== zoneKey(next) &&
        video &&
        !video.paused &&
        !seekingResumeRef.current
      ) {
        lastAutoSkipRef.current = zoneKey(next);
        autoSkipRef.current?.(next, ms);
      }
      setActiveMark((prev) =>
        prev?.start_ms === next?.start_ms &&
        prev?.end_ms === next?.end_ms &&
        prev?.kind === next?.kind &&
        prev?.label === next?.label
          ? prev
          : next,
      );
      return syncSmoothVolume(ms, next, immediateVolume);
    };
    compute(usePlayer.getState().currentMs, true);
    const unsubscribe = usePlayer.subscribe((state, previousState) => {
      if (state.currentMs !== previousState.currentMs) {
        const jumped = Math.abs(state.currentMs - previousState.currentMs) > 600;
        compute(state.currentMs, jumped);
      }
    });
    if (!playing || marks.length === 0) {
      return unsubscribe;
    }
    let timerId: number | undefined;
    const scheduleNextTick = () => {
      const video = ref.current;
      let delayMs = 120;
      if (video && !video.paused && !video.seeking && !seekingResumeRef.current) {
        const rawMs = Math.floor(video.currentTime * 1000);
        if (Number.isFinite(rawMs) && rawMs > 0) {
          const prevMax = maxForwardMsRef.current;
          const ms = prevMax > rawMs && prevMax - rawMs <= 2500 ? prevMax : rawMs;
          const settling = compute(ms, false);
          if (!activeMarkRef.current && !settling) {
            const nextBoundary = nextMarkBoundaryMs(marks, ms);
            if (nextBoundary != null && nextBoundary > ms) {
              const rateFactor = Math.max(0.5, effectiveRateRef.current || 1);
              delayMs = Math.max(120, Math.min(1000, Math.floor((nextBoundary - ms) / rateFactor) - 60));
            } else {
              delayMs = 1000;
            }
          }
        }
      }
      timerId = window.setTimeout(scheduleNextTick, delayMs);
    };
    timerId = window.setTimeout(scheduleNextTick, 120);
    return () => {
      unsubscribe();
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [marks, playing]);

  // 跟随播放进度更新字幕：长文稿分段按说话时长自动切成单行短句，只在当前短句变化时 setState。
  useEffect(() => {
    const compute = (ms: number) => {
      const index = findActiveSegmentIndex(sortedSegments, ms);
      const seg = index >= 0 ? sortedSegments[index] : undefined;
      const text = seg ? resolveActiveCaptionText(seg, ms) : undefined;
      setCaption((prev) => (prev === text ? prev : text));
      const rawTranslated = seg ? translationByIdx.get(seg.segment_idx) : undefined;
      const translated =
        seg && rawTranslated
          ? resolveActiveCaptionText({ ...seg, text: rawTranslated }, ms, 28)
          : undefined;
      setCaptionTranslation((prev) => (prev === translated ? prev : translated));
    };
    compute(usePlayer.getState().currentMs);
    return usePlayer.subscribe((state, previousState) => {
      if (state.currentMs !== previousState.currentMs) compute(state.currentMs);
    });
  }, [sortedSegments, translationByIdx]);

  useLayoutEffect(() => {
    ref.current?.setAttribute("webkit-playsinline", "true");
  }, []);

  const seekingResumeRef = useRef(false);
  const savingsCursorRef = useRef<number | null>(null);
  const seekCleanupRef = useRef<(() => void) | null>(null);
  const effectiveRateRef = useRef(effectiveRate);
  useEffect(() => {
    effectiveRateRef.current = effectiveRate;
  }, [effectiveRate]);

  /** `internal`：播放器自己发起的跳转（自动跳过可略段），不当作用户「想听这段」。 */
  const performSeek = (targetMs: number, autoPlay = false, internal = false) => {
    const video = ref.current;
    if (!video) return;
    const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const targetSec = Math.min(durationSec, Math.max(0, targetMs / 1000));
    const clampedMs = Math.floor(targetSec * 1000);
    if (!internal) {
      // 用户自己拖进某段可略内容，就是想听：激进模式下这段不再自动跳。
      lastAutoSkipRef.current = null;
      const landed = markAt(marks, clampedMs);
      skipExemptRef.current = landed?.kind === "filler" ? zoneKey(landed) : null;
    }
    maxForwardMsRef.current = clampedMs;
    lastExitedMarkRef.current = null;
    activeMarkRef.current = markAt(marks, clampedMs);
    lastSavedRef.current = targetSec;
    setCurrentMs(clampedMs);

    if (seekCleanupRef.current) {
      seekCleanupRef.current();
      seekCleanupRef.current = null;
    }

    const shouldResume = autoPlay || !video.paused || seekingResumeRef.current;

    if (!applePlaybackEngine) {
      seekingResumeRef.current = false;
      video.currentTime = targetSec;
      if (autoPlay && video.paused) {
        void video.play()?.catch(() => {});
      }
      return;
    }

    // macOS WKWebView (AVPlayer) 面对长 GOP 课程视频（关键帧间隔可达 10~17s）跳转时，
    // 解码目标帧可能需要 300~800ms。这里先静默 pause，保持当前 playbackRate 与 preservesPitch 不变
    // （避免 seek 前后两次重建 AudioTimePitchAlgorithm 导致回退关键帧重播 1~2 秒），
    // 待 seeked 真正完成（或非 seeking 状态）后再恢复 play。
    if (shouldResume) {
      seekingResumeRef.current = true;
      if (!video.paused) {
        video.pause();
      }
    }

    let finished = false;
    const finishSeek = () => {
      if (finished) return;
      finished = true;
      video.removeEventListener("seeked", finishSeek);
      window.clearTimeout(quickTimer);
      window.clearTimeout(hardTimer);
      seekCleanupRef.current = null;
      maxForwardMsRef.current = Math.max(
        clampedMs,
        Math.floor((Number.isFinite(video.currentTime) ? video.currentTime : targetSec) * 1000),
      );
      const targetRate = effectiveRateRef.current;
      if (video.preservesPitch !== true) {
        applyPreservesPitch(video, true);
      }
      if (Math.abs(video.playbackRate - targetRate) > 1e-4) {
        video.playbackRate = targetRate;
      }
      if (seekingResumeRef.current) {
        seekingResumeRef.current = false;
        void video.play()?.catch(() => {});
      }
    };

    // 若浏览器/测试环境未进入异步 seeking 状态，120ms 即可收尾；
    // 若 AVPlayer 仍在长 GOP 解码中（video.seeking === true），则等待原生 seeked 事件（最长 2000ms 兜底）。
    const quickTimer = window.setTimeout(() => {
      if (!video.seeking) {
        finishSeek();
      }
    }, 120);
    const hardTimer = window.setTimeout(finishSeek, 2000);
    video.addEventListener("seeked", finishSeek, { once: true });
    seekCleanupRef.current = () => {
      video.removeEventListener("seeked", finishSeek);
      window.clearTimeout(quickTimer);
      window.clearTimeout(hardTimer);
    };

    video.currentTime = targetSec;
  };

  // —— 注意力：跳过本段、手动纠正、提示条 ——
  const queryClient = useQueryClient();
  const [attentionNotice, setAttentionNotice] = useState<AttentionNotice | null>(null);
  const noticeNonceRef = useRef(0);
  const showAttentionNotice = (text: string, undo?: () => void) => {
    noticeNonceRef.current += 1;
    setAttentionNotice({ text, undo, nonce: noticeNonceRef.current });
  };
  useEffect(() => {
    if (!attentionNotice) return;
    const timer = window.setTimeout(() => setAttentionNotice(null), ATTENTION_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [attentionNotice]);
  useEffect(() => {
    setAttentionNotice(null);
    skipExemptRef.current = null;
    lastAutoSkipRef.current = null;
  }, [videoId]);

  /** 跳到当前分区末尾；`auto` 为激进模式自动触发。省下的时间记进累计。 */
  const skipZone = (zone: AttentionZone, fromMs: number, auto: boolean) => {
    const savedMs = Math.max(0, zone.end_ms - fromMs) / Math.max(0.25, rate);
    performSeek(zone.end_ms, true, true);
    useAttentionPrefs.getState().addSavedMs(savedMs);
    const duration = formatSavedDuration(savedMs, t);
    showAttentionNotice(
      auto ? t("attention.autoSkipped", { duration }) : t("attention.skipped", { duration }),
      () => {
        useAttentionPrefs.getState().addSavedMs(-savedMs);
        // 撤销 = 回到跳之前的位置；这是一次用户跳转，所以那段之后不会再被自动跳。
        performSeek(fromMs, true);
      },
    );
  };
  autoSkipRef.current = (zone, fromMs) => skipZone(zone, fromMs, true);

  const skipCurrentZone = () => {
    const ms = usePlayer.getState().currentMs;
    const zone = markAt(marksRef.current, ms);
    if (zone) skipZone(zone, ms, false);
  };

  /** 把当前所在的那段改成重点 / 原速 / 可略；kind 为 null 是恢复自动判断。 */
  const setAttentionOverride = (kind: AttentionOverrideKind | null) => {
    const ms = usePlayer.getState().currentMs;
    const range = overrideRangeAt(marksRef.current, segmentsRef.current, ms);
    if (!range) return;
    const key = qk.attentionOverrides(videoId);
    const previous = queryClient.getQueryData<AttentionOverride[]>(key) ?? EMPTY_ATTENTION_OVERRIDES;
    const replaced = previous.filter((o) => o.start_ms < range.end_ms && range.start_ms < o.end_ms);
    queryClient.setQueryData(key, upsertAttentionOverride(previous, { ...range, kind }));
    const save = ipc.playbackMarks.setOverride;
    const persist = async () => {
      if (!save) return;
      try {
        queryClient.setQueryData(key, await save(videoId, range.start_ms, range.end_ms, kind));
      } catch (error) {
        queryClient.setQueryData(key, previous);
        showAttentionNotice(t("attention.overrideFailed", { error: String(error) }));
      }
    };
    void persist();
    const message =
      kind === "key"
        ? t("attention.markedKey")
        : kind === "filler"
          ? t("attention.markedFiller")
          : kind === "normal"
            ? t("attention.markedNormal")
            : t("attention.restored");
    showAttentionNotice(message, () => {
      // 撤销：把这段恢复成改之前的样子（之前若有手动标注，一并放回去）。
      queryClient.setQueryData(key, previous);
      if (!save) return;
      void (async () => {
        try {
          let latest = await save(videoId, range.start_ms, range.end_ms, null);
          for (const o of replaced) latest = await save(videoId, o.start_ms, o.end_ms, o.kind);
          queryClient.setQueryData(key, latest);
        } catch {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      })();
    });
  };

  const clearAttentionOverrides = () => {
    const key = qk.attentionOverrides(videoId);
    const previous = queryClient.getQueryData<AttentionOverride[]>(key) ?? EMPTY_ATTENTION_OVERRIDES;
    queryClient.setQueryData(key, EMPTY_ATTENTION_OVERRIDES);
    const clear = ipc.playbackMarks.clearOverrides;
    if (clear) {
      clear(videoId)
        .then((list) => queryClient.setQueryData(key, list))
        .catch(() => queryClient.setQueryData(key, previous));
    }
    showAttentionNotice(t("attention.overridesCleared"));
  };

  // 控制栏「专注」菜单要的东西：模式、这节课预计省多少、分区概况。
  const playerDurationMs = usePlayer((s) => s.durationMs);
  const attentionEstimate = useMemo(
    () =>
      estimateAttentionTime(marks, {
        baseRate: rate,
        mode: attentionMode,
        durationMs: playerDurationMs,
        appleEngine: applePlaybackEngine,
      }),
    [marks, rate, attentionMode, playerDurationMs, applePlaybackEngine],
  );
  const standardSavedMs = useMemo(
    () =>
      attentionMode === "off"
        ? estimateAttentionTime(marks, {
            baseRate: rate,
            mode: "standard",
            durationMs: playerDurationMs,
            appleEngine: applePlaybackEngine,
          }).savedMs
        : attentionEstimate.savedMs,
    [marks, rate, attentionMode, playerDurationMs, applePlaybackEngine, attentionEstimate],
  );
  const attentionSummary = useMemo(() => summarizeAttentionZones(marks), [marks]);
  const attentionControl: AttentionControl | undefined =
    sortedSegments.length > 0 || marks.length > 0
      ? {
          mode: attentionMode,
          onModeChange: (mode) => useAttentionPrefs.getState().setMode(mode),
          estimate: attentionEstimate,
          standardSavedMs,
          summary: attentionSummary,
          onClearOverrides: clearAttentionOverrides,
        }
      : undefined;

  /** 快捷键：在自己标的同类段里再按一次 = 恢复自动。 */
  const toggleAttentionOverride = (kind: "key" | "filler") => {
    const zone = markAt(marksRef.current, usePlayer.getState().currentMs);
    setAttentionOverride(zone?.userSet && zone.kind === kind ? null : kind);
  };
  const attentionActionsRef = useRef({ skip: skipCurrentZone, toggle: toggleAttentionOverride });
  attentionActionsRef.current = { skip: skipCurrentZone, toggle: toggleAttentionOverride };

  useEffect(
    () => () => {
      if (seekCleanupRef.current) {
        seekCleanupRef.current();
        seekCleanupRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!ref.current || !seekRequest) return;
    performSeek(seekRequest.ms);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekRequest]);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    // 仅在用户基础倍速或视频源变化时更新 defaultPlaybackRate，避免运行期进出标记段时双重触发 WebKit ratechange。
    if (Math.abs(video.defaultPlaybackRate - rate) > 1e-4) {
      video.defaultPlaybackRate = rate;
    }
  }, [rate, src]);

  useEffect(() => {
    // 智能倍速与三级注意力段倍速统一设置到 playbackRate，保持 preservesPitch 开启，消除 AVPlayer 重复重建音轨卡顿。
    // 在完整课程连续播放期间，对跨级变速（如 1.8x -> 1.0x）执行单步 <=0.35x 缓冲过渡，防止 AudioTimePitchAlgorithm 一次性大跨度重排停顿。
    const video = ref.current;
    if (!video || gestureRef.current?.longPressActive || seekingResumeRef.current) return;
    if (video.preservesPitch !== true) {
      applyPreservesPitch(video, true);
    }
    const useSmoothStep = playing && sortedSegments.length >= 15;
    if (!useSmoothStep) {
      if (Math.abs(video.playbackRate - effectiveRate) > 1e-4) {
        video.playbackRate = effectiveRate;
      }
      return;
    }
    let timerId: number | undefined;
    const applyNextStep = () => {
      const current = video.playbackRate;
      if (Math.abs(current - effectiveRate) <= 1e-4) return;
      const nextRate = smoothPlaybackRateStep(current, effectiveRate);
      if (Math.abs(current - nextRate) > 1e-4) {
        video.playbackRate = nextRate;
      }
      if (Math.abs(nextRate - effectiveRate) > 1e-4) {
        timerId = window.setTimeout(applyNextStep, 220);
      }
    };
    applyNextStep();
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [effectiveRate, src, applePlaybackEngine, playing, sortedSegments.length]);

  useEffect(() => {
    syncSmoothVolume(usePlayer.getState().currentMs, activeMarkRef.current, true);
  }, [muted, volume, marks.length, attentionMode]);

  const isIosImmersive = immersive && isIOS();

  // 视频全屏：CSS 把播放器铺满视口（盖住应用其它 UI），同时让窗口铺满物理屏幕，
  // 视觉上就是纯视频全屏，而非「程序全屏」。WKWebView 不支持元素级全屏，所以走这套。
  const setVideoFullscreen = async (next: boolean) => {
    setFullscreen(next);
    try {
      await getCurrentWindow().setFullscreen(next);
    } catch {
      // 窗口全屏失败也无妨：CSS 覆盖已让视频铺满当前窗口。
    }
  };

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") void setVideoFullscreen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
     
  }, [fullscreen]);

  const toggleFullscreen = () => void setVideoFullscreen(!fullscreen);

  /** 片尾「重播」：从头开始，并清掉本集的续播位置，避免下次又从末尾续起。 */
  function replayFromStart() {
    setEnded(false);
    const video = ref.current;
    if (!video) return;
    maxForwardMsRef.current = 0;
    lastExitedMarkRef.current = null;
    activeMarkRef.current = null;
    video.currentTime = 0;
    lastSavedRef.current = 0;
    localStorage.removeItem(posKey(videoId));
    void video.play();
  }

  // 沉浸式（手机）控制栏：默认显示，播放 3 秒后自动隐藏；点视频切换显隐；暂停时常显。
  function clearHideTimer() {
    if (hideControlsTimer.current) window.clearTimeout(hideControlsTimer.current);
  }
  function clearDesktopHideTimer() {
    if (desktopHideTimer.current) window.clearTimeout(desktopHideTimer.current);
  }
  function scheduleHideControls() {
    clearHideTimer();
    if (!immersive) return;
    hideControlsTimer.current = window.setTimeout(() => {
      if (
        ref.current &&
        !ref.current.paused &&
        !controlsRef.current?.contains(document.activeElement)
      ) {
        setControlsVisible(false);
      }
    }, 3000);
  }
  function revealControls() {
    setControlsVisible(true);
    scheduleHideControls();
  }
  function toggleControls() {
    if (controlsVisible) {
      clearHideTimer();
      setControlsVisible(false);
    } else {
      revealControls();
    }
  }
  function clearTapTimer() {
    if (tapRef.current.timer) window.clearTimeout(tapRef.current.timer);
    tapRef.current = { t: 0 };
  }
  function clearGestureTimer(gesture: GestureState | null) {
    if (!gesture) return;
    if (gesture.tapTimer) window.clearTimeout(gesture.tapTimer);
    if (gesture.longPressTimer) window.clearTimeout(gesture.longPressTimer);
  }
  function revealGestureHint(kind: "brightness" | "volume" | "scrub", value: number) {
    setGestureHint({ kind, value });
    if (gestureHintTimerRef.current) window.clearTimeout(gestureHintTimerRef.current);
    gestureHintTimerRef.current = window.setTimeout(() => setGestureHint(null), 650);
  }
  function handleIosPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (!isIosImmersive || event.pointerType === "mouse") return;
    clearGestureTimer(gestureRef.current);
    const video = ref.current;
    const width = window.innerWidth || event.currentTarget.getBoundingClientRect().width || 0;
    const gesture: GestureState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: video?.currentTime ?? 0,
      startRate: video?.playbackRate ?? rate,
      startPreservesPitch: video?.preservesPitch ?? true,
      startVolume: volume,
      startBrightness: brightness,
      mode: "idle",
      side: event.clientX < width / 2 ? "left" : "right",
      longPressActive: false,
      swiped: false,
    };
    gestureRef.current = gesture;
    const target = event.currentTarget;
    if ("setPointerCapture" in target) {
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        // Safari/测试环境可能不支持，忽略即可。
      }
    }
    gesture.longPressTimer = window.setTimeout(() => {
      const current = gestureRef.current;
      const activeVideo = ref.current;
      if (!current || current.pointerId !== event.pointerId || !activeVideo) return;
      if (current.swiped || current.longPressActive) return;
      current.longPressActive = true;
      // 长按只临时改播放器的有效倍速，不能把已经叠过智能倍率的值写回基础 rate。
      // 先关变调可避免 WKWebView 重建音频管线时的明显停顿。
      activeVideo.preservesPitch = false;
      const next = Math.min(APPLE_MAX_PLAYBACK_RATE, current.startRate * 2);
      activeVideo.playbackRate = next;
      setGestureHint({ kind: "rate", value: next });
    }, LONG_PRESS_MS);
  }
  function handleIosPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || !isIosImmersive) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx > TAP_MOVE_TOLERANCE_PX || ady > TAP_MOVE_TOLERANCE_PX) {
      if (gesture.longPressTimer) {
        window.clearTimeout(gesture.longPressTimer);
        gesture.longPressTimer = undefined;
      }
    }
    if (gesture.mode === "idle") {
      if (adx < AXIS_LOCK_PX && ady < AXIS_LOCK_PX) return;
      gesture.mode = adx > ady ? "scrub" : gesture.side === "left" ? "brightness" : "volume";
    }
    if (gesture.mode === "brightness") {
      const next = Math.min(
        1,
        Math.max(0, gesture.startBrightness + (gesture.startY - event.clientY) * BRIGHTNESS_STEP),
      );
      setBrightness(next);
      revealGestureHint("brightness", next);
      return;
    }
    if (gesture.mode === "volume") {
      const next = Math.min(
        1,
        Math.max(0, gesture.startVolume + (gesture.startY - event.clientY) * VOLUME_STEP),
      );
      setVolume(next);
      setMuted(next === 0);
      revealGestureHint("volume", next);
      return;
    }
    if (gesture.mode === "scrub") {
      gesture.swiped = true;
      const video = ref.current;
      if (!video) return;
      const next = gesture.startTime + (dx * SCRUB_MS_PER_PIXEL) / 1000;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.min(video.duration, Math.max(0, next));
      } else {
        video.currentTime = Math.max(0, next);
      }
      revealGestureHint("scrub", next);
    }
  }
  function handleIosPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || !isIosImmersive) return;
    clearGestureTimer(gesture);
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (gesture.longPressActive) {
      const video = ref.current;
      if (video) {
        video.playbackRate = gesture.startRate;
        video.preservesPitch = gesture.startPreservesPitch;
      }
      setGestureHint(null);
      revealControls();
    } else if (gesture.mode === "scrub" || (gesture.swiped && adx > ady)) {
      revealControls();
    } else {
      const now = Date.now();
      const prev = tapRef.current;
      if (now - prev.t < TAP_DELAY_MS) {
        if (prev.timer) window.clearTimeout(prev.timer);
        tapRef.current = { t: 0 };
        void setVideoFullscreen(!fullscreen);
      } else {
        const timer = window.setTimeout(() => {
          tapRef.current = { t: 0 };
          toggleControls();
        }, TAP_DELAY_MS);
        tapRef.current = { t: now, timer };
      }
    }
    gestureRef.current = null;
  }
  function handleIosPointerCancel(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || !isIosImmersive) return;
    clearGestureTimer(gesture);
    if (gesture.longPressActive) {
      const video = ref.current;
      if (video) {
        video.playbackRate = gesture.startRate;
        video.preservesPitch = gesture.startPreservesPitch;
      }
      setGestureHint(null);
    }
    gestureRef.current = null;
  }
  // 沉浸式（手机）点视频：区分单/双击。单击延后 240ms 才切控制栏，期间若来第二击则
  // 判为双击——按落点在视频左/中/右执行 后退10s / 播放暂停 / 前进10s。桌面不走这套。
  function handleStageTap(event: React.MouseEvent<HTMLDivElement>) {
    if (!immersive) return;
    const now = Date.now();
    const prev = tapRef.current;
    if (now - prev.t < 240) {
      if (prev.timer) window.clearTimeout(prev.timer);
      tapRef.current = { t: 0 };
      const video = ref.current;
      if (!video) return;
      const rect = regionRef.current?.getBoundingClientRect();
      const zone = rect && rect.width ? (event.clientX - rect.left) / rect.width : 0.5;
      if (zone < 0.4) {
        video.currentTime = Math.max(0, video.currentTime - 10);
        revealControls();
      } else if (zone > 0.6) {
        video.currentTime = video.currentTime + 10;
        revealControls();
      } else if (video.paused) {
        void video.play();
      } else {
        video.pause();
      }
      return;
    }
    const timer = window.setTimeout(() => {
      tapRef.current = { t: 0 };
      toggleControls();
    }, 240);
    tapRef.current = { t: now, timer };
  }
  function revealDesktopControls(event?: React.MouseEvent<HTMLElement>) {
    if (immersive) return;
    if (event) {
      const prev = lastMousePosRef.current;
      // 控制栏隐藏瞬间 pointer-events:none 会触发一次坐标未变的合成 hit-test mousemove，
      // 忽略同坐标事件以防隐藏后立刻被自己唤醒闪烁；真实移动 ≥1px 立即唤醒。
      if (
        !desktopControlsVisible &&
        prev &&
        (prev.x !== 0 || prev.y !== 0) &&
        prev.x === event.clientX &&
        prev.y === event.clientY
      ) {
        return;
      }
      lastMousePosRef.current = { x: event.clientX, y: event.clientY };
    }
    setDesktopControlsVisible(true);
    scheduleDesktopHideControls();
  }
  // 底部控制条：常态模式稳定可见；全屏播放时无论鼠标停在画面还是控制栏，静置 3 秒后统一隐藏消失；暂停时常显。
  function scheduleDesktopHideControls() {
    if (immersive || !fullscreen) return;
    clearDesktopHideTimer();
    desktopHideTimer.current = window.setTimeout(() => {
      if (ref.current?.paused) return;
      if (
        controlsRef.current &&
        document.activeElement instanceof HTMLElement &&
        controlsRef.current.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      setDesktopControlsVisible(false);
    }, 3000);
  }

  function revealControlsForKeyboard() {
    clearHideTimer();
    if (immersive) {
      setControlsVisible(true);
      return;
    }
    setDesktopControlsVisible(true);
    scheduleDesktopHideControls();
  }

  function handleControlsBlur(event: React.FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (immersive) scheduleHideControls();
    else scheduleDesktopHideControls();
  }

  useEffect(() => {
    if (immersive) return;
    if (!fullscreen) {
      clearDesktopHideTimer();
      setDesktopControlsVisible(true);
      return;
    }
    setDesktopControlsVisible(true);
    if (playing || (ref.current && !ref.current.paused)) {
      scheduleDesktopHideControls();
    } else {
      clearDesktopHideTimer();
    }
    return clearDesktopHideTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullscreen, playing, immersive]);

  useEffect(() => {
    if (!immersive) {
      setDesktopControlsVisible(true);
      clearHideTimer();
      clearDesktopHideTimer();
      return;
    }
    // 沉浸式：进入时先显示一下让用户知道有控制栏，播放中 2.5s 后自动收起（暂停时常显）。
    setControlsVisible(true);
    clearHideTimer();
    hideControlsTimer.current = window.setTimeout(() => {
      if (ref.current && !ref.current.paused) {
        setControlsVisible(false);
      }
    }, 2500);
    return clearHideTimer;
     
  }, [immersive]);

  useEffect(
    () => () => {
      clearHideTimer();
      clearDesktopHideTimer();
      clearTapTimer();
      if (gestureHintTimerRef.current) window.clearTimeout(gestureHintTimerRef.current);
    },
    [],
  );

  // 跳到上一句/下一句字幕的开头；该视频还没有字幕时回退到 ±10s 快退/快进。
  const jumpSubtitle = (dir: -1 | 1) => {
    const video = ref.current;
    if (!video) return;
    const segs = segmentsRef.current;
    let nextSec = video.currentTime;
    if (segs.length === 0) {
      nextSec =
        dir < 0
          ? Math.max(0, video.currentTime - 10)
          : video.currentTime + 10;
    } else {
      const nowMs = video.currentTime * 1000;
      if (dir > 0) {
        const next = segs.find((s) => s.start_ms > nowMs);
        nextSec = next
          ? next.start_ms / 1000
          : video.duration || video.currentTime;
      } else {
        let targetMs = 0;
        for (const s of segs) {
          if (s.start_ms < nowMs) targetMs = s.start_ms;
          else break;
        }
        nextSec = Math.max(0, targetMs / 1000);
      }
    }
    const nextMs = Math.floor(nextSec * 1000);
    maxForwardMsRef.current = nextMs;
    lastExitedMarkRef.current = null;
    activeMarkRef.current = markAt(marks, nextMs);
    video.currentTime = nextSec;
  };

  // 键盘快捷键：动作 → 按键的映射在设置里可改（见 stores/shortcuts）。空格在未被
  // 占用时永远兜底为播放/暂停。聚焦输入框时不拦截，避免影响打字。
  // 快退/快进键是 B 站式长短按：短按 ±5s（松键提交）；按住 ≥200ms 进入扫描——
  // 快进 = 2 倍速播放、快退 = 周期回退，松开恢复原倍速。
  // 2x 是 macOS WKWebView 完整逐帧解码的上限：超过 2x AVFoundation 会降级成
  // 只渲染关键帧（约 1 秒 1 帧）；Blink（网页版/Windows）没有这个限制。
  useEffect(() => {
    const KEY_HOLD_MS = 200;
    const KEY_HOLD_RATE = 2;
    const KEY_REWIND_TICK_MS = 200;
    const KEY_REWIND_STEP_S = 0.8;

    // 结束长按流程。commitTap（keyup）：未进入扫描则补上短按 ±5s；
    // blur/卸载不补——用户没有完成一次「按一下」，且失焦后 keyup 会丢。
    const endKeyScan = (commitTap: boolean) => {
      const scan = keyScanRef.current;
      if (!scan) return;
      keyScanRef.current = null;
      window.clearTimeout(scan.timer);
      if (scan.interval) window.clearInterval(scan.interval);
      const video = ref.current;
      if (scan.engaged) {
        if (video && scan.prevRate != null) video.playbackRate = scan.prevRate;
        if (video && scan.prevPitch != null) video.preservesPitch = scan.prevPitch;
        setGestureHint(null);
      } else if (commitTap && video) {
        const nextSec =
          scan.action === "seekBack"
            ? Math.max(0, video.currentTime - 5)
            : video.currentTime + 5;
        const nextMs = Math.floor(nextSec * 1000);
        maxForwardMsRef.current = nextMs;
        lastExitedMarkRef.current = null;
        activeMarkRef.current = markAt(marks, nextMs);
        video.currentTime = nextSec;
      }
    };

    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const video = ref.current;
      if (!video) return;
      const bindings = useShortcuts.getState().bindings;
      const action =
        actionForKey(bindings, event.key) ??
        (normalizeKey(event.key) === " " ? "playPause" : null);
      if (!action) return;
      event.preventDefault();
      const clamp = (v: number) => Math.min(1, Math.max(0, v));
      switch (action) {
        case "playPause":
          if (video.paused) void video.play();
          else video.pause();
          break;
        case "seekBack":
        case "seekForward": {
          // 系统 auto-repeat 不打断长按流程；一次只允许一个方向键在按住。
          if (event.repeat || keyScanRef.current) break;
          const timer = window.setTimeout(() => {
            const scan = keyScanRef.current;
            const v = ref.current;
            if (!scan || !v) return;
            scan.engaged = true;
            if (scan.action === "seekForward") {
              scan.prevRate = v.playbackRate;
              // 先关「变速不变调」再变速：WKWebView 切换倍速时要重建音频变调
              // 管线并重对音画，按下/松开各卡一下。扫描期间音调略升，换取无卡顿。
              scan.prevPitch = v.preservesPitch;
              v.preservesPitch = false;
              v.playbackRate = KEY_HOLD_RATE;
              // 暂停中长按 = 直接以倍速开播（对齐 B 站）。
              if (v.paused) void v.play();
              setGestureHint({ kind: "rate", value: KEY_HOLD_RATE });
            } else {
              scan.interval = window.setInterval(() => {
                const vv = ref.current;
                if (vv) {
                  vv.currentTime = Math.max(0, vv.currentTime - KEY_REWIND_STEP_S);
                }
              }, KEY_REWIND_TICK_MS);
              setGestureHint({ kind: "rewind", value: 0 });
            }
          }, KEY_HOLD_MS);
          keyScanRef.current = { action, engaged: false, timer };
          break;
        }
        case "prevSubtitle":
          jumpSubtitle(-1);
          break;
        case "nextSubtitle":
          jumpSubtitle(1);
          break;
        case "volumeUp":
          setMuted(false);
          setVolume((v) => clamp(v + 0.1));
          break;
        case "volumeDown":
          setVolume((v) => clamp(v - 0.1));
          break;
        case "mute":
          setMuted((v) => !v);
          break;
        case "fullscreen":
          toggleFullscreen();
          break;
        case "captions":
          setCaptionsOn((v) => !v);
          break;
        case "skipZone":
          attentionActionsRef.current.skip();
          break;
        case "markKey":
          attentionActionsRef.current.toggle("key");
          break;
        case "markFiller":
          attentionActionsRef.current.toggle("filler");
          break;
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const scan = keyScanRef.current;
      if (!scan) return;
      const action = actionForKey(useShortcuts.getState().bindings, event.key);
      if (action === scan.action) endKeyScan(true);
    };
    const onBlur = () => endKeyScan(false);

    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      endKeyScan(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullscreen]);

  const playbackControlsVisible =
    !playing || (immersive ? controlsVisible : fullscreen ? desktopControlsVisible : true);

  return (
    <div
      data-video-fullscreen={fullscreen ? "" : undefined}
      onMouseMove={!immersive && fullscreen ? revealDesktopControls : undefined}
      className={`flex flex-col ${
        fullscreen
          ? `fixed inset-0 z-50 bg-black ${!playbackControlsVisible ? "cursor-none" : ""}`
          : immersive
            ? "relative h-full min-h-0 bg-transparent"
            : "relative min-h-0 flex-none bg-transparent"
      }`}
    >
      <div
        ref={regionRef}
        aria-label={t("videoPlayer.stage")}
        tabIndex={0}
        onFocus={revealControlsForKeyboard}
        onClick={immersive && !isIosImmersive ? handleStageTap : undefined}
        onMouseMove={!immersive ? revealDesktopControls : undefined}
        onMouseLeave={!immersive ? scheduleDesktopHideControls : undefined}
        style={
          !fullscreen && !immersive
            ? {
                aspectRatio: String(aspect),
                maxHeight: "min(56dvh, 520px)",
              }
            : undefined
        }
        className={`relative flex w-full min-w-0 items-center justify-center overflow-hidden ${
          fullscreen || immersive ? "min-h-0 flex-1" : "flex-none"
        } ${
          fullscreen ? "bg-black" : audioOnly ? "bg-[#0b0d12]" : "bg-[var(--surface-stage)]"
        } ${fullscreen && !playbackControlsVisible ? "cursor-none" : ""}`}
      >
        <div
          className="relative overflow-hidden"
          style={
            stageBox
              ? { width: stageBox.width, height: stageBox.height }
              : { width: "100%", height: "100%" }
          }
        >
          <video
            ref={ref}
            aria-label={t("videoPlayer.player")}
            data-theme-heavy=""
            src={src}
            playsInline
            disablePictureInPicture
            className={`h-full w-full object-contain ${
              fullscreen ? "bg-black" : audioOnly ? "bg-[#0b0d12]" : "bg-[var(--surface-stage)]"
            } ${isIosImmersive ? "pointer-events-none" : ""}`}
            // 提升到独立 GPU 合成层：暂停后让这一帧留在自己的层上，减少回退到
            // 「栅格化再缩放」的软化；backface-visibility 进一步固定层、避免半像素抖动。
            style={{
              ...(stageBox ? cropStyle(stageBox, effectiveCrop) : {}),
              transform: "translateZ(0)",
              willChange: "transform",
              backfaceVisibility: "hidden",
              // A no-op filter still creates extra compositing work for video frames.
              filter: brightness < 1 ? `brightness(${brightness})` : undefined,
            }}
            onTimeUpdate={(event) => {
              const video = event.currentTarget;
              if (video.seeking || seekingResumeRef.current) return;
              // 宏观注意力分区（或无用段加速）生效时通过连续倍速平滑推进，不在长 GOP 视频上做硬 currentTime 跳秒，防止解码停顿。
              const hasMacroZones =
                attentionMode !== "off" &&
                applePlaybackEngine &&
                sortedSegments.length >= 15 &&
                marks.length > 0;
              if (!fillerPlaying && !hasMacroZones && silenceSkip.handleTimeUpdate(video)) return;
              const t = video.currentTime;
              const rawMs = Math.floor(t * 1000);
              const isRewinding =
                Boolean(keyScanRef.current?.engaged && keyScanRef.current.action === "seekBack");
              const prevMax = maxForwardMsRef.current;
              // 防抖：AVPlayer 在切换倍速或跨关键帧同步音画时，currentTime 偶发回跳 0.5~2.5s；
              // 正常向前播放期间钳住微小回跳，防止刚播完的 1~2 秒句子回滚重播或反复进出标记区间。
              const stableMs =
                !isRewinding && prevMax > rawMs && prevMax - rawMs <= 2500
                  ? prevMax
                  : rawMs;
              if (stableMs > prevMax || isRewinding || prevMax - rawMs > 2500) {
                maxForwardMsRef.current = stableMs;
              }
              // 累计省时：正常往前播的每一小步，按「用户选的倍速」和「实际倍速」的差记账。
              // 跳转（>2s 的位移）不在这里记，跳过可略段时另行入账。
              const prevCursor = savingsCursorRef.current;
              savingsCursorRef.current = stableMs;
              if (prevCursor != null && !video.paused && rate > 0 && video.playbackRate > 0) {
                const stepMs = stableMs - prevCursor;
                if (stepMs > 0 && stepMs <= 2000) {
                  useAttentionPrefs.getState().addSavedMs(stepMs / rate - stepMs / video.playbackRate);
                }
              }
              // 长按快进或处于重点/无用段时，playbackRate 由对应高优先级策略接管，避免 smartRate 抢占与重复弹窗。
              if (
                (!activeMarkRef.current || attentionMode === "off") &&
                !keyScanRef.current?.engaged &&
                !gestureRef.current?.longPressActive
              ) {
                smartRate.update(stableMs, rate);
              }
              setCurrentMs(stableMs);
              // 每 5 秒（或回退时）记录一次进度，避免频繁写 localStorage。
              if (Math.abs(t - lastSavedRef.current) >= 5) {
                lastSavedRef.current = t;
                const dur = video.duration;
                if (dur && t > dur - RESUME_TAIL_GUARD) {
                  // 看到尾部：记成整段时长（= 已看完）。以前是删掉记录，于是「已看完」
                  // 角标和仪表盘完成度反而永远不出现——看完一讲把它算成没看。
                  // 续播那边本来就会跳过尾部附近的位置，不会再从末尾开始播。
                  localStorage.setItem(posKey(videoId), String(dur));
                } else if (t > 2) {
                  localStorage.setItem(posKey(videoId), String(t));
                }
              }
            }}
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              // 记录视频固有比例，去黑边的 stageBox 要靠它做等比缩放。
              markMetadata(video.videoWidth, video.videoHeight);
              setAudioOnly(video.videoWidth === 0 && video.videoHeight === 0);
              // 某些 WebKit 版本在资源加载后才重置速率；metadata 到达时再兜底应用一次。
              applyPreservesPitch(video, true);
              video.defaultPlaybackRate = effectiveRate;
              video.playbackRate = effectiveRate;
              setDurationMs(Math.floor(video.duration * 1000));
              // 记录总时长，供首页显示「时长 + 进度条」（DB 里 duration_ms 常为空）。
              if (Number.isFinite(video.duration) && video.duration > 0) {
                localStorage.setItem(durKey(videoId), String(video.duration));
              }
              // 跨视频跳转优先：若有落在本视频的 pendingSeek（课程级搜索点来的），
              // 直接跳到该处、消费掉，压过断点续播。
              const pending = usePlayer.getState().pendingSeek;
              if (pending && pending.videoId === videoId) {
                const seekSec = Math.max(0, pending.ms / 1000);
                const resumeMs = Math.floor(seekSec * 1000);
                maxForwardMsRef.current = resumeMs;
                video.currentTime = seekSec;
                setCurrentMs(resumeMs);
                usePlayer.getState().clearPendingSeek();
              } else {
                // 断点续播：恢复上次离开的位置。
                const saved = Number(localStorage.getItem(posKey(videoId)));
                if (
                  Number.isFinite(saved) &&
                  saved > 2 &&
                  video.duration &&
                  saved < video.duration - RESUME_TAIL_GUARD
                ) {
                  const resumeMs = Math.floor(saved * 1000);
                  maxForwardMsRef.current = resumeMs;
                  video.currentTime = saved;
                  lastSavedRef.current = saved;
                  setCurrentMs(resumeMs);
                }
              }
            }}
            // 缓冲够起播了才放黑边探测进场：那一趟解码不该和首帧抢磁盘。
            onCanPlay={markPlayable}
            onPlay={() => {
              setPlaying(true);
              setEnded(false);
              scheduleHideControls();
              scheduleDesktopHideControls();
            }}
            onPause={(event) => {
              if (seekingResumeRef.current) return;
              setPlaying(false);
              setControlsVisible(true);
              setDesktopControlsVisible(true);
              clearHideTimer();
              clearDesktopHideTimer();
              const t = event.currentTarget.currentTime;
              const dur = event.currentTarget.duration;
              if (t > 2) {
                // 尾部附近按「看完」记（同 onTimeUpdate）。
                const saved = dur && t > dur - RESUME_TAIL_GUARD ? dur : t;
                localStorage.setItem(posKey(videoId), String(saved));
                lastSavedRef.current = saved;
              }
              // 暂停是同步进库的好时机：完成度以库里那份为准。
              syncPlaybackProgress(videoId);
            }}
            onVolumeChange={(event) => {
              const currentVol = event.currentTarget.volume;
              const applied = appliedEffectiveVolumeRef.current;
              if (applied === null || Math.abs(currentVol - applied) > 1e-3) {
                setVolume(currentVol);
              }
              setMuted(event.currentTarget.muted);
            }}
            onEnded={() => {
              setPlaying(false);
              setEnded(true);
              setControlsVisible(true);
              setDesktopControlsVisible(true);
            }}
          />
          {audioOnly && (
            // pointer-events:none：点按/双击/手势照常落到 <video> 上。
            <div className="ca-audio-stage" aria-hidden="true">
              <div className="ca-audio-art">
                <AudioLines className="h-12 w-12" />
              </div>
              <div className="ca-audio-eq" data-playing={playing || undefined}>
                <i />
                <i />
                <i />
                <i />
                <i />
              </div>
              <span className="ca-audio-label">{t("videoPlayer.audioOnly")}</span>
            </div>
          )}
          {ended && (
            <div
              role="group"
              aria-label={t("videoPlayer.finishedTitle")}
              className="absolute inset-0 z-20 flex items-center justify-center bg-black/55 p-4"
            >
              <div className="w-full max-w-sm rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-4 text-center shadow-[var(--shadow-pop)]">
                <h2 className="text-sm font-semibold text-[var(--text-strong)]">
                  {t("videoPlayer.finishedTitle")}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                  {t("videoPlayer.finishedHint")}
                </p>
                <div className="mt-3 flex flex-wrap justify-center gap-2">
                  <Button size="sm" variant="primary" onClick={replayFromStart}>
                    {t("videoPlayer.replay")}
                  </Button>
                  {onNextEpisode && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEnded(false);
                        onNextEpisode();
                      }}
                    >
                      {t("videoPlayer.nextEpisode")}
                    </Button>
                  )}
                  {onOpenPractice && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEnded(false);
                        onOpenPractice();
                      }}
                    >
                      {t("videoPlayer.openPractice")}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => setEnded(false)}>
                    {t("videoPlayer.finishedDismiss")}
                  </Button>
                </div>
              </div>
            </div>
          )}
          {danmakuOn && danmaku.length > 0 && (
            <DanmakuOverlay entries={danmaku} videoRef={ref} />
          )}
          {isIosImmersive && (
            <div
              aria-label={t("videoPlayer.gestureLayer")}
              className="absolute inset-0 z-10"
              onPointerDown={handleIosPointerDown}
              onPointerMove={handleIosPointerMove}
              onPointerUp={handleIosPointerUp}
              onPointerCancel={handleIosPointerCancel}
              style={{ touchAction: "none" }}
            />
          )}
          {attentionNotice ? (
            <div
              aria-live="polite"
              className="absolute right-3 top-3 z-20 flex items-center gap-2 rounded-full bg-[var(--surface-stage-overlay)] py-0.5 pl-3 pr-1 text-[11px] font-medium text-white/90 ring-1 ring-white/15"
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <span>{attentionNotice.text}</span>
              {attentionNotice.undo && (
                <button
                  type="button"
                  className="rounded-full px-2 py-0.5 text-white hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                  onClick={() => {
                    attentionNotice.undo?.();
                    setAttentionNotice(null);
                  }}
                >
                  {t("attention.undo")}
                </button>
              )}
            </div>
          ) : (
            modulatingMark &&
            (modulatingMark.kind === "key" || modulatingMark.kind === "filler") && (
              <div
                aria-live="polite"
                className={`absolute right-3 top-3 z-20 flex items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 text-[11px] font-medium will-change-[opacity] ${
                  modulatingMark.kind === "key"
                    ? "bg-[var(--highlight-key-bg)] text-[var(--highlight-key-text)] ring-1 ring-[var(--highlight-key-marker)]/45"
                    : "bg-[var(--surface-stage-overlay)] text-white/90 ring-1 ring-white/15"
                }`}
                onClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                <span title={modulatingMark.reason || undefined}>
                  {modulatingMark.kind === "key"
                    ? modulatingMark.userSet
                      ? t("attention.userKeyPill", { rate: Number(effectiveRate.toFixed(2)) })
                      : t("attention.keyPill", {
                          label: modulatingMark.label ? ` · ${modulatingMark.label}` : "",
                          rate: Number(effectiveRate.toFixed(2)),
                        })
                    : modulatingMark.userSet
                      ? t("attention.userFillerPill", { rate: Number(effectiveRate.toFixed(2)) })
                      : t("attention.fillerPill", { rate: Number(effectiveRate.toFixed(2)) })}
                </span>
                <button
                  type="button"
                  className="rounded-full px-1.5 py-0.5 hover:bg-black/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current"
                  title={t("attention.skipHint")}
                  onClick={skipCurrentZone}
                >
                  {t("attention.skip")}
                </button>
                <button
                  type="button"
                  className="rounded-full px-1.5 py-0.5 opacity-80 hover:bg-black/15 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current"
                  onClick={() => setAttentionOverride(modulatingMark.userSet ? null : "normal")}
                >
                  {modulatingMark.userSet
                    ? t("attention.restoreAuto")
                    : modulatingMark.kind === "filler"
                      ? t("attention.notFiller")
                      : t("attention.notKey")}
                </button>
              </div>
            )
          )}
          {!modulatingMark && !attentionNotice && smartRate.notice && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute right-4 top-6 z-20 rounded-full bg-[var(--surface-stage-overlay)] px-3 py-1 text-xs font-medium text-white"
            >
              {smartRate.notice}
            </div>
          )}
          {silenceSkip.notice && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute left-1/2 top-6 z-20 -translate-x-1/2 rounded-full bg-[var(--surface-stage-overlay)] px-3 py-1 text-xs font-medium text-white"
            >
              {silenceSkip.notice}
            </div>
          )}
          {gestureHint && (
            <div
              aria-label={t("videoPlayer.gestureOverlay")}
              className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-stage-scrim)] text-white"
            >
              <div className="rounded-lg bg-[var(--surface-stage-overlay)] px-4 py-2 text-sm font-medium">
                {gestureHint.kind === "brightness" &&
                  t("videoPlayer.brightnessPercent", {
                    percent: (gestureHint.value * 100).toFixed(0),
                  })}
                {gestureHint.kind === "volume" &&
                  t("videoPlayer.volumePercent", {
                    percent: (gestureHint.value * 100).toFixed(0),
                  })}
                {gestureHint.kind === "scrub" && t("videoPlayer.scrubbing")}
                {gestureHint.kind === "rate" &&
                  t("videoPlayer.fastForwarding", { rate: gestureHint.value })}
                {gestureHint.kind === "rewind" && t("videoPlayer.rewinding")}
              </div>
            </div>
          )}
          {cropNotice && (
            <div className="pointer-events-none absolute inset-x-4 top-6 z-20 mx-auto w-fit max-w-full whitespace-pre-line rounded-lg bg-[var(--surface-stage-overlay)] px-3 py-1.5 text-center text-xs font-medium leading-relaxed text-white">
              {cropNotice}
            </div>
          )}
        </div>
        {/* 字幕定位相对「舞台」区域（含黑边），因此可拖到整个舞台内任意处（含画面最底部），松手后不再被强制弹回。 */}
        {/* 只按 captionsOn 挂载（不按 caption），换句时不卸载重挂——避免重挂时先以 0 高度
            算出最小字号、量到真实高度后再瞬间变大的跳变。空文本时组件内部返回 null。 */}
        {captionsOn && (
          <CaptionOverlay
            text={caption ?? ""}
            translation={captionTranslation}
            mode={captionMode}
            containerRef={regionRef}
          />
        )}
      </div>
      <div
        ref={controlsRef}
        className={`ca-player-hud-wrap transition-[opacity,transform] duration-200 ${
          fullscreen || immersive
            ? "absolute inset-x-0 bottom-0 z-10"
            : "relative z-10 bg-[var(--surface-stage)]"
        } ${
          playbackControlsVisible
            ? "translate-y-0 opacity-100"
            : "pointer-events-none translate-y-1.5 opacity-0"
        }`}
        onMouseMove={!immersive ? revealDesktopControls : undefined}
        onMouseDown={!immersive ? () => revealDesktopControls() : undefined}
        onPointerDown={immersive ? () => revealControls() : undefined}
      >
        <div className="ca-player-hud" data-fullscreen={fullscreen ? "true" : undefined}>
          {/* 顶部时间轴进度条（Apple TV+ / QuickTime / IINA 布局）：远离窗口底边拖拽热区，悬停章节气泡向上浮出。 */}
          <div
            className={`transition-opacity duration-200 ${
              playbackControlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <ProgressBar
              videoId={videoId}
              skipRanges={silenceSkip.ranges}
              danmaku={danmakuOn ? danmaku : undefined}
              keyMarks={overviewKeyMarks}
              zones={marks}
              attentionOff={attentionMode === "off"}
              onSeek={(ms) => {
                performSeek(ms);
              }}
            />
          </div>
          {/* 按钮行：桌面跟鼠标显隐；沉浸式随点按显隐。 */}
          <div
            aria-label={t("videoPlayer.controls")}
            aria-hidden={!playbackControlsVisible}
            inert={playbackControlsVisible ? undefined : true}
            onFocusCapture={revealControlsForKeyboard}
            onBlurCapture={handleControlsBlur}
            onClick={immersive ? (e) => e.stopPropagation() : undefined}
            className={`transition-opacity duration-200 ${
              playbackControlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <Controls
              playing={playing}
              rate={rate}
              effectiveRate={effectiveRate}
              volume={volume}
              muted={muted}
              captionsOn={captionsOn}
              smartRate={smartRate.enabled}
              smartRateAvailable={smartRate.available}
              skipSilence={silenceSkip.enabled}
              skipSilenceAvailable={silenceSkip.available}
              skipSilenceLoading={silenceSkip.loading}
              skipRanges={silenceSkip.ranges}
              cropOn={cropOn}
              cropInsets={cropInsets}
              fullscreen={fullscreen}
              danmakuAvailable={danmaku.length > 0}
              danmakuOn={danmakuOn}
              captionMode={captionMode}
              translationAvailable={translationByIdx.size > 0}
              fillerPlaying={fillerPlaying}
              keyPlaying={keyPlaying}
              attention={attentionControl}
              onCycleCaptionMode={cycleCaptionMode}
              onToggleCrop={toggleCrop}
              onToggleCaptions={() => setCaptionsOn((on) => !on)}
              onToggleDanmaku={() => {
                const next = !danmakuOn;
                setDanmakuOn(next);
                persistDanmakuEnabled(next);
              }}
              onToggleSmartRate={smartRate.toggle}
              onToggleSkipSilence={silenceSkip.toggle}
              onPreviewSkip={(ms) => {
                // 试跳要「看得到跳」：暂停着不会触发跳过判定，所以顺手接着播。
                const video = ref.current;
                if (!video) return;
                video.currentTime = ms / 1000;
                if (video.paused) void video.play();
              }}
              onPlayPause={() => {
                const video = ref.current;
                if (!video) return;
                if (video.paused) {
                  void video.play();
                } else {
                  video.pause();
                }
              }}
              onRate={(nextRate) => {
                setRate(nextRate);
                persistPlaybackRate(nextRate);
              }}
              onVolume={(value) => {
                setVolume(value);
                setMuted(value === 0);
              }}
              onMuteToggle={() => setMuted((value) => !value)}
              onFullscreenToggle={toggleFullscreen}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
