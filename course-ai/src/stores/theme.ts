import { flushSync } from "react-dom";
import { create } from "zustand";

export type ThemePref = "light" | "dark" | "auto";
export type EffectiveTheme = "light" | "dark";

const THEME_KEY = "quick-learning-theme";

let themeAnimTimer: ReturnType<typeof setTimeout> | undefined;

/** 有可见的高成本内容(标了 data-theme-heavy,如视频或打开的文稿)在场时瞬切:任何动画方案在
 *  视频合成层或数千节点上都会放大成本(VT 双全屏快照 / 全树逐元素过渡)。轻场景才保留渐变。
 *  引擎无 checkVisibility 时按「存在即算」保守处理(宁可瞬切不冒卡顿风险)。 */
function hasVisibleHeavyDom(): boolean {
  for (const el of document.querySelectorAll<HTMLElement>("[data-theme-heavy]")) {
    if (typeof el.checkVisibility !== "function" || el.checkVisibility()) return true;
  }
  return false;
}

/** 应用明暗切换(mutate 里做真正的状态变更):
 *  1. reduce-motion:直接瞬切;
 *  2. 可见重 DOM(data-theme-heavy):直接切,避免 VT/全树过渡放大成本;
 *  3. View Transitions:短交叉淡化;
 *  4. 引擎不支持时:全树颜色过渡兜底。 */
function applyThemeChange(mutate: () => void): void {
  if (typeof document === "undefined") return mutate();
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return mutate();
  if (hasVisibleHeavyDom()) return mutate();
  if (typeof document.startViewTransition === "function") {
    // flushSync:让 React 在快照回调内同步提交 data-theme,否则新快照可能截到旧画面。
    document.startViewTransition(() => flushSync(mutate));
    return;
  }
  const root = document.documentElement;
  root.classList.add("theme-animating");
  if (themeAnimTimer) clearTimeout(themeAnimTimer);
  themeAnimTimer = setTimeout(() => root.classList.remove("theme-animating"), 240);
  mutate();
}

function systemDark(): boolean {
  return (
    typeof window !== "undefined" &&
    !!window.matchMedia?.("(prefers-color-scheme: dark)").matches
  );
}

function resolveEffective(pref: ThemePref): EffectiveTheme {
  if (pref === "auto") return systemDark() ? "dark" : "light";
  return pref;
}

/** 新用户与损坏的存量值都跟随系统；明确的亮/暗/自动选择原样保留。 */
export function resolveThemePref(value: string | null): ThemePref {
  return value === "light" || value === "dark" || value === "auto" ? value : "auto";
}

function readPref(): ThemePref {
  if (typeof window === "undefined") return "light";
  return resolveThemePref(window.localStorage.getItem(THEME_KEY));
}

/** v2「宣纸暖墨 · 浮光玻璃」固定语义色板：按浅/深色输出固定的主操作、阅读定位、进度轨道与状态前景令牌。
 *  旧版 localStorage 中的 quick-learning-accent / quick-learning-custom-accent 保留不删，但不再应用。 */
export function accentVars(effective: EffectiveTheme): Record<string, string> {
  if (effective === "dark") {
    return {
      "--accent": "#d8e6e2",
      "--accent-press": "#c3d7d1",
      "--on-accent": "#162a2c",
      "--on-accent-press": "#102022",
      "--accent-text": "#aecfbf",
      "--video-accent": "#a8cfc6",
      "--on-status-ok": "#122119",
      "--on-status-err": "#261413",
      "--accent-weak": "#233834",
      "--accent-weak-2": "#2d4742",
      "--color-primary": "#d8e6e2",
      "--color-primary-foreground": "#162a2c",
    };
  }
  return {
    "--accent": "#1f3a3d",
    "--accent-press": "#162b2e",
    "--on-accent": "#ffffff",
    "--on-accent-press": "#ffffff",
    "--accent-text": "#28524c",
    "--video-accent": "#a8cfc6",
    "--on-status-ok": "#ffffff",
    "--on-status-err": "#ffffff",
    "--accent-weak": "#e6efea",
    "--accent-weak-2": "#d4e5dc",
    "--color-primary": "#1f3a3d",
    "--color-primary-foreground": "#ffffff",
  };
}

interface ThemeState {
  pref: ThemePref;
  /** 实际生效的明暗（auto 解析后的结果），渲染到 .ca-app 的 data-theme。 */
  effective: EffectiveTheme;
  setPref: (pref: ThemePref) => void;
  /** 快捷在浅/深之间切换。 */
  toggle: () => void;
  /** 从 localStorage 重新读取并应用（应用启动 / Home 挂载时各调一次）。 */
  sync: () => void;
}

export const useTheme = create<ThemeState>((set, get) => ({
  pref: readPref(),
  effective: resolveEffective(readPref()),
  setPref: (pref) => {
    if (typeof window !== "undefined") window.localStorage.setItem(THEME_KEY, pref);
    const next = resolveEffective(pref);
    // 实际明暗变了才播放过渡（如 light→auto 但系统也是 light，则无需动画）。
    if (next !== get().effective) applyThemeChange(() => set({ pref, effective: next }));
    else set({ pref, effective: next });
  },
  toggle: () => {
    get().setPref(get().effective === "light" ? "dark" : "light");
  },
  sync: () => {
    const pref = readPref();
    set({
      pref,
      effective: resolveEffective(pref),
    });
  },
}));

// 跟随系统：仅在 pref=auto 时，系统明暗变化要实时反映到界面。
if (typeof window !== "undefined" && window.matchMedia) {
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener?.("change", () => {
      if (useTheme.getState().pref !== "auto") return;
      const next = resolveEffective("auto");
      if (next === useTheme.getState().effective) return;
      applyThemeChange(() => useTheme.setState({ effective: next }));
    });
}
