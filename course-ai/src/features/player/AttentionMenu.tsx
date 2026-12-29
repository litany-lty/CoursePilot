import { Check } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ATTENTION_MODES,
  formatSavedDuration,
  type AttentionEstimate,
  type AttentionMode,
  type AttentionSummary,
} from "@/lib/attention";
import { formatMs } from "@/lib/time";
import { useAttentionPrefs } from "@/stores/attentionPrefs";
import { keyLabel, useShortcuts } from "@/stores/shortcuts";

/** 播放器把注意力相关的状态和动作打包传给控制栏。 */
export type AttentionControl = {
  mode: AttentionMode;
  onModeChange: (mode: AttentionMode) => void;
  /** 当前模式下的估算。 */
  estimate: AttentionEstimate;
  /** 标准模式下能省多少：模式关着时用来告诉用户「打开能省多少」。 */
  standardSavedMs: number;
  summary: AttentionSummary;
  /** 有手动调整时才给：清掉这节课所有手动标注。 */
  onClearOverrides?: () => void;
};

const MODE_LABEL: Record<AttentionMode, string> = {
  off: "attention.modeOff",
  standard: "attention.modeStandard",
  aggressive: "attention.modeAggressive",
};
const MODE_HINT: Record<AttentionMode, string> = {
  off: "attention.modeOffHint",
  standard: "attention.modeStandardHint",
  aggressive: "attention.modeAggressiveHint",
};

/** 省时超过 1 分钟才在按钮上露出来，否则只是噪音。 */
const BUTTON_SAVING_THRESHOLD_MS = 60_000;

/**
 * 控制栏上的「专注」按钮和菜单：切换 关 / 标准 / 激进，
 * 看这节课预计省多少、有几段重点和可略、累计省了多少，清除手动调整。
 */
export function AttentionMenu({
  attention,
  buttonClassName,
  activeClassName,
  showSavingOnButton,
}: {
  attention: AttentionControl;
  buttonClassName: string;
  activeClassName: string;
  /** 控制栏宽度够时，按钮上直接显示「省 N 分」。 */
  showSavingOnButton: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const totalSavedMs = useAttentionPrefs((s) => s.savedMs);
  const bindings = useShortcuts((s) => s.bindings);
  const { mode, estimate, summary } = attention;

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-attention-menu]")) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])'),
    );
    const index = items.findIndex((item) => item === document.activeElement);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowDown":
        next = index < 0 ? 0 : (index + 1) % items.length;
        break;
      case "ArrowUp":
        next = index <= 0 ? items.length - 1 : index - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case "Tab":
        setOpen(false);
        return;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  const savedOnButton =
    showSavingOnButton && mode !== "off" && estimate.savedMs >= BUTTON_SAVING_THRESHOLD_MS
      ? t("attention.buttonSaving", { minutes: Math.round(estimate.savedMs / 60_000) })
      : "";
  const buttonState =
    mode === "off"
      ? t("attention.buttonOff")
      : mode === "aggressive"
        ? t("attention.buttonAggressive")
        : "";
  const hasZones = summary.keyCount + summary.fillerCount > 0;

  return (
    <div className="relative" data-attention-menu>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("attention.buttonAria", { mode: t(MODE_LABEL[mode]) })}
        title={t(MODE_HINT[mode])}
        className={`${buttonClassName} ${mode !== "off" ? activeClassName : ""}`}
        onClick={() => setOpen((value) => !value)}
      >
        {t("attention.button")}
        {buttonState}
        {savedOnButton}
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t("attention.menuTitle")}
          onKeyDown={handleKeyDown}
          className="absolute bottom-full left-1/2 z-30 mb-2 w-64 -translate-x-1/2 overflow-hidden rounded-md bg-[var(--surface-panel)] py-1.5 text-left shadow-[var(--shadow-pop)] ring-1 ring-[var(--border-subtle)]"
        >
          <div role="presentation" className="px-3 pb-1 pt-0.5 ca-t-2xs font-semibold text-[var(--text-faint)]">
            {t("attention.menuTitle")}
          </div>
          {ATTENTION_MODES.map((item) => (
            <button
              key={item}
              type="button"
              role="menuitemradio"
              aria-checked={mode === item}
              tabIndex={-1}
              className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-[var(--surface-card-hover)] focus-visible:bg-[var(--surface-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
              onClick={() => {
                attention.onModeChange(item);
                close();
              }}
            >
              <span className="mt-0.5 flex w-3.5 flex-none justify-center text-[var(--video-accent)]">
                {mode === item && <Check className="h-3.5 w-3.5" />}
              </span>
              <span className="min-w-0">
                <span
                  className={`block text-sm font-medium ${
                    mode === item ? "text-[var(--video-accent)]" : "text-[var(--text-strong)]"
                  }`}
                >
                  {t(MODE_LABEL[item])}
                </span>
                <span className="block ca-t-2xs leading-snug text-[var(--text-muted)]">{t(MODE_HINT[item])}</span>
              </span>
            </button>
          ))}
          <div role="separator" className="my-1 h-px bg-[var(--border-subtle)]" />
          <div role="presentation" className="space-y-0.5 px-3 py-1 ca-t-2xs leading-snug text-[var(--text-muted)]">
            {!hasZones ? (
              <p>{t("attention.noZones")}</p>
            ) : (
              <>
                <p className="text-[var(--text-normal)]">
                  {mode === "off"
                    ? t("attention.estimateOff", {
                        saved: formatSavedDuration(Math.max(0, attention.standardSavedMs), t),
                      })
                    : estimate.savedMs >= 1_000
                      ? t("attention.estimate", {
                          from: formatMs(estimate.baseMs),
                          to: formatMs(estimate.attentionMs),
                          saved: formatSavedDuration(estimate.savedMs, t),
                        })
                      : t("attention.estimateNone")}
                </p>
                <p>
                  {t("attention.summary", {
                    key: summary.keyCount,
                    filler: formatSavedDuration(summary.fillerMs, t),
                  })}
                </p>
              </>
            )}
            {totalSavedMs >= 1_000 && (
              <p>{t("attention.totalSaved", { duration: formatSavedDuration(totalSavedMs, t) })}</p>
            )}
            <p className="text-[var(--text-faint)]">
              {t("attention.shortcutsHint", {
                skip: keyLabel(bindings.skipZone, t),
                key: keyLabel(bindings.markKey, t),
                filler: keyLabel(bindings.markFiller, t),
              })}
            </p>
          </div>
          {attention.onClearOverrides && summary.userCount > 0 && (
            <>
              <div role="separator" className="my-1 h-px bg-[var(--border-subtle)]" />
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="flex w-full px-3 py-1.5 text-left text-sm text-[var(--text-strong)] hover:bg-[var(--surface-card-hover)] focus-visible:bg-[var(--surface-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                onClick={() => {
                  attention.onClearOverrides?.();
                  close();
                }}
              >
                {t("attention.clearOverrides", { count: summary.userCount })}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
