import { create } from "zustand";
import { ATTENTION_MODES, type AttentionMode } from "@/lib/attention";

const MODE_KEY = "quick-learning-attention-mode";
const SAVED_KEY = "quick-learning-attention-saved-ms";

function readMode(): AttentionMode {
  if (typeof window === "undefined") return "standard";
  try {
    const value = window.localStorage.getItem(MODE_KEY);
    return ATTENTION_MODES.includes(value as AttentionMode) ? (value as AttentionMode) : "standard";
  } catch {
    return "standard";
  }
}

function readSaved(): number {
  if (typeof window === "undefined") return 0;
  try {
    const value = Number(window.localStorage.getItem(SAVED_KEY));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function write(key: string, value: string) {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(key, value);
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
}

// 精确累计值放在模块里，store 只按整秒更新，避免播放时每 250ms 触发一次订阅者重渲染。
let exactSavedMs = readSaved();

interface AttentionPrefsState {
  /** 全局、持久：注意力模式（关 / 标准 / 激进）。 */
  mode: AttentionMode;
  /** 累计为用户省下的时间（毫秒，按整秒更新）。重点放慢会把它往回扣，所以是净值。 */
  savedMs: number;
  setMode: (mode: AttentionMode) => void;
  /** 记一笔省下（或多花）的时间。 */
  addSavedMs: (deltaMs: number) => void;
  resetSaved: () => void;
}

export const useAttentionPrefs = create<AttentionPrefsState>((set, get) => ({
  mode: readMode(),
  savedMs: Math.floor(exactSavedMs / 1000) * 1000,
  setMode: (mode) => {
    write(MODE_KEY, mode);
    set({ mode });
  },
  addSavedMs: (deltaMs) => {
    if (!Number.isFinite(deltaMs) || deltaMs === 0) return;
    exactSavedMs = Math.max(0, exactSavedMs + deltaMs);
    const rounded = Math.floor(exactSavedMs / 1000) * 1000;
    if (rounded !== get().savedMs) {
      write(SAVED_KEY, String(Math.round(exactSavedMs)));
      set({ savedMs: rounded });
    }
  },
  resetSaved: () => {
    exactSavedMs = 0;
    write(SAVED_KEY, "0");
    set({ savedMs: 0 });
  },
}));
