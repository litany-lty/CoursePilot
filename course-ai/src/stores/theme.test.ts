import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accentVars, resolveThemePref, useTheme } from "./theme";

// lib.dom 把 startViewTransition 的返回值定为 ViewTransition;测试替身只关心回调执行,
// 这里绕开原签名以便赋入/删除 vi.fn。
const vtDocument = document as unknown as { startViewTransition?: unknown };

function stubReducedMotion(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? matches : false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

function contrastRatio(a: string, b: string): number {
  const luminance = (value: string) => {
    const channels = [value.slice(1, 3), value.slice(3, 5), value.slice(5, 7)].map(
      (hex) => {
        const srgb = Number.parseInt(hex, 16) / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      },
    );
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const lighter = Math.max(luminance(a), luminance(b));
  const darker = Math.min(luminance(a), luminance(b));
  return (lighter + 0.05) / (darker + 0.05);
}

describe("fixed semantic CSS variables (v2 静场)", () => {
  it.each(["light", "dark"] as const)(
    "keeps primary action and active locator text readable in %s theme",
    (effective) => {
      const vars = accentVars(effective);
      const readingSurface = effective === "dark" ? "#20272b" : "#ffffff";
      const activeSurface = vars["--accent-weak"];

      expect(contrastRatio(vars["--on-accent"], vars["--accent"])).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars["--on-accent-press"], vars["--accent-press"]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(vars["--accent-text"], readingSurface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(vars["--accent-text"], activeSurface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(vars["--video-accent"], "#15191c")).toBeGreaterThanOrEqual(4.5);
      expect(vars["--color-primary-foreground"]).toBe(vars["--on-accent"]);
    },
  );
});

describe("theme default preference", () => {
  it("follows the system for new users and keeps explicit choices", () => {
    expect(resolveThemePref(null)).toBe("auto");
    expect(resolveThemePref("light")).toBe("light");
    expect(resolveThemePref("dark")).toBe("dark");
    expect(resolveThemePref("auto")).toBe("auto");
    // 未知/损坏的存量值不把用户钉死在浅色，回到跟随系统。
    expect(resolveThemePref("sepia")).toBe("auto");
  });
});

describe("theme store light/dark transition", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("theme-animating");
    useTheme.setState({ pref: "light", effective: "light" });
    stubReducedMotion(false);
  });

  afterEach(() => {
    delete vtDocument.startViewTransition;
    document.querySelectorAll("[data-theme-heavy]").forEach((el) => el.remove());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses a short view-transition crossfade when available", () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });
    vtDocument.startViewTransition = startViewTransition;

    useTheme.getState().toggle();

    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(useTheme.getState().effective).toBe("dark");
    expect(document.documentElement.classList.contains("theme-animating")).toBe(false);
  });

  it("falls back to the whole-tree transition class without view transitions", () => {
    vi.useFakeTimers();

    useTheme.getState().toggle();

    expect(useTheme.getState().effective).toBe("dark");
    expect(document.documentElement.classList.contains("theme-animating")).toBe(true);
    vi.advanceTimersByTime(300);
    expect(document.documentElement.classList.contains("theme-animating")).toBe(false);
  });

  it("switches instantly with no animation under prefers-reduced-motion", () => {
    stubReducedMotion(true);
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });
    vtDocument.startViewTransition = startViewTransition;

    useTheme.getState().toggle();

    expect(useTheme.getState().effective).toBe("dark");
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains("theme-animating")).toBe(false);
  });

  it("does not animate when the effective theme is unchanged", () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });
    vtDocument.startViewTransition = startViewTransition;

    useTheme.getState().setPref("auto");

    expect(useTheme.getState().effective).toBe("light");
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains("theme-animating")).toBe(false);
  });

  it("switches instantly when a visible heavy-DOM element is present", () => {
    // 文稿等大 DOM 在场时,任何动画(VT 双全屏快照/全树过渡)都会放大成本 —— 必须瞬切。
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });
    vtDocument.startViewTransition = startViewTransition;
    const heavy = document.createElement("div");
    heavy.setAttribute("data-theme-heavy", "");
    (heavy as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => true;
    document.body.appendChild(heavy);

    useTheme.getState().toggle();

    expect(useTheme.getState().effective).toBe("dark");
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains("theme-animating")).toBe(false);
  });

  it("keeps the fade when the heavy-DOM element is hidden", () => {
    // TabsPanel 非活动 tab 用 display:none 隐藏,checkVisibility 为 false → 不算在场。
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });
    vtDocument.startViewTransition = startViewTransition;
    const heavy = document.createElement("div");
    heavy.setAttribute("data-theme-heavy", "");
    (heavy as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => false;
    document.body.appendChild(heavy);

    useTheme.getState().toggle();

    expect(useTheme.getState().effective).toBe("dark");
    expect(startViewTransition).toHaveBeenCalledTimes(1);
  });
});
