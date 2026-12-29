import type { PreprocessingSummary, VideoListItem } from "@/lib/types";
import { currentStage, isSkippedStage, type StageJob } from "./pipelineProgress";

/**
 * 这个视频能不能只重跑 AI 纠错（而不是从头抽音频、重新识别一遍）。
 *
 * 处理完成的当然可以。自带字幕的（B 站导入、本地 SRT）也可以，哪怕状态不是「已处理」
 * ——它的文稿是导入来的，重跑完整流程会把自带字幕丢掉、改用语音识别，既慢又更差。
 * `subtitle_lang` 在字幕消化完之后仍然保留，正是用来标记来源的。
 *
 * **但前提是文稿真的在库里。** 那个标记是下载完当场就写上的，早于流水线跑起来：
 * 刚导入、还没处理的视频照样带着它。只看标记的话，菜单会对着一份不存在的文稿提议
 * 「重新纠错」，点下去必然失败——旧菜单曾只在没有文稿时提供「开始处理」，
 * 于是这类视频再也动不了了。
 *
 * 单独放在这里而不是留在页面里，是为了能直接测：它是一个纯判断，也是上面那个死结的全部。
 */
export function canRecorrect(video: VideoListItem): boolean {
  if (!video.has_transcript) return false;
  return video.processed_status === "done" || !!video.subtitle_lang;
}

/** 实时任务优先于列表快照；文稿可用与全部预处理完成是两种状态。 */
export function preprocessingSummary(
  video: Pick<VideoListItem, "processed_status"> & Partial<VideoListItem>,
  jobs: Record<string, StageJob> = {},
  queued = false,
): PreprocessingSummary {
  const rows = Object.values(jobs);
  if (rows.length > 0) {
    // 业务跳过（自带字幕不用抽音轨、没有课件页、没配大模型…）算做完：那一步不欠任何活。
    // 只按 done 数会让一条真的处理完了的视频显示成「部分完成」，卡片还劝用户「继续处理」，
    // 点下去只是把整条捷径再空跑一遍。
    const completed = rows.filter((job) => job.status === "done" || isSkippedStage(job)).length;
    const failed = rows.filter((job) => job.status === "failed").length;
    const active = currentStage(jobs);
    const running = rows.some((job) => job.status === "running");
    const pending = rows.some((job) => job.status === "pending");
    // 单项生成只推送一个阶段，不能拿稀疏事件集代替整条流水线。
    if (video.preprocessing && rows.length < video.preprocessing.total) {
      const snapshot = video.preprocessing;
      if (running || (queued && (snapshot.status === "queued" || (pending && !failed)))) {
        return { ...snapshot, status: running ? "running" : "queued", stage: active?.stage ?? null, message: active?.message ?? null };
      }
      if (failed > 0) {
        return { ...snapshot, status: snapshot.completed > 0 ? "partial" : "failed", failed: Math.max(failed, snapshot.failed), stage: active?.stage ?? null, message: active?.message ?? null };
      }
      return snapshot;
    }
    const status = running ? "running"
      : queued && (video.preprocessing?.status === "queued" || (pending && !failed)) ? "queued"
      : failed ? (completed > 0 ? "partial" : "failed")
      : completed === rows.length ? "done"
      : completed > 0 || rows.some((job) => job.status === "canceled") ? "partial"
      : "pending";
    return { status, completed, total: rows.length, failed,
      stage: active?.stage ?? null, message: active?.message ?? null };
  }
  if (queued) return { status: "queued", completed: 0, total: 0, failed: 0, stage: null, message: null };
  if (video.preprocessing) return video.preprocessing;
  // 旧后端或尚无任务记录的视频：只作已有状态兼容，不凭空声称缺失了某项资料。
  return {
    status: video.processed_status === "processing" ? "running" : video.processed_status,
    completed: 0, total: 0, failed: video.processed_status === "failed" ? 1 : 0,
    stage: null, message: null,
  };
}

export function canPreprocess(summary: PreprocessingSummary): boolean {
  return summary.status === "pending" || summary.status === "partial" || summary.status === "failed";
}

export function preprocessingActionKey(summary: PreprocessingSummary): string {
  if (summary.status === "running" || summary.status === "queued") return "home.preprocessViewProgress";
  if (summary.failed > 0) return "home.preprocessRetry";
  if (summary.status === "partial") return "home.preprocessContinue";
  if (summary.status === "pending") return "home.preprocessVideo";
  return "home.preprocessDetails";
}

export function preprocessingStatusKey(summary: PreprocessingSummary): string {
  if (summary.status === "running" || summary.status === "queued") return `home.preprocessStatus_${summary.status}`;
  if (summary.failed > 0 && summary.completed > 0) return "home.preprocessPartialFailed";
  if (summary.status === "partial" && summary.message?.trim() === "已暂停") return "home.preprocessStatus_paused";
  return `home.preprocessStatus_${summary.status}`;
}

/** 批量补齐尚未就绪的视频，已在队列中的不重复加入。 */
export function batchPreprocessTargets<
  T extends { id: string; processed_status: VideoListItem["processed_status"]; preprocessing?: PreprocessingSummary },
>(videos: readonly T[], queuedIds: ReadonlySet<string>): T[] {
  return videos.filter(
    (video) =>
      !queuedIds.has(video.id) &&
      canPreprocess(preprocessingSummary(video)),
  );
}
