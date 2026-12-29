import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";

export interface JobUpdate {
  video_id: string;
  job_id: string;
  stage: string;
  status: "pending" | "running" | "done" | "failed" | "canceled";
  progress: number;
  message: string | null;
  updatedAt?: number;
}

interface State {
  byVideo: Record<string, Record<string, JobUpdate>>;
  setOne: (u: JobUpdate) => void;
  resetVideo: (videoId: string) => void;
}

export const useJobs = create<State>((set) => ({
  byVideo: {},
  setOne: (u) =>
    set((s) => {
      const videoJobs = s.byVideo[u.video_id];
      const prev = videoJobs?.[u.stage];
      if (
        prev &&
        u.status === "running" &&
        prev.status === "running" &&
        prev.job_id === u.job_id &&
        prev.message === u.message &&
        u.progress > 0.02 &&
        u.progress < 0.99 &&
        Math.abs(prev.progress - u.progress) < 0.01
      ) {
        return s;
      }
      return {
        byVideo: {
          ...s.byVideo,
          [u.video_id]: {
            ...(videoJobs || {}),
            [u.stage]: { ...u, updatedAt: Date.now() },
          },
        },
      };
    }),
  resetVideo: (id) =>
    set((s) => {
      if (!(id in s.byVideo)) return s;
      const copy = { ...s.byVideo };
      delete copy[id];
      return { byVideo: copy };
    }),
}));

let started = false;

export function startJobListener() {
  if (started) return;
  started = true;
  void listen<JobUpdate>("job:update", (event) => {
    useJobs.getState().setOne(event.payload);
  });
}
