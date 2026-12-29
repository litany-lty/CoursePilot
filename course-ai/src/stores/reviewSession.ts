import { create } from "zustand";
import type { DueCard } from "@/lib/ipc";

/** 复习会话临时离开时的快照：牌组、当前卡、已揭示状态与已选选项。
 *  已提交的评分不会进入快照——恢复时从同一张未评分卡继续，不重放评分。 */
export type PausedReview = {
  concept?: { courseId: string; conceptId: string; name: string };
  cards: DueCard[];
  index: number;
  revealed: boolean;
  selectedOptions: string[];
};

type ReviewSessionState = {
  paused: PausedReview | null;
  /** 播放器/课程页请求「返回复习」：仪表盘消费后自动重新打开会话。 */
  resumeRequested: boolean;
  pause: (snapshot: PausedReview) => void;
  requestResume: () => void;
  consumeResumeRequest: () => void;
  clear: () => void;
};

export const useReviewSession = create<ReviewSessionState>((set) => ({
  paused: null,
  resumeRequested: false,
  pause: (snapshot) => set({ paused: snapshot }),
  requestResume: () => set({ resumeRequested: true }),
  consumeResumeRequest: () => set({ resumeRequested: false }),
  clear: () => set({ paused: null, resumeRequested: false }),
}));
