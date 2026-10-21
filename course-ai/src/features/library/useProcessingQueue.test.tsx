import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Video } from "@/lib/types";
import { useJobs } from "@/stores/jobs";
import { useProcessingQueue } from "./useProcessingQueue";

const mocks = vi.hoisted(() => ({
  active: vi.fn(),
  jobs: vi.fn(),
  process: vi.fn(),
  processMany: vi.fn(),
  cancel: vi.fn(),
  pause: vi.fn(),
  listen: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    pipeline: {
      active: mocks.active,
      jobs: mocks.jobs,
      process: mocks.process,
      processMany: mocks.processMany,
      cancel: mocks.cancel,
      pause: mocks.pause,
    },
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

const video = { id: "v1", course_id: "c1", processed_status: "processing" } as Video;
const stages = ["crop", "audio", "asr", "slides", "slides_ocr", "chapters", "summary", "notes", "quiz", "mindmap"];
let finished: () => void;

function renderQueue() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useProcessingQueue({ queueOpen: true, selectedCourseId: "c1" }), { wrapper });
}

describe("processing queue lifecycle", () => {
  beforeEach(() => {
    useJobs.setState({ byVideo: {} });
    mocks.active.mockReset().mockResolvedValue([video]);
    mocks.jobs.mockReset().mockResolvedValue(stages.map((stage, index) => ({
      id: stage, video_id: video.id, stage,
      status: index < 4 ? "done" : "canceled", progress: index < 4 ? 1 : 0,
      message: index < 4 ? null : "已取消",
    })));
    mocks.process.mockReset().mockResolvedValue(undefined);
    mocks.processMany.mockReset().mockResolvedValue(undefined);
    mocks.cancel.mockReset().mockResolvedValue(undefined);
    mocks.pause.mockReset().mockResolvedValue(undefined);
    mocks.listen.mockReset().mockImplementation(async (event, callback) => {
      if (event === "pipeline:finished") finished = callback;
      return () => undefined;
    });
  });
  afterEach(() => vi.useRealTimers());

  it("keeps an active backend task mounted when its stage snapshot is still canceled", async () => {
    const { result } = renderQueue();
    await waitFor(() => expect(result.current.jobLoadStateByVideo.v1?.status).toBe("ready"));
    const item = result.current.queuedVideos[0];
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(result.current.queuedVideos).toEqual([item]);
    expect(mocks.jobs).toHaveBeenCalledTimes(1);
  });

  it("removes the finished task after backend confirmation and retains an AI failure", async () => {
    const { result } = renderQueue();
    await waitFor(() => expect(result.current.jobLoadStateByVideo.v1?.status).toBe("ready"));
    await act(async () => {
      useJobs.getState().setOne({ video_id: "v1", job_id: "chapters", stage: "chapters", status: "failed", progress: 0, message: "model failed" });
      finished();
    });
    expect(result.current.queuedVideos).toHaveLength(1);
    mocks.active.mockResolvedValue([]);
    await act(async () => {
      useJobs.getState().setOne({ video_id: "v1", job_id: "chapters", stage: "chapters", status: "done", progress: 1, message: null });
      finished();
    });
    await waitFor(() => expect(result.current.queuedVideos).toHaveLength(0));
  });

  it("pauses a running task without removing it from the queue and resumes cleanly", async () => {
    mocks.jobs.mockResolvedValue(
      stages.map((stage, index) => ({
        id: stage,
        video_id: video.id,
        stage,
        status: index < 2 ? "done" : index === 2 ? "running" : "pending",
        progress: index < 2 ? 1 : index === 2 ? 0.45 : 0,
        message: index === 2 ? "Whisper 识别 2/5 段" : null,
      })),
    );
    const { result } = renderQueue();
    await waitFor(() => expect(result.current.activeJobFor("v1")?.status).toBe("running"));

    mocks.active.mockResolvedValue([video]);
    await act(async () => {
      await result.current.pauseQueuedVideo("v1");
    });

    expect(mocks.pause).toHaveBeenCalledWith("v1");
    expect(result.current.queuedVideos).toHaveLength(1);
    expect(result.current.activeJobFor("v1")).toMatchObject({
      stage: "asr",
      status: "canceled",
      message: "已暂停",
    });

    mocks.jobs.mockResolvedValue(
      stages.map((stage, index) => ({
        id: stage,
        video_id: video.id,
        stage,
        status: index < 2 ? "done" : index === 2 ? "running" : "pending",
        progress: index < 2 ? 1 : index === 2 ? 0.45 : 0,
        message: index === 2 ? "正在准备处理" : null,
      })),
    );
    await act(async () => {
      result.current.startProcessing(video);
    });
    await waitFor(() => expect(mocks.process).toHaveBeenCalledWith("v1"));
    await waitFor(() => expect(result.current.activeJobFor("v1")?.status).toBe("running"));
  });

  it("does not stay stuck in waiting when stopped and immediately re-processed", async () => {
    const { result } = renderQueue();
    await waitFor(() => expect(result.current.jobLoadStateByVideo.v1?.status).toBe("ready"));

    mocks.active.mockResolvedValue([]);
    await act(async () => {
      await result.current.cancelQueuedVideo("v1");
    });
    expect(result.current.queuedVideos).toHaveLength(0);

    // 模拟重启处理时：后端实时事件先把 asr 推进到 running，而稍后返回的 jobs 快照不能把 running 倒退回 pending。
    mocks.process.mockImplementation(async () => {
      useJobs.getState().setOne({
        video_id: "v1",
        job_id: "asr",
        stage: "asr",
        status: "running",
        progress: 0.9,
        message: "正在 AI 纠正文稿",
      });
    });
    mocks.jobs.mockResolvedValue(
      stages.map((stage, index) => ({
        id: stage,
        video_id: video.id,
        stage,
        status: index < 2 ? "done" : "pending",
        progress: index < 2 ? 1 : 0,
        message: index === 2 ? "排队中，同时最多处理 2 个" : null,
      })),
    );

    await act(async () => {
      result.current.startProcessing(video);
    });
    await waitFor(() => expect(mocks.process).toHaveBeenCalledWith("v1"));
    expect(result.current.activeJobFor("v1")).toMatchObject({
      stage: "asr",
      status: "running",
      message: "正在 AI 纠正文稿",
    });
  });
});
