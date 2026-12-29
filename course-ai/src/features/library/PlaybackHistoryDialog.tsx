import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Clock, History, Play, Search, X } from "lucide-react";
import { IconButton } from "@/ui/icon-button";
import { Modal } from "@/ui/dialog";
import { MAX_PLAYBACK_HISTORY, WATCHED_RATIO } from "@/lib/playback";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import { VideoCover } from "./VideoCover";

export type ResolvedPlaybackHistoryItem = {
  courseId: string;
  courseName: string;
  videoId: string;
  videoTitle: string;
  positionSec: number;
  ratio: number;
  updatedAt: number;
};

function formatHistoryTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 10_000) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (sameDay) return `今天 ${hh}:${mm}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hh}:${mm}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

export function PlaybackHistoryDialog({
  open,
  items,
  onClose,
  onSelect,
}: {
  open: boolean;
  items: ResolvedPlaybackHistoryItem[];
  onClose: () => void;
  onSelect: (courseId: string, videoId: string, positionSec: number) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = items.slice(0, MAX_PLAYBACK_HISTORY);
    if (!q) return list;
    return list.filter(
      (item) =>
        displayTitle(item.videoTitle).toLowerCase().includes(q) ||
        item.courseName.toLowerCase().includes(q),
    );
  }, [items, query]);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("library.historyTitle", { defaultValue: "历史学习记录" })}
      description={t("library.historyDescription", {
        count: Math.min(items.length, MAX_PLAYBACK_HISTORY),
        limit: MAX_PLAYBACK_HISTORY,
        defaultValue: `自动记录最近 ${MAX_PLAYBACK_HISTORY} 条播放记录（当前共 ${Math.min(items.length, MAX_PLAYBACK_HISTORY)} 条），点击即可继续播放`,
      })}
      size="lg"
      headerAction={
        <IconButton
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
          className="ca-touch-44 h-8 w-8 rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
        >
          <X className="h-4 w-4" />
        </IconButton>
      }
    >
      <div className="mt-3 flex flex-col gap-3">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3 h-4 w-4 text-[var(--text-muted)]" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("library.historySearchPlaceholder", {
              defaultValue: "搜索历史课程或视频标题…",
            })}
            aria-label={t("library.historySearchPlaceholder", {
              defaultValue: "搜索历史课程或视频标题…",
            })}
            className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sunken)] pl-9 pr-8 text-sm text-[var(--text-strong)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-text)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label={t("home.clearSearch", { defaultValue: "清空搜索" })}
              onClick={() => setQuery("")}
              className="absolute right-2.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-strong)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-[var(--border-faint)] bg-[var(--surface-card)] px-4 py-10 text-center">
            <History className="h-6 w-6 text-[var(--text-muted)]" />
            <div className="text-sm font-medium text-[var(--text-strong)]">
              {query.trim()
                ? t("library.historyNoMatch", { defaultValue: "没有匹配的历史学习记录" })
                : t("library.historyEmpty", { defaultValue: "暂无历史学习记录" })}
            </div>
            <div className="text-xs text-[var(--text-muted)]">
              {t("library.historyEmptyHint", {
                limit: MAX_PLAYBACK_HISTORY,
                defaultValue: `播放任意课程视频后，这里会按时间倒序保留最近 ${MAX_PLAYBACK_HISTORY} 条记录。`,
              })}
            </div>
          </div>
        ) : (
          <div
            role="list"
            aria-label={t("library.historyTitle", { defaultValue: "历史学习记录" })}
            className="ca-history-list max-h-[62vh] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] divide-y divide-[var(--border-faint)]"
          >
            {filtered.map((item, idx) => {
              const title = displayTitle(item.videoTitle);
              const isDone = item.ratio >= WATCHED_RATIO;
              const timeStr = formatHistoryTimestamp(item.updatedAt);
              return (
                <button
                  key={`${item.courseId}:${item.videoId}`}
                  type="button"
                  role="listitem"
                  onClick={() => {
                    onClose();
                    onSelect(item.courseId, item.videoId, isDone ? 0 : item.positionSec);
                  }}
                  className="ca-history-row group flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition hover:bg-[var(--surface-card-hover)]"
                >
                  <span className="w-5 flex-none text-center font-mono text-xs tabular-nums text-[var(--text-muted)]">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <span className="ca-history-thumb relative h-9 w-16 flex-none overflow-hidden rounded-md bg-[var(--stage)]">
                    <VideoCover
                      videoId={item.videoId}
                      internalOnly
                      className="absolute inset-0 h-full w-full"
                    />
                    {item.ratio > 0 && (
                      <span className="ov-bar" aria-hidden="true">
                        <i style={{ width: `${Math.min(100, item.ratio * 100)}%` }} />
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--text-strong)]">
                      {title}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-muted)]">
                      <span className="font-medium text-[var(--accent-text)]">
                        {item.courseName}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {isDone
                          ? t("home.watchedBadge", { defaultValue: "已看完" })
                          : item.positionSec > 0
                            ? `${t("home.continueAt", { time: formatMs(Math.round(item.positionSec * 1000)) })} (${Math.round(item.ratio * 100)}%)`
                            : t("dashboard.start", { defaultValue: "开始" })}
                      </span>
                      {timeStr && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1 tabular-nums text-[var(--text-faint)]">
                            <Clock className="h-3 w-3" />
                            {timeStr}
                          </span>
                        </>
                      )}
                    </span>
                  </span>
                  <span className="flex-none inline-flex items-center gap-1 rounded-full bg-[var(--accent-weak)] px-2.5 py-1 text-xs font-semibold text-[var(--accent-text)] transition group-hover:bg-[var(--accent)] group-hover:text-[var(--on-accent)]">
                    <Play className="h-3 w-3 fill-current" />
                    <span>
                      {isDone
                        ? t("library.replayLabel", { defaultValue: "重温" })
                        : t("home.continueLearningLabel", { defaultValue: "继续学习" })}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
