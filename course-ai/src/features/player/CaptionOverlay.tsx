import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MATH_RE } from "@/lib/markdownToTiptap";
import { captionVisualUnits, splitIntoCaptionClauses } from "@/lib/transcript";
import type { CaptionMode } from "@/stores/captionPrefs";
import {
  CAPTION_LINE_HEIGHT,
  CAPTION_SAFE_HEIGHT_RATIO,
  CAPTION_SAFE_LINES,
  captionRequiredHeight,
} from "./captionFit";

// KaTeX 较重，仅在字幕真含公式时按需加载，避免拖累播放器首屏。
const MathText = lazy(() =>
  import("@/ui/MathText").then((m) => ({ default: m.MathText })),
);

function hasMath(text: string): boolean {
  return new RegExp(MATH_RE.source).test(text);
}

/** 渲染字幕文本：含 LaTeX 公式时用 KaTeX，否则纯文本。加载前先去掉定界符兜底。 */
function CaptionText({ text }: { text: string }) {
  if (!hasMath(text)) return <>{text}</>;
  return (
    <Suspense fallback={<>{text.replace(/\\[()[\]]/g, "")}</>}>
      <MathText text={text} />
    </Suspense>
  );
}

/** 字幕框：位置和大小都用相对画面的比例（0~1）存，这样全屏/缩放都自适应。 */
type Box = { left: number; top: number; width: number; height: number };
type Corner = "nw" | "ne" | "sw" | "se";

const STORAGE_KEY = "caption-box";
const DEFAULT_BOX: Box = { left: 0.08, top: 0.8, width: 0.84, height: 0.14 };
const MIN = 0.05;
const KEYBOARD_STEP = 0.01;
const KEYBOARD_LARGE_STEP = 0.05;

function clamp(v: number, lo: number, hi: number) {
  if (hi < lo) hi = lo;
  return Math.min(hi, Math.max(lo, v));
}

function loadBox(): Box {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULT_BOX, ...(JSON.parse(raw) as Partial<Box>) };
  } catch {
    /* ignore */
  }
  return DEFAULT_BOX;
}

const CORNER_CLASS: Record<Corner, string> = {
  nw: "left-0 top-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize",
  ne: "right-0 top-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize",
  sw: "left-0 bottom-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize",
  se: "right-0 bottom-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize",
};

const CORNER_LABEL_KEY: Record<
  Corner,
  | "videoPlayer.captionCornerNw"
  | "videoPlayer.captionCornerNe"
  | "videoPlayer.captionCornerSw"
  | "videoPlayer.captionCornerSe"
> = {
  nw: "videoPlayer.captionCornerNw",
  ne: "videoPlayer.captionCornerNe",
  sw: "videoPlayer.captionCornerSw",
  se: "videoPlayer.captionCornerSe",
};

// 字幕底边与控制栏顶边之间再留一点呼吸空隙。
const CAPTION_BAR_GAP = 8;

