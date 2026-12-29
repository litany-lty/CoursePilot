import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { queries } from "@/lib/queries";
import { useTranslation } from "react-i18next";
import { stageMessage } from "@/lib/pipelineProgress";
import type { Video } from "@/lib/types";
import { PreprocessingDetails } from "./PreprocessingDetails";
import { ProcessingQueuePanel } from "./ProcessingQueuePanel";
import type { ProcessingQueue } from "./useProcessingQueue";

/** 处理队列整页：把 useProcessingQueue 的状态整理成卡片数据交给 ProcessingQueuePanel。 */
export function ProcessingQueueView({
  queue,
  onBack,
  onOpenVideo,
}: {
  queue: ProcessingQueue;
  onBack: () => void;
  onOpenVideo: (video: Video) => void;
}) {
  const { t } = useTranslation();
  const { data: courses = [] } = useQuery(queries.courses());
  const [inspectingVideoId, setInspectingVideoId] = useState<string | null>(null);
  const items = queue.queuedVideos.map((video) => {
    const active = queue.activeJobFor(video.id);
    const jobLoadState = queue.jobLoadStateByVideo[video.id];
    const jobLoadError = jobLoadState?.status === "error" ? jobLoadState.error : null;
    const paused = active?.status === "canceled" && active?.message?.trim() === "已暂停";
    const message = jobLoadError
      ? t("home.queueJobsLoadError")
      : jobLoadState?.status === "loading" && !active
        ? t("home.queueJobsLoading")
        : stageMessage(active, t);
    return {
      video,
      courseName: courses.find((course) => course.id === video.course_id)?.name ?? t("home.preprocessUnknownCourse"),
      percent: Math.floor(queue.pipelineProgressFor(video.id) * 100),
      message,
      failed: active?.status === "failed",
      waiting: active?.status === "pending",
      paused,
      canCancel: active?.status === "running" || active?.status === "pending",
      jobLoadError,
      jobLoadLoading: jobLoadState?.status === "loading",
      dismissError: queue.dismissProcessing.error,
      dismissPending: queue.dismissProcessing.isPending && queue.dismissProcessing.variables === video.id,
    };
  });
  return (
    <>
      {inspectingVideoId && (
        <PreprocessingDetails
          key={inspectingVideoId}
          title={t("home.queueLabel")}
          videos={queue.queuedVideos}
          initialVideoId={inspectingVideoId}
          queue={queue}
          onClose={() => setInspectingVideoId(null)}
          onOpenVideo={(id) => {
            const target = queue.queuedVideos.find((video) => video.id === id);
            if (target) onOpenVideo(target);
          }}
        />
      )}
      <ProcessingQueuePanel
        items={items}
        loading={queue.activeProcessingLoading}
        error={queue.activeProcessingError}
        errorObj={queue.activeProcessingErrorObj}
        onRetryLoad={() => void queue.retryActiveProcessing()}
        onBack={onBack}
        onOpenVideo={onOpenVideo}
        onInspectVideo={(video) => setInspectingVideoId(video.id)}
        onRetryProcessing={queue.startProcessing}
        onRemoveVideo={queue.removeQueuedVideo}
        onRetryJobs={queue.retryJobsForVideo}
        onCancelVideo={queue.cancelQueuedVideo}
        onCancelAll={queue.cancelAllProcessing}
        onCancelCourse={queue.cancelCourseProcessing}
        onPauseVideo={queue.pauseQueuedVideo}
        onPauseAll={queue.pauseAllProcessing}
        onPauseCourse={queue.pauseCourseProcessing}
        onResumeAll={queue.resumeAllPausedProcessing}
        onRetryAll={queue.retryFailedAll}
        dismiss={{
          isError: queue.dismissProcessing.isError,
          isPending: queue.dismissProcessing.isPending,
          variables: queue.dismissProcessing.variables,
          error: queue.dismissProcessing.error,
          mutate: queue.dismissProcessing.mutate,
        }}
      />
    </>
  );
}
