import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { ClipboardList, Eye, Loader2, Pause, Play, RotateCcw, Trash2, X } from "lucide-react";
import { Button } from "@/ui/button";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { ViewHeader } from "@/ui/view-header";
import { displayTitle } from "@/lib/videoTitle";
import type { Video } from "@/lib/types";

/** 队列里一个视频项的展示数据（由 Home 算好传入，避免把进度/阶段逻辑搬进展示组件）。 */
export type QueueItem = {
  video: Video;
  courseName?: string;
  percent: number;
  message: string | null;
  failed: boolean;
  waiting: boolean;
  paused?: boolean;
  canCancel: boolean;
  jobLoadError: unknown;
  jobLoadLoading: boolean;
  dismissError: unknown;
  dismissPending: boolean;
};

export type DismissState = {
  isError: boolean;
  isPending: boolean;
  variables: string | undefined;
  error: unknown;
  mutate: (videoId: string) => void;
};

export function ProcessingQueuePanel({
  items,
  loading,
  error,
  errorObj,
  onRetryLoad,
  onBack,
  onOpenVideo,
  onInspectVideo,
  onRetryProcessing,
  onRemoveVideo,
  onRetryJobs,
  onCancelVideo,
  onCancelAll,
  onCancelCourse,
  onPauseVideo,
  onPauseAll,
  onPauseCourse,
  onResumeAll,
  onRetryAll,
  dismiss,
}: {
  items: QueueItem[];
  loading: boolean;
  error: boolean;
  errorObj: unknown;
  onRetryLoad: () => void;
  onBack: () => void;
  onOpenVideo: (video: Video) => void;
  onInspectVideo?: (video: Video) => void;
  onRetryProcessing: (video: Video) => void;
  onRemoveVideo: (videoId: string) => void;
  onRetryJobs: (videoId: string) => void;
  onCancelVideo: (videoId: string) => void;
  onCancelAll: () => void;
  onCancelCourse?: (courseId: string) => void;
  onPauseVideo?: (videoId: string) => void;
  onPauseAll?: () => void;
  onPauseCourse?: (courseId: string) => void;
  onResumeAll?: () => void;
  onRetryAll: () => void;
  dismiss: DismissState;
}) {
  const { t } = useTranslation();
  const hasCancellable = items.some((item) => item.canCancel);
  const hasPaused = items.some((item) => item.paused);
  const hasFailed = items.some((item) => item.failed);
  const courseIds = [...new Set(items.map((item) => item.video.course_id))];
  const groupedItems = courseIds.flatMap((id) => items.filter((item) => item.video.course_id === id));

  return (
    <div
      aria-label={t("home.queueTitle")}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <ViewHeader
        title={t("home.queueLabel")}
        description={items.length > 0 ? t("home.queueConcurrency") : undefined}
        onBack={onBack}
        backLabel={t("home.queueBack")}
        actions={
          <>
            {/* 批量操作：有运行/排队中的任务时支持「全部暂停」「全部取消」，有暂停任务时支持「全部继续」，有失败任务时支持「全部重试」。 */}
            {hasCancellable && onPauseAll && (
              <Button variant="outline" size="sm" onClick={onPauseAll} className="ca-touch-44">
                <Pause className="h-3.5 w-3.5" />
                {t("home.pauseAll")}
              </Button>
            )}
            {hasPaused && onResumeAll && (
              <Button variant="outline" size="sm" onClick={onResumeAll} className="ca-touch-44">
                <Play className="h-3.5 w-3.5" />
                {t("home.resumeAll")}
              </Button>
            )}
            {hasCancellable && (
              <Button variant="outline" size="sm" onClick={onCancelAll} className="ca-touch-44">
                <X className="h-3.5 w-3.5" />
                {t("home.cancelAll")}
              </Button>
            )}
            {hasFailed && (
              <Button variant="outline" size="sm" onClick={onRetryAll} className="ca-touch-44">
                <RotateCcw className="h-3.5 w-3.5" />
                {t("home.retryAll")}
              </Button>
            )}
            <Badge tone="neutral" dot={false}>
              {t("home.queueCount", { count: items.length })}
            </Badge>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6">
        {error && (
          <ErrorNote className="mb-4" error={errorObj} onRetry={onRetryLoad} />
        )}
        {loading && items.length === 0 ? (
          <div
            role="status"
            className="flex h-full min-h-[240px] items-center justify-center gap-2 text-sm text-[var(--text-faint)]"
          >
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            {t("home.queueLoading")}
          </div>
        ) : items.length === 0 && !error ? (
          <div className="flex h-full min-h-[240px] items-center justify-center">
            <EmptyState
              icon={<ClipboardList className="h-6 w-6" />}
              title={t("home.queueEmpty")}
            />
          </div>
        ) : items.length > 0 ? (
          <div className="flex w-full flex-col gap-3">
            {groupedItems.map((item, index) => {
              const { video, percent, message, failed, waiting, paused, canCancel } = item;
              return (
                <Fragment key={video.id}>
                {(index === 0 || groupedItems[index - 1].video.course_id !== video.course_id) && (
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <h2 className="text-sm font-medium text-[var(--text-strong)]">
                      {item.courseName ?? t("home.preprocessUnknownCourse")}
                    </h2>
                    <div className="flex items-center gap-2">
                      {onPauseCourse &&
                        items.some((entry) => entry.video.course_id === video.course_id && entry.canCancel) && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="ca-touch-44"
                            onClick={() => onPauseCourse(video.course_id)}
                          >
                            {t("home.preprocessPauseCourse")}
                          </Button>
                        )}
                      {onCancelCourse &&
                        items.some((entry) => entry.video.course_id === video.course_id && entry.canCancel) && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="ca-touch-44"
                            onClick={() => onCancelCourse(video.course_id)}
                          >
                            {t("home.preprocessStopCourse")}
                          </Button>
                        )}
                    </div>
                  </div>
                )}
                <div
                  className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] shadow-[var(--shadow-card)]"
                >
                  <div className="px-4 py-3.5 transition hover:bg-[var(--surface-card-hover)]">
                    <div className="flex items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => onOpenVideo(video)}
                        className="min-w-0 flex-1 truncate text-left text-sm font-medium text-[var(--text-strong)] transition hover:text-[var(--accent-text)]"
                      >
                        {displayTitle(video.title)}
                      </button>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="mr-1 shrink-0 tabular-nums text-xs font-medium text-[var(--text-muted)]">
                          {waiting ? t("home.queueWaiting") : paused ? t("home.queuePaused") : `${percent}%`}
                        </span>
                        {onInspectVideo && (
                          <button
                            type="button"
                            onClick={() => onInspectVideo(video)}
                            className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            {t("home.preprocessViewProgress")}
                          </button>
                        )}
                        {canCancel && onPauseVideo && (
                          <button
                            type="button"
                            onClick={() => onPauseVideo(video.id)}
                            className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                          >
                            <Pause className="h-3.5 w-3.5" />
                            {t("home.preprocessPauseShort")}
                          </button>
                        )}
                        {canCancel && (
                          <button
                            type="button"
                            onClick={() => onCancelVideo(video.id)}
                            className="ca-touch-44 inline-flex h-7 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--status-err)]"
                          >
                            {t(waiting ? "home.preprocessCancelWaiting" : "home.preprocessStop")}
                          </button>
                        )}
                        {paused && (
                          <>
                            <button
                              type="button"
                              onClick={() => onRetryProcessing(video)}
                              className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs font-medium text-[var(--text-normal)] transition hover:bg-[var(--surface-card-hover)]"
                            >
                              <Play className="h-3.5 w-3.5" />
                              {t("home.preprocessResume")}
                            </button>
                            <button
                              type="button"
                              onClick={() => onRemoveVideo(video.id)}
                              disabled={dismiss.isPending && dismiss.variables === video.id}
                              className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs font-medium text-[var(--status-err)] transition hover:bg-[var(--surface-card-hover)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              {t("home.remove")}
                            </button>
                          </>
                        )}
                        {failed && (
                          <>
                            <button
                              type="button"
                              onClick={() => onRetryProcessing(video)}
                              className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs font-medium text-[var(--text-normal)] transition hover:bg-[var(--surface-card-hover)]"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {t("home.retry")}
                            </button>
                            <button
                              type="button"
                              onClick={() => onRemoveVideo(video.id)}
                              disabled={dismiss.isPending && dismiss.variables === video.id}
                              className="ca-touch-44 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 text-xs font-medium text-[var(--status-err)] transition hover:bg-[var(--surface-card-hover)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              {t("home.remove")}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={t("home.queueTaskProgress", {
                        title: displayTitle(video.title),
                      })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      aria-valuetext={t("home.queueTaskProgressValue", {
                        percent,
                        message,
                      })}
                      className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-card-hover)]"
                    >
                      <div
                        className={
                          failed ? "h-full bg-[var(--status-err)]" : "ca-fill-grad h-full"
                        }
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <div
                      role={failed ? "alert" : "status"}
                      aria-live={failed ? "assertive" : "polite"}
                      aria-atomic="true"
                      className={
                        failed
                          ? "mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--status-err)]"
                          : "mt-2 truncate text-xs text-[var(--text-muted)]"
                      }
                    >
                      {message}
                    </div>
                  </div>
                  {item.jobLoadError != null && (
                    <div className="border-t border-[var(--border-faint)] px-4 py-2">
                      <ErrorNote error={item.jobLoadError} onRetry={() => onRetryJobs(video.id)} />
                    </div>
                  )}
                  {dismiss.isError && dismiss.variables === video.id && (
                    <div className="border-t border-[var(--border-faint)] px-4 py-2">
                      <ErrorNote
                        error={dismiss.error}
                        onRetry={() => dismiss.mutate(video.id)}
                      />
                    </div>
                  )}
                </div>
                </Fragment>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