export function CaptionOverlay({
  text,
  translation,
  mode = "original",
  containerRef,
  bottomInset = 0,
}: {
  text: string;
  /** 当前句的译文；没有时双语 / 译文模式都退回只显示原文。 */
  translation?: string;
  mode?: CaptionMode;
  // 定位参照容器：「舞台」区域（含黑边），字幕可在其内任意拖动/缩放。
  containerRef: React.RefObject<HTMLDivElement | null>;
  // 底部控制栏的占位高度（像素）：字幕落入此区时上移，保证永远在控制栏上方。
  // 传实测高度而非「可见时才传」——控制栏是悬浮出没的，字幕位置不应随之跳动。
  bottomInset?: number;
}) {
  const { t } = useTranslation();
  const keyboardHintId = useId();
  const captionTextId = useId();
  const [box, setBox] = useState<Box>(loadBox);
  const boxRef = useRef(box);
  boxRef.current = box;
  const [stageHeight, setStageHeight] = useState(0);
  const [stageWidth, setStageWidth] = useState(0);
  // 拖动/缩放期间置真：此时字幕跟手直改 top/left，不抬升、也不过渡，避免抽搐。
  const [dragging, setDragging] = useState(false);

  // 必须用 passive effect 量高：containerRef 指向「祖先」节点，React 提交顺序里
  // 子组件的 layout effect 先于祖先 host ref 附上——layout 阶段读 ref 永远是 null，
  // 且 deps 不变不会重跑，stageHeight 会永远卡在 0（字号恒为最小、避让失效）。
  // passive effect 在 ref 全部附上后运行；组件随播放器常驻挂载、首帧字幕文本为空，
  // 不存在「先小后大」的首帧跳变。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      setStageHeight(el.clientHeight);
      setStageWidth(el.clientWidth || el.getBoundingClientRect().width || 0);
    };
    update();
    // jsdom / 极旧 WebView 无 ResizeObserver：至少量一次，尺寸变化不再跟踪。
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(box));
    } catch {
      /* ignore */
    }
  }, [box]);

  function withDrag(handler: (ev: PointerEvent, rect: DOMRect) => void) {
    return (event: React.PointerEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setDragging(true);
      const move = (ev: PointerEvent) => handler(ev, rect);
      const up = () => {
        setDragging(false);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    };
  }

  const startMove = (() => {
    let start = boxRef.current;
    let startX = 0;
    let startY = 0;
    return (event: React.PointerEvent) => {
      start = boxRef.current;
      startX = event.clientX;
      startY = event.clientY;
      withDrag((ev, rect) => {
        const left = clamp(
          start.left + (ev.clientX - startX) / rect.width,
          0,
          1 - start.width,
        );
        const top = clamp(
          start.top + (ev.clientY - startY) / rect.height,
          0,
          1 - start.height,
        );
        setBox({ ...start, left, top });
      })(event);
    };
  })();

  function startResize(corner: Corner) {
    return (event: React.PointerEvent) => {
      const start = boxRef.current;
      const right = start.left + start.width;
      const bottom = start.top + start.height;
      withDrag((ev, rect) => {
        const px = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
        const py = clamp((ev.clientY - rect.top) / rect.height, 0, 1);
        let { left, top, width, height } = start;
        if (corner === "se" || corner === "ne") width = px - left;
        if (corner === "sw" || corner === "nw") {
          left = px;
          width = right - px;
        }
        if (corner === "se" || corner === "sw") height = py - top;
        if (corner === "ne" || corner === "nw") {
          top = py;
          height = bottom - py;
        }
        if (width < MIN) {
          width = MIN;
          left = Math.min(left, right - MIN);
        }
        if (height < MIN) {
          height = MIN;
          top = Math.min(top, bottom - MIN);
        }
        setBox({
          left: clamp(left, 0, 1 - width),
          top: clamp(top, 0, 1 - height),
          width,
          height,
        });
      })(event);
    };
  }

  function consumeKeyboardAdjustment(event: React.KeyboardEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
  }

  function handleMoveKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Home") {
      consumeKeyboardAdjustment(event);
      setBox({ ...DEFAULT_BOX });
      return;
    }

    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowLeft") dx = -step;
    else if (event.key === "ArrowRight") dx = step;
    else if (event.key === "ArrowUp") dy = -step;
    else if (event.key === "ArrowDown") dy = step;
    else return;

    consumeKeyboardAdjustment(event);
    setBox((current) => ({
      ...current,
      left: clamp(current.left + dx, 0, 1 - current.width),
      top: clamp(current.top + dy, 0, 1 - current.height),
    }));
  }

  function handleResizeKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    corner: Corner,
  ) {
    if (event.key === "Home") {
      consumeKeyboardAdjustment(event);
      setBox({ ...DEFAULT_BOX });
      return;
    }

    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowLeft") dx = -step;
    else if (event.key === "ArrowRight") dx = step;
    else if (event.key === "ArrowUp") dy = -step;
    else if (event.key === "ArrowDown") dy = step;
    else return;

    consumeKeyboardAdjustment(event);
    setBox((current) => {
      let left = current.left;
      let right = current.left + current.width;
      let top = current.top;
      let bottom = current.top + current.height;

      if (corner === "nw" || corner === "sw") {
        left = clamp(left + dx, 0, right - MIN);
      } else {
        right = clamp(right + dx, left + MIN, 1);
      }
      if (corner === "nw" || corner === "ne") {
        top = clamp(top + dy, 0, bottom - MIN);
      } else {
        bottom = clamp(bottom + dy, top + MIN, 1);
      }

      return { left, top, width: right - left, height: bottom - top };
    });
  }

  const showTranslation = mode !== "original" && !!translation?.trim();
  const rawPrimary = showTranslation && mode === "translation" ? translation! : text;
  const primary = splitIntoCaptionClauses(rawPrimary)[0] ?? rawPrimary;
  const singleLineTranslation =
    showTranslation && mode === "bilingual" && translation
      ? (splitIntoCaptionClauses(translation, 28)[0] ?? translation)
      : translation;
  // 字幕框负责可视区域；字号既受框高限制，也按框宽单行自适应并封顶 22px（全屏不暴涨成 48px 巨字），杜绝三行折行与上下裁切。
  const safeLines = CAPTION_SAFE_LINES + (showTranslation && mode === "bilingual" ? 0.82 : 0);
  const heightBasedFontSize =
    (stageHeight * box.height * CAPTION_SAFE_HEIGHT_RATIO) / (safeLines * CAPTION_LINE_HEIGHT);
  const visualUnits = Math.max(captionVisualUnits(primary), 14);
  const widthBasedFontSize =
    stageWidth > 0
      ? Math.max(12, (stageWidth * box.width - 32) / visualUnits)
      : heightBasedFontSize;
  const fontSize = clamp(
    Math.min(heightBasedFontSize, widthBasedFontSize),
    12,
    22,
  );
  // 字号到下限仍放不下（手机竖屏的矮舞台 + 双语）：框底边不动，向上长高到够用，
  // 最多长到舞台顶边——宁可多遮一点画面，也不把字幕裁成半行。
  const bilingualTranslation = showTranslation && mode === "bilingual" ? singleLineTranslation : undefined;
  const growPx = clamp(
    captionRequiredHeight({
      fontSize,
      boxWidthPx: stageWidth * box.width,
      primary,
      translation: bilingualTranslation,
    }) -
      stageHeight * box.height,
    0,
    box.top * stageHeight,
  );

  // 允许用户将字幕放在画面最底部：仅当显式传入 bottomInset > 0 且未拖动时避让。
  const captionBottomPx = (box.top + box.height) * stageHeight;
  const safeBottomPx = stageHeight - bottomInset - CAPTION_BAR_GAP;
  const lift =
    !dragging && bottomInset > 0
      ? clamp(captionBottomPx - safeBottomPx, 0, box.top * stageHeight)
      : 0;

  const [adjusting, setAdjusting] = useState(false);

  // 段间空文本：组件保持挂载（stageHeight 不丢），仅不显示字幕框。
  if (!primary.trim()) return null;

  return (
    <div
      data-caption-adjusting={adjusting || dragging ? "true" : undefined}
      onFocusCapture={() => setAdjusting(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setAdjusting(false);
        }
      }}
      className="group absolute z-20 touch-none select-none transition-transform duration-200"
      style={{
        left: `${box.left * 100}%`,
        top: growPx > 0 ? `calc(${box.top * 100}% - ${growPx}px)` : `${box.top * 100}%`,
        width: `${box.width * 100}%`,
        height: growPx > 0 ? `calc(${box.height * 100}% + ${growPx}px)` : `${box.height * 100}%`,
        transform: lift > 0 ? `translateY(${-lift}px)` : undefined,
        // 拖动时关掉 transform 过渡，避免位置追着 200ms 缓动走而抖动。
        transition: dragging ? "none" : undefined,
      }}
    >
      <span id={keyboardHintId} className="sr-only">
        {t("videoPlayer.captionKeyboardHint")}
      </span>
      <button
        type="button"
        aria-label={t("videoPlayer.captionMoveLabel", {
          left: Math.round(box.left * 100),
          top: Math.round(box.top * 100),
        })}
        aria-describedby={`${captionTextId} ${keyboardHintId}`}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight Home"
        onPointerDown={(event) => {
          setAdjusting(true);
          startMove(event);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setAdjusting(false);
            (event.currentTarget as HTMLButtonElement).blur();
            return;
          }
          handleMoveKeyDown(event);
        }}
        className="flex h-full w-full cursor-move items-end justify-center rounded border-0 bg-transparent px-2 pb-1 text-center leading-snug text-white shadow-[var(--shadow-pop)] ring-1 ring-transparent [text-shadow:0_1px_2px_rgba(0,0,0,0.9)] group-hover:ring-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
        style={{ fontSize }}
      >
        <span
          id={captionTextId}
          className="flex max-w-full flex-col items-center rounded-lg bg-[rgb(14_16_18/0.68)] px-3.5 py-1 backdrop-blur-md backdrop-saturate-150 [box-shadow:inset_0_0.5px_0_rgb(255_255_255/0.14),0_4px_12px_rgb(0_0_0/0.35)]"
        >
          <span className="max-w-full truncate whitespace-nowrap">
            <CaptionText text={primary} />
          </span>
          {showTranslation && mode === "bilingual" && (
            // 双语：原文在上，译文在下、略小略淡。
            <span
              data-caption-translation=""
              className="mt-0.5 max-w-full truncate whitespace-nowrap text-[0.82em] opacity-90"
            >
              {singleLineTranslation}
            </span>
          )}
        </span>
      </button>
      {(Object.keys(CORNER_CLASS) as Corner[]).map((corner) => (
        <button
          key={corner}
          type="button"
          tabIndex={adjusting || dragging ? 0 : -1}
          aria-label={t("videoPlayer.captionResizeLabel", {
            corner: t(CORNER_LABEL_KEY[corner]),
            width: Math.round(box.width * 100),
            height: Math.round(box.height * 100),
          })}
          aria-describedby={keyboardHintId}
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight Home"
          onPointerDown={(event) => {
            setAdjusting(true);
            startResize(corner)(event);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setAdjusting(false);
              (event.currentTarget as HTMLButtonElement).blur();
              return;
            }
            handleResizeKeyDown(event, corner);
          }}
          className={`absolute h-3.5 w-3.5 rounded-full border border-white/80 bg-[var(--video-accent)] p-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${CORNER_CLASS[corner]}`}
        />
      ))}
    </div>
  );
}
