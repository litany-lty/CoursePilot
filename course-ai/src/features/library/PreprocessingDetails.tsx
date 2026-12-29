import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronLeft, Loader2, RotateCw, X } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { ipc } from "@/lib/ipc";
import { orderedStages, stageMessage } from "@/lib/pipelineProgress";
import {
  canPreprocess,
  preprocessingActionKey,
  preprocessingStatusKey,
  preprocessingSummary,
} from "@/lib/videoActions";
import { displayTitle } from "@/lib/videoTitle";
import type { Video, VideoListItem } from "@/lib/types";
import { useJobs } from "@/stores/jobs";
import type { ProcessingQueue } from "./useProcessingQueue";

type InspectableVideo = Video & Partial<VideoListItem>;

export function PreprocessingDetails({
  title,
  videos,
  initialVideoId,
  queue,
  onClose,
  onOpenVideo,
}: {
  title: string;
  videos: InspectableVideo[];
  initialVideoId?: string;
  queue: ProcessingQueue;
  onClose: () => void;
  onOpenVideo: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState(initialVideoId);
  const [rerunningStages, setRerunningStages] = useState<Record<string, boolean>>({});
  const [stageError, setStageError] = useState<unknown>(null);
  const jobsByVideo = useJobs((state) => state.byVideo);
  const setJob = useJobs((state) => state.setOne);
  const selected = videos.find((video) => video.id === selectedId);

  const handleRerunStage = async (stage: string) => {
    if (!selected || rerunningStages[stage]) return;
    setStageError(null);
    setRerunningStages((prev) => ({ ...prev, [stage]: true }));
    const prevJob = useJobs.getState().byVideo[selected.id]?.[stage];
    setJob({
      job_id: prevJob?.job_id ?? `${selected.id}:${stage}`,
      video_id: selected.id,
      stage,
      status: "running",
      progress: 0.01,
      message: "正在准备处理",
    });
    try {
      await ipc.pipeline.rerunStage(selected.id, stage);
    } catch (error) {
      setStageError(error);
    } finally {
      setRerunningStages((prev) => {
        const next = { ...prev };
        delete next[stage];
        return next;
      });
      await jobs.refetch();
    }
  };
  // 课程概览只用列表汇总，进入某节的详情时才读这一节的阶段记录。
  const jobs = useQuery({
    queryKey: ["preprocessing-jobs", selectedId],
    queryFn: async () => {
      const rows = await ipc.pipeline.jobs(selectedId!);
      const currentByStage = useJobs.getState().byVideo[selectedId!] ?? {};
      rows.forEach((job) => {
        const existing = currentByStage[job.stage];
        if (
          existing &&
          existing.status === "running" &&
          job.status === "running" &&
          existing.progress >= job.progress &&
          existing.message
        ) {
          return;
        }
        setJob({ ...job, job_id: job.id });
      });
      return rows;
    },
    enabled: !!selectedId,
    staleTime: 0,
  });
  const summaryFor = (video: InspectableVideo) => preprocessingSummary(
    video,
    jobsByVideo[video.id],
    queue.queuedVideos.some((item) => item.id === video.id),
  );
  const labelFor = (video: InspectableVideo) => {
    const summary = summaryFor(video);
    return t(preprocessingStatusKey(summary), {
      stage: summary.stage
        ? stageMessage({ stage: summary.stage, status: "pending", progress: 0 }, t)
        : "",
    });
  };
  const summary = selected ? summaryFor(selected) : null;
  const waiting = summary?.status === "queued";
  const running = summary?.status === "running";
  const stages = selected ? orderedStages(jobsByVideo[selected.id] ?? {}) : [];

  return (
    <Modal
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t("home.preprocessDetails")}
      description={selected ? displayTitle(selected.title) : title}
      size="lg"
      headerAction={
        <button
          type="button"
          className="ca-touch-44 rounded-md p-2"
          aria-label={t("home.closePreprocessDetails")}
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </button>
      }
    >
      {selected && !initialVideoId && (
        <Button variant="ghost" size="sm" className="mt-3 ca-touch-44" onClick={() => setSelectedId(undefined)}>
          <ChevronLeft className="h-4 w-4" />
          {t("home.backToPreprocessCourse")}
        </Button>
      )}
      {!selected ? (
        <div className="mt-4 divide-y divide-[var(--border-subtle)]">
          {videos.map((video) => (
            <button
              key={video.id}
              type="button"
              className="ca-touch-44 flex w-full flex-col gap-1 py-3 text-left"
              onClick={() => setSelectedId(video.id)}
            >
              <span className="line-clamp-2 text-sm text-[var(--text-strong)]">{displayTitle(video.title)}</span>
              <span className="text-xs text-[var(--text-muted)]">{labelFor(video)}</span>
            </button>
          ))}
        </div>
      ) : (
        <>
          <p className="mt-4 text-sm" role="status">{labelFor(selected)}</p>
          {jobs.isError && <ErrorNote className="mt-3" error={jobs.error} onRetry={() => void jobs.refetch()} />}
          {jobs.isPending && (
            <p className="mt-3 flex items-center gap-2 text-sm">
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              {t("home.queueJobsLoading")}
            </p>
          )}
          <ul className="mt-3 divide-y divide-[var(--border-subtle)]">
            {stages.map((job) => {
              const stageLabel = stageMessage({ ...job, message: null }, t);
              const isRerunning = Boolean(rerunningStages[job.stage]);
              return (
                <li key={job.stage} className="py-2">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span>{stageLabel}</span>
                    <div className="flex items-center gap-1.5">
                      {job.status === "done" && (
                        <button
                          type="button"
                          disabled={isRerunning}
                          title={t("home.preprocessRerunStage", { stage: stageLabel })}
                          aria-label={t("home.preprocessRerunStage", { stage: stageLabel })}
                          onClick={() => void handleRerunStage(job.stage)}
                          className="group inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 text-[var(--text-muted)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-[border-color,background-color,color,transform] duration-150 hover:border-[var(--text-muted)]/45 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-strong)] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-40"
                        >
                          <RotateCw
                            className={`h-3 w-3 transition-transform duration-200 ${
                              isRerunning
                                ? "animate-spin motion-reduce:animate-none"
                                : "group-hover:rotate-45"
                            }`}
                            strokeWidth={1.85}
                          />
                        </button>
                      )}
                      <span className={job.status === "failed" ? "text-[var(--status-err)]" : "text-[var(--text-muted)]"}>
                        {t(`home.preprocessStage_${job.status}`)}
                        {job.status === "running" ? ` ${Math.round(job.progress * 100)}%` : ""}
                      </span>
                    </div>
                  </div>
                  {job.message && (job.status === "running" || job.status === "failed" || job.status === "canceled") && (
                    <p className="mt-1 break-words text-xs text-[var(--text-muted)]">{stageMessage(job, t)}</p>
                  )}
                </li>
              );
            })}
          </ul>
          {stageError != null && <ErrorNote className="mt-3" error={stageError} />}
          {queue.requestError != null && <ErrorNote className="mt-3" error={queue.requestError} />}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button variant="outline" className="ca-touch-44" onClick={() => { onClose(); onOpenVideo(selected.id); }}>
              {t("home.preprocessOpenLesson")}
            </Button>
            {(running || waiting) && queue.pauseQueuedVideo && (
              <Button variant="outline" className="ca-touch-44" onClick={() => void queue.pauseQueuedVideo(selected.id)}>
                {t("home.preprocessPause")}
              </Button>
            )}
            {(running || waiting) && (
              <Button variant="outline" className="ca-touch-44" onClick={() => void queue.cancelQueuedVideo(selected.id)}>
                {t(waiting ? "home.preprocessCancelWaiting" : "home.preprocessStop")}
              </Button>
            )}
            {summary && canPreprocess(summary) && (
              <Button className="ca-touch-44" onClick={() => queue.startProcessing(selected)}>
                {t(preprocessingActionKey(summary))}
              </Button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
