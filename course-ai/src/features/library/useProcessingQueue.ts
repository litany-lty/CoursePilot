import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { queries } from "@/lib/queries";
import { canPreprocess, preprocessingSummary } from "@/lib/videoActions";
import { humanizeError } from "@/lib/errors";
import { currentStage, isSkippedStage, overallProgress } from "@/lib/pipelineProgress";
import type { Video } from "@/lib/types";
import { useJobs, type JobUpdate } from "@/stores/jobs";

export type JobLoadState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; error: unknown };

/**
 * 处理队列：排队/处理中的视频、各视频流水线任务的加载状态与进度估算，以及开始、
 * 取消、重试、移出等操作。后端各阶段完成时顺带刷新对应面板的缓存。
 *
 * 在 Home 实例化一次，队列页、课程库卡片与 rail 徽标共用同一份状态。
 */
export function useProcessingQueue({
  queueOpen,
  selectedCourseId,
}: {
  /** 队列页可见时才每 2 秒重绘一次，让识别阶段的估算进度往前爬。 */
  queueOpen: boolean;
  /** AI 产物完成时刷新当前课程的视频列表（has_* 标记）。 */
  selectedCourseId: string | null;
}) {
  const queryClient = useQueryClient();
  const jobsByVideo = useJobs((s) => s.byVideo);
  const setJob = useJobs((s) => s.setOne);
  const resetJobs = useJobs((s) => s.resetVideo);
  const generatedAfterAsr = useRef<Set<string>>(new Set());
  const [queueTick, setQueueTick] = useState(0);
  const [queuedVideos, setQueuedVideos] = useState<Video[]>([]);
  // 队列卡片的 jobs 是独立 IPC 请求；没有这层状态时，失败会落成「没有阶段」并显示等待中。
  const [jobLoadStateByVideo, setJobLoadStateByVideo] = useState<
    Record<string, JobLoadState>
  >({});
  const jobRequestRef = useRef<Record<string, number>>({});
  const requestedJobIdsRef = useRef<Set<string>>(new Set());
  // 用户刚取消的视频。后台如果还没把状态写完，不要把它立刻加回队列，否则卡片会一闪一闪。
  const suppressedRef = useRef<Set<string>>(new Set());
  const admittingRef = useRef<Set<string>>(new Set());
  const courseAdmissionRef = useRef<Set<string>>(new Set());
  const [lastEnqueued, setLastEnqueued] = useState<{ courseId: string; count: number } | null>(null);
  const [requestError, setRequestError] = useState<unknown>(null);
  const terminalStatesRef = useRef<Record<string, string>>({});

  const {
    data: activeProcessingData,
    dataUpdatedAt: activeProcessingUpdatedAt,
    isSuccess: activeProcessingSuccess,
    isError: activeProcessingError,
    error: activeProcessingErrorObj,
    isLoading: activeProcessingLoading,
    refetch: refetchActiveProcessing,
  } = useQuery({
    queryKey: qk.processingVideos(),
    queryFn: ipc.pipeline.active,
  });
  const activeProcessingVideos = useMemo(
    () => activeProcessingData ?? [],
    [activeProcessingData],
  );

  const loadJobsForVideo = useCallback(
    (videoId: string) => {
      const requestId = (jobRequestRef.current[videoId] ?? 0) + 1;
      const requestStartedAt = Date.now();
      jobRequestRef.current[videoId] = requestId;
      setJobLoadStateByVideo((states) => ({
        ...states,
        [videoId]: { status: "loading" },
      }));
      void ipc.pipeline
        .jobs(videoId)
        .then((rows) => {
          if (jobRequestRef.current[videoId] !== requestId) return;
          const currentByStage = useJobs.getState().byVideo[videoId] ?? {};
          rows.forEach((job) => {
            const prev = currentByStage[job.stage];
            if (
              prev &&
              prev.updatedAt &&
              prev.updatedAt >= requestStartedAt &&
              (prev.status === "running" || prev.status === "done") &&
              job.status === "pending"
            ) {
              return;
            }
            setJob({
              video_id: job.video_id,
              job_id: job.id,
              stage: job.stage,
              status: job.status,
              progress: job.progress,
              message: job.message,
            });
          });
          setJobLoadStateByVideo((states) => ({
            ...states,
            [videoId]: { status: "ready" },
          }));
        })
        .catch((error: unknown) => {
          if (jobRequestRef.current[videoId] !== requestId) return;
          setJobLoadStateByVideo((states) => ({
            ...states,
            [videoId]: { status: "error", error },
          }));
        });
    },
    [setJob],
  );

  const retryJobsForVideo = useCallback(
    (videoId: string) => {
      requestedJobIdsRef.current.add(videoId);
      loadJobsForVideo(videoId);
    },
    [loadJobsForVideo],
  );

  const retryActiveProcessing = useCallback(async () => {
    // active 查询重试时同步清掉 jobs 的去重标记，否则同一批视频会继续显示旧错误。
    for (const video of activeProcessingVideos) {
      requestedJobIdsRef.current.delete(video.id);
    }
    const result = await refetchActiveProcessing();
    for (const video of result.data ?? activeProcessingVideos) {
      requestedJobIdsRef.current.add(video.id);
      loadJobsForVideo(video.id);
    }
  }, [activeProcessingVideos, loadJobsForVideo, refetchActiveProcessing]);

  useEffect(() => {
    if (!activeProcessingSuccess) return;
    const activeIds = new Set(activeProcessingVideos.map((video) => video.id));
    setQueuedVideos((items) => {
      const liveJobs = useJobs.getState().byVideo;
      const retained = items.filter((video) => {
        const stages = Object.values(liveJobs[video.id] ?? {});
        const isPaused = stages.some(
          (job) => job.status === "canceled" && job.message?.trim() === "已暂停",
        );
        const finished =
          !isPaused &&
          stages.length > 0 &&
          stages.every((job) => job.status === "done" || job.status === "canceled");
        return (
          activeIds.has(video.id) ||
          admittingRef.current.has(video.id) ||
          isPaused ||
          !finished
        );
      });
      const known = new Set(retained.map((item) => item.id));
      const recovered = activeProcessingVideos.filter(
        (video) => !known.has(video.id) && !suppressedRef.current.has(video.id),
      );
      if (retained.length === items.length && recovered.length === 0) return items;
      return [...recovered, ...retained];
    });
  }, [activeProcessingSuccess, activeProcessingVideos, activeProcessingUpdatedAt]);

  useEffect(() => {
    const unlistenFinished = Promise.resolve(
      listen<string>("pipeline:finished", (event) => {
        void refetchActiveProcessing();
        if (event?.payload) {
          void queryClient.invalidateQueries({ queryKey: qk.playbackMarks(event.payload) });
          void queryClient.invalidateQueries({ queryKey: qk.transcriptReview(event.payload) });
        }
      }),
    ).catch(() => undefined);
    const unlistenMarks = Promise.resolve(
      listen<string>("playback-marks:updated", (event) => {
        if (event?.payload) {
          void queryClient.invalidateQueries({ queryKey: qk.playbackMarks(event.payload) });
        }
      }),
    ).catch(() => undefined);
    return () => {
      void unlistenFinished.then((stop) => stop?.());
      void unlistenMarks.then((stop) => stop?.());
    };
  }, [queryClient, refetchActiveProcessing]);

  useEffect(() => {
    const processing = new Map<string, Video>();
    [
      ...(activeProcessingSuccess ? activeProcessingVideos : []),
      ...queuedVideos,
    ].forEach((video) =>
      processing.set(video.id, video),
    );
    for (const video of processing.values()) {
      if (requestedJobIdsRef.current.has(video.id)) continue;
      requestedJobIdsRef.current.add(video.id);
      loadJobsForVideo(video.id);
    }
    for (const videoId of [...requestedJobIdsRef.current]) {
      if (!processing.has(videoId)) {
        requestedJobIdsRef.current.delete(videoId);
        delete jobRequestRef.current[videoId];
        setJobLoadStateByVideo((states) => {
          if (!(videoId in states)) return states;
          const next = { ...states };
          delete next[videoId];
          return next;
        });
      }
    }
  }, [activeProcessingSuccess, activeProcessingVideos, loadJobsForVideo, queuedVideos]);

  // 课件抽取、文字识别、章节、摘要、笔记、出题、脑图全部由后端流水线作为可见任务
  // 自动续跑（见 pipeline::run_all / run_ai_followups），用户无需手动点「生成」。
  // 这里只负责在各任务完成时刷新对应面板。
  //
  // 这里**不能**再自己调一次课件抽取：课件抽取已经是后端流水线的一步，前端再补一次
  // 就是整段视频解码两遍；而且写课件页是「先清空该视频的所有页再重写」，第二遍会把
  // 第一遍连同已经认出来的页面文字一起抹掉。
  useEffect(() => {
    // 注意：以 jobsByVideo 为遍历源，而非 queuedVideoIds——这样视频处理完成
    // 出队后，后端续跑的 AI 任务完成时仍能刷新对应面板。
    Object.keys(jobsByVideo).forEach((videoId) => {
      const jobs = jobsByVideo[videoId];
      if (!jobs) return;
      let changed = false;
      for (const job of Object.values(jobs)) {
        if (!["done", "failed", "canceled"].includes(job.status)) continue;
        const key = `${videoId}:${job.stage}`;
        // 只按终态去重：同一阶段重复上报 done/failed 时，message 可能变化，
        // 但视频列表状态不会因此改变，不应再触发一次整表刷新。
        const signature = job.status;
        if (terminalStatesRef.current[key] !== signature) {
          terminalStatesRef.current[key] = signature;
          changed = true;
        }
      }
      if (changed) {
        void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
        void queryClient.invalidateQueries({ queryKey: qk.courseOverview() });
        if (Object.values(jobs).every((job) => !["running", "pending"].includes(job.status))) {
          void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
        }
      }
      // 空讲稿在非活跃任务下停止轮询；ASR 进入 done 时主动触发一次讲稿与播放标记刷新。
      const asrKey = `${videoId}:asr`;
      if (jobs.asr?.status === "done" && !generatedAfterAsr.current.has(asrKey)) {
        generatedAfterAsr.current.add(asrKey);
        void queryClient.invalidateQueries({ queryKey: qk.transcripts(videoId) });
        void queryClient.invalidateQueries({ queryKey: qk.transcriptReview(videoId) });
        void queryClient.invalidateQueries({ queryKey: qk.playbackMarks(videoId) });
      }
      for (const stage of ["slides", "slides_ocr"] as const) {
        const key = `${videoId}:${stage}`;
        if (jobs[stage]?.status === "done" && !generatedAfterAsr.current.has(key)) {
          generatedAfterAsr.current.add(key);
          queryClient.invalidateQueries({ queryKey: qk.slides(videoId) });
          // OCR 只补页面文字，不改变换页时间；只在 slides 真正重提取后重规划跳停顿。
          if (stage === "slides") {
            queryClient.invalidateQueries({ queryKey: qk.silenceSkips(videoId) });
          }
        }
      }
      // 后端各 AI 任务完成 → 刷新对应面板（各刷一次）；章节或摘要完成时同步刷新播放重点标记。
      for (const stage of ["chapters", "summary", "notes", "quiz", "mindmap"] as const) {
        const key = `${videoId}:${stage}`;
        if (jobs[stage]?.status === "done" && !generatedAfterAsr.current.has(key)) {
          generatedAfterAsr.current.add(key);
          queryClient.invalidateQueries({ queryKey: qk.artifact(stage, videoId) });
          queryClient.invalidateQueries({ queryKey: qk.videos.list(selectedCourseId) });
          if (stage === "chapters" || stage === "summary") {
            void queryClient.invalidateQueries({ queryKey: qk.playbackMarks(videoId) });
          }
        }
      }
    });
  }, [jobsByVideo, queryClient, selectedCourseId]);

  useEffect(() => {
    if (!queueOpen || queuedVideos.length === 0) return;
    const timer = window.setInterval(() => {
      setQueueTick((tick) => tick + 1);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [queueOpen, queuedVideos.length]);

  function prepareAdmission(video: Video) {
    const videoId = video.id;
    if (admittingRef.current.has(videoId)) return false;
    const live = useJobs.getState().byVideo[videoId] ?? {};
    // 合成占位（start-<id>）只用于让界面立刻有「排队中」反馈；真实任务失败后它可能
    // 永远停在 pending。只要没有真实阶段仍在跑，就不该阻止用户重试。
    const syntheticId = `start-${videoId}`;
    const hasInterruptedStage = Object.values(live).some(
      (job) =>
        job.status === "failed" ||
        (job.status === "canceled" &&
          (job.message === "已取消" || job.message === "已暂停" || !job.message)),
    );
    const activeRealJob =
      !hasInterruptedStage &&
      Object.values(live).some(
        (job) =>
          (job.status === "running" || job.status === "pending") &&
          job.job_id !== syntheticId,
      );
    if (queuedVideos.some((item) => item.id === videoId) && activeRealJob) return false;
    admittingRef.current.add(videoId);
    suppressedRef.current.delete(videoId);
    requestedJobIdsRef.current.add(videoId);
    jobRequestRef.current[videoId] = (jobRequestRef.current[videoId] ?? 0) + 1;
    setRequestError(null);
    for (const key of [...generatedAfterAsr.current]) {
      if (key === videoId || key.startsWith(`${videoId}:`)) generatedAfterAsr.current.delete(key);
    }
    if (Object.keys(live).length === 0) {
      setJob({ video_id: videoId, job_id: `start-${videoId}`, stage: "audio", status: "pending", progress: 0, message: null });
    } else {
      for (const job of Object.values(live)) {
        if (job.status !== "done") setJob({ ...job, status: "pending", progress: 0, message: null });
      }
    }
    if (dismissProcessing.variables === videoId) dismissProcessing.reset();
    return true;
  }

  function admissionFailed(videoId: string, error: unknown) {
    setRequestError(error);
    const stages = Object.values(useJobs.getState().byVideo[videoId] ?? {});
    // 别把错误记在「跳过」的那一步上：它没欠活（自带字幕不用抽音轨、没课件页…），
    // 真正卡住的是别的阶段，标错了会让人对着一个不存在的失败去排查。
    const job =
      stages.find((item) => item.status === "running" || item.status === "pending") ??
      stages.find((item) => item.status === "failed") ??
      stages.find((item) => item.status !== "done" && !isSkippedStage(item));
    setJob({ video_id: videoId, job_id: job?.job_id ?? `start-${videoId}`, stage: job?.stage ?? "audio", status: "failed", progress: 0, message: humanizeError(error) });
  }

  function startProcessing(video: Video) {
    if (!prepareAdmission(video)) return;
    setQueuedVideos((items) => [...items.filter((item) => item.id !== video.id), video]);
    setLastEnqueued({ courseId: video.course_id, count: 1 });
    void ipc.pipeline.process(video.id)
      .then(() => {
        loadJobsForVideo(video.id);
        void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
        void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
      })
      .catch((error: unknown) => admissionFailed(video.id, error))
      .finally(() => admittingRef.current.delete(video.id));
  }

  function startProcessingMany(videos: Video[]) {
    const targets = videos.filter(prepareAdmission);
    if (targets.length === 0) return;
    setQueuedVideos((items) => {
      const ids = new Set(targets.map((video) => video.id));
      return [...items.filter((video) => !ids.has(video.id)), ...targets];
    });
    setLastEnqueued({ courseId: targets[0].course_id, count: targets.length });
    void ipc.pipeline.processMany(targets.map((video) => video.id))
      .then(() => {
        targets.forEach((video) => loadJobsForVideo(video.id));
        void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
        void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
      })
      .catch((error: unknown) => targets.forEach((video) => admissionFailed(video.id, error)))
      .finally(() => targets.forEach((video) => admittingRef.current.delete(video.id)));
  }

  async function startCourseProcessing(courseId: string) {
    if (courseAdmissionRef.current.has(courseId)) return;
    courseAdmissionRef.current.add(courseId);
    setRequestError(null);
    try {
      const videos = await queryClient.fetchQuery(queries.videos(courseId));
      const queuedIds = new Set(queuedVideos.map((video) => video.id));
      const live = useJobs.getState().byVideo;
      const targets = videos.filter((video) =>
        canPreprocess(preprocessingSummary(video, live[video.id], queuedIds.has(video.id))));
      if (targets.length === 0) setLastEnqueued({ courseId, count: 0 });
      else startProcessingMany(targets);
    } catch (error) {
      setRequestError(error);
    } finally {
      courseAdmissionRef.current.delete(courseId);
    }
  }

  const dismissProcessing = useMutation({
    mutationFn: (videoId: string) => ipc.pipeline.dismiss(videoId),
    onSuccess: (_data, videoId) => {
      setQueuedVideos((items) => items.filter((item) => item.id !== videoId));
      queryClient.setQueryData<Video[]>(["processing-videos"], (items) =>
        items?.filter((item) => item.id !== videoId),
      );
      resetJobs(videoId);
      void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
    },
  });

  function removeQueuedVideo(videoId: string) {
    if (dismissProcessing.isPending) return;
    dismissProcessing.mutate(videoId);
  }

  // 批量「全部取消」：逐个取消运行中/排队中的任务（各自失败互不影响）。
  function suppressQueuedVideo(videoId: string) {
    suppressedRef.current.add(videoId);
    setQueuedVideos((items) => items.filter((item) => item.id !== videoId));
    for (const job of Object.values(useJobs.getState().byVideo[videoId] ?? {})) {
      if (job.status === "pending" || job.status === "running") {
        setJob({ ...job, status: "canceled", progress: 0, message: "已取消" });
      }
    }
    queryClient.setQueryData<Video[]>(qk.processingVideos(), (items) =>
      items?.filter((item) => item.id !== videoId),
    );
  }

  async function cancelQueuedVideo(videoId: string) {
    setRequestError(null);
    try {
      await ipc.pipeline.cancel(videoId);
      suppressQueuedVideo(videoId);
      void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
    } catch (error) {
      setRequestError(error);
    }
  }

  async function cancelCourseProcessing(courseId: string) {
    const targets = queuedVideos.filter((video) => {
      if (video.course_id !== courseId) return false;
      const active = activeJobFor(video.id);
      return active?.status === "running" || active?.status === "pending"
        || (!active && video.processed_status === "processing");
    });
    await Promise.all(targets.map((video) => cancelQueuedVideo(video.id)));
  }

  async function cancelAllProcessing() {
    setRequestError(null);
    const ids = queuedVideos.map((video) => video.id);
    try {
      await ipc.pipeline.cancelAll();
      for (const id of ids) suppressQueuedVideo(id);
      void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
    } catch (error) {
      setRequestError(error);
    }
  }

  function markVideoPausedLocally(videoId: string) {
    suppressedRef.current.delete(videoId);
    const currentStages = Object.values(useJobs.getState().byVideo[videoId] ?? {});
    if (currentStages.length === 0) {
      setJob({
        video_id: videoId,
        job_id: `pause-${videoId}`,
        stage: "audio",
        status: "canceled",
        progress: 0,
        message: "已暂停",
      });
    } else {
      for (const job of currentStages) {
        if (job.status === "pending" || job.status === "running") {
          setJob({ ...job, status: "canceled", message: "已暂停" });
        }
      }
    }
  }

  async function pauseQueuedVideo(videoId: string) {
    setRequestError(null);
    try {
      if (typeof ipc.pipeline.pause === "function") {
        await ipc.pipeline.pause(videoId);
      } else {
        await ipc.pipeline.cancel(videoId);
      }
      markVideoPausedLocally(videoId);
      void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
    } catch (error) {
      setRequestError(error);
    }
  }

  async function pauseCourseProcessing(courseId: string) {
    const targets = queuedVideos.filter((video) => {
      if (video.course_id !== courseId) return false;
      const active = activeJobFor(video.id);
      return (
        active?.status === "running" ||
        active?.status === "pending" ||
        (!active && video.processed_status === "processing")
      );
    });
    await Promise.all(targets.map((video) => pauseQueuedVideo(video.id)));
  }

  async function pauseAllProcessing() {
    setRequestError(null);
    const targets = queuedVideos.filter((video) => {
      const active = activeJobFor(video.id);
      return (
        active?.status === "running" ||
        active?.status === "pending" ||
        (!active && video.processed_status === "processing")
      );
    });
    try {
      if (typeof ipc.pipeline.pauseAll === "function") {
        await ipc.pipeline.pauseAll();
      } else {
        await ipc.pipeline.cancelAll();
      }
      for (const video of targets) {
        markVideoPausedLocally(video.id);
      }
      void queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      void queryClient.invalidateQueries({ queryKey: qk.processingVideos() });
    } catch (error) {
      setRequestError(error);
    }
  }

  function resumeAllPausedProcessing() {
    const pausedVideos = queuedVideos.filter((video) => {
      const active = activeJobFor(video.id);
      return active?.status === "canceled" && active?.message?.trim() === "已暂停";
    });
    if (pausedVideos.length > 0) {
      startProcessingMany(pausedVideos);
    }
  }

  // 批量「全部重试」：逐个重新开始已失败的任务。
  function retryFailedAll() {
    for (const video of queuedVideos) {
      if (activeJobFor(video.id)?.status === "failed") startProcessing(video);
    }
  }

  /** 语音识别没有真进度可报的那一段（0.12–0.9），按时间往前爬一点，免得看着像死了。
   *  纠错阶段（0.9 起）有逐批的真进度，不需要也不应该被估计值盖住。 */
  function displayProgress(job: JobUpdate | undefined) {
    if (!job) return 0;
    let progress = job.progress;
    if (
      job.stage === "asr" &&
      job.status === "running" &&
      progress >= 0.12 &&
      progress < 0.9 &&
      job.updatedAt
    ) {
      const elapsedMs = Date.now() - job.updatedAt + queueTick * 0;
      const estimated = progress + elapsedMs / 600_000;
      progress = Math.min(0.88, Math.max(progress, estimated));
    }
    return Math.max(0, Math.min(1, progress));
  }

  function activeJobFor(videoId: string) {
    return currentStage(jobsByVideo[videoId] ?? {}) as JobUpdate | undefined;
  }

  /** 整条流水线的完成度：识别做完只是开头，后面还有课件与五个 AI 步骤。
   *  当前阶段自身的估计进度并进整体，好让识别那段也在动。 */
  function pipelineProgressFor(videoId: string) {
    const byStage = jobsByVideo[videoId] ?? {};
    const active = activeJobFor(videoId);
    if (!active || active.status !== "running") return overallProgress(byStage);
    const patched = {
      ...byStage,
      [active.stage]: { ...active, progress: displayProgress(active) },
    };
    return overallProgress(patched);
  }

  const forgetQueuedVideo = useCallback((videoId: string) => {
    setQueuedVideos((items) => items.filter((item) => item.id !== videoId));
  }, []);

  return {
    queuedVideos,
    lastEnqueued,
    requestError,
    startCourseProcessing,
    jobLoadStateByVideo,
    activeProcessingLoading,
    activeProcessingError,
    activeProcessingErrorObj,
    retryActiveProcessing,
    retryJobsForVideo,
    startProcessing,
    startProcessingMany,
    dismissProcessing,
    removeQueuedVideo,
    cancelAllProcessing,
    cancelCourseProcessing,
    cancelQueuedVideo,
    pauseAllProcessing,
    pauseCourseProcessing,
    pauseQueuedVideo,
    resumeAllPausedProcessing,
    retryFailedAll,
    activeJobFor,
    pipelineProgressFor,
    forgetQueuedVideo,
  };
}

export type ProcessingQueue = ReturnType<typeof useProcessingQueue>;
