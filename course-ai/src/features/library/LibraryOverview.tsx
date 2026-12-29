import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Brain, History, MoreHorizontal, Play } from "lucide-react";
import {
  IconImportScroll,
  IconInkMillQueue,
} from "@/ui/icons/QuickLearningIcons";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { IconButton } from "@/ui/icon-button";
import { Menu, MenuItem } from "@/ui/menu";
import { ipc } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import {
  MAX_PLAYBACK_HISTORY,
  WATCHED_RATIO,
  readLastVideoId,
  readPlaybackHistory,
  readPlaybackProgress,
  touchPlaybackHistoryVideo,
} from "@/lib/playback";
import { formatMs } from "@/lib/time";
import type { Course } from "@/lib/types";
import { displayTitle } from "@/lib/videoTitle";
import { VideoCover } from "./VideoCover";
import { GlobalImportDialog } from "./GlobalImportDialog";
import {
  PlaybackHistoryDialog,
  type ResolvedPlaybackHistoryItem,
} from "./PlaybackHistoryDialog";

/** 「继续学习」固定展示最近 3 条学习记录（第 1 行主推大卡 + 第 2/3 行紧凑条）。 */
const RESUME_LIMIT = 3;

/** 快学四色藏书函套底色（松烟青 / 黛蓝 / 赭石 / 紫檀） */
const ALBUM_PALETTES = [
  "linear-gradient(135deg, #2b584e 0%, #1d3c35 100%)",
  "linear-gradient(135deg, #3b586c 0%, #273c4b 100%)",
  "linear-gradient(135deg, #98622b 0%, #6d441b 100%)",
  "linear-gradient(135deg, #6b4c5b 0%, #4b333f 100%)",
] as const;

export function courseAlbumTone(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return ALBUM_PALETTES[hash % ALBUM_PALETTES.length];
}

type OverviewVideoItem = {
  id: string;
  title: string;
  duration_ms?: number | null;
  position_ms?: number | null;
  last_studied_at?: number | null;
};

type ResumeEntry = {
  course: Course;
  video: OverviewVideoItem;
  ratio: number;
  positionSec: number;
  updatedAt: number;
};

type CourseSummary = {
  course: Course;
  videos: OverviewVideoItem[];
  watched: number;
  resume: { video: OverviewVideoItem; ratio: number; positionSec: number } | null;
};

function videoRatioAndPosition(video: OverviewVideoItem): { ratio: number; positionSec: number } {
  const local = readPlaybackProgress(video.id);
  if (local.ratio > 0 || local.positionSec > 0) {
    return { ratio: local.ratio, positionSec: local.positionSec };
  }
  const posMs = video.position_ms ?? 0;
  const durMs = video.duration_ms ?? 0;
  if (posMs > 0 && durMs > 0) {
    return {
      ratio: Math.min(1, Math.max(0, posMs / durMs)),
      positionSec: posMs / 1000,
    };
  }
  return { ratio: 0, positionSec: 0 };
}

function summarize(course: Course, videos: OverviewVideoItem[]): CourseSummary {
  const watched = videos.filter(
    (video) => videoRatioAndPosition(video).ratio >= WATCHED_RATIO,
  ).length;
  const lastId = readLastVideoId(course.id);
  const lastVideo = lastId ? videos.find((video) => video.id === lastId) : undefined;
  const progress = lastVideo ? videoRatioAndPosition(lastVideo) : null;
  const resume =
    lastVideo && progress && progress.ratio > 0 && progress.ratio < WATCHED_RATIO
      ? { video: lastVideo, ratio: progress.ratio, positionSec: progress.positionSec }
      : null;
  return { course, videos, watched, resume };
}

/**
 * 课程库首页（有课程、尚未选中时）：稳定页头「课程库」+ 主次分明的「继续学习」+ Apple Music 式单封面课程陈列。
 */
export function LibraryOverview({
  courses,
  onSelectCourse,
  onResume,
  onCreateCourse,
  creatingCourse,
  createError,
  onPreprocessCourse,
  onOpenDashboard,
  onImportToCourse,
}: {
  courses: Course[];
  onSelectCourse: (courseId: string) => void;
  onResume: (courseId: string, videoId: string, positionSec: number) => void;
  onCreateCourse: () => Promise<Course | null>;
  creatingCourse: boolean;
  createError: Error | null;
  onPreprocessCourse?: (courseId: string) => void;
  onOpenDashboard?: () => void;
  /** 全局导入选好目标课程：由页面负责切到课程并展开导入菜单。 */
  onImportToCourse?: (courseId: string) => void;
}) {
  const { t } = useTranslation();
  const [menuCourseId, setMenuCourseId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const hasAggregatedOverview = typeof ipc.courses?.overview === "function";
  const overviewQuery = useQuery({
    queryKey: qk.courseOverview(),
    queryFn: () => ipc.courses.overview(),
    enabled: hasAggregatedOverview && courses.length > 0,
  });
  const lists = useQueries({
    queries: hasAggregatedOverview
      ? []
      : courses.map((course) => queries.videos(course.id)),
  });
  const { data: dueCount = 0 } = useQuery({
    queryKey: qk.srs.countDue(),
    queryFn: () =>
      typeof ipc.srs?.countDue === "function"
        ? ipc.srs.countDue()
        : Promise.resolve(0),
  });
  const summaries = courses.map((course, index) => {
    const courseVideos: OverviewVideoItem[] = hasAggregatedOverview
      ? (overviewQuery.data ?? []).filter((item) => item.course_id === course.id)
      : (lists[index]?.data ?? []);
    return summarize(course, courseVideos);
  });
  const totalVideos = courses.reduce((sum, course) => sum + course.video_count, 0);

  // 汇总最近 50 条播放与学习记录（融合本地播放历史 + SQLite last_studied_at / video_progress + 课程断点）
  const { historyItems, resumable } = useMemo(() => {
    const localHistory = readPlaybackHistory();
    const localByVideoId = new Map(localHistory.map((item) => [item.videoId, item]));
    const allStudied: ResumeEntry[] = [];

    summaries.forEach(({ course, videos }, courseIndex) => {
      const lastId = readLastVideoId(course.id);
      videos.forEach((video, videoIndex) => {
        const { ratio, positionSec } = videoRatioAndPosition(video);
        const localEntry = localByVideoId.get(video.id);
        const dbTs = video.last_studied_at ?? 0;
        const isCourseLast = lastId === video.id;
        const hasActivity =
          Boolean(localEntry) || dbTs > 0 || ratio > 0 || positionSec > 0 || isCourseLast;
        if (!hasActivity) return;
        const updatedAt = Math.max(
          localEntry?.updatedAt ?? 0,
          dbTs,
          isCourseLast ? 1000 - courseIndex : 0,
          ratio > 0 ? 500 - videoIndex : 0,
        );
        allStudied.push({
          course,
          video,
          ratio: ratio > 0 ? ratio : (localEntry?.ratio ?? 0),
          positionSec: positionSec > 0 ? positionSec : (localEntry?.positionSec ?? 0),
          updatedAt,
        });
      });
    });

    allStudied.sort((a, b) => b.updatedAt - a.updatedAt);

    const historyList: ResolvedPlaybackHistoryItem[] = allStudied
      .slice(0, MAX_PLAYBACK_HISTORY)
      .map((entry) => ({
        courseId: entry.course.id,
        courseName: entry.course.name,
        videoId: entry.video.id,
        videoTitle: entry.video.title,
        positionSec: entry.positionSec,
        ratio: entry.ratio,
        updatedAt: entry.updatedAt,
      }));

    // 「继续学习」：取最近学习的 3 条记录；若已开始学习但历史不足 3 条，用紧邻下一集补齐至 3 条
    const inProgress = allStudied.filter(
      (entry) => entry.ratio > 0 && entry.ratio < WATCHED_RATIO,
    );
    if (inProgress.length === 0) {
      return { historyItems: historyList, resumable: [] as ResumeEntry[] };
    }

    const picked: ResumeEntry[] = [];
    const seenVideoIds = new Set<string>();
    const pushEntry = (entry: ResumeEntry) => {
      if (picked.length >= RESUME_LIMIT || seenVideoIds.has(entry.video.id)) return;
      seenVideoIds.add(entry.video.id);
      picked.push(entry);
    };

    inProgress.forEach(pushEntry);
    allStudied.forEach(pushEntry);

    if (picked.length < RESUME_LIMIT) {
      // 先找正在学视频所在课程的「紧邻下一集」
      for (const active of [...picked]) {
        if (picked.length >= RESUME_LIMIT) break;
        const summary = summaries.find((s) => s.course.id === active.course.id);
        if (!summary) continue;
        const idx = summary.videos.findIndex((v) => v.id === active.video.id);
        for (let i = Math.max(0, idx + 1); i < summary.videos.length; i += 1) {
          const candidate = summary.videos[i];
          const prog = videoRatioAndPosition(candidate);
          if (prog.ratio < WATCHED_RATIO) {
            pushEntry({
              course: summary.course,
              video: candidate,
              ratio: prog.ratio,
              positionSec: prog.positionSec,
              updatedAt: 0,
            });
            break;
          }
        }
      }
    }

    if (picked.length < RESUME_LIMIT) {
      for (const summary of summaries) {
        if (picked.length >= RESUME_LIMIT) break;
        for (const candidate of summary.videos) {
          if (picked.length >= RESUME_LIMIT) break;
          const prog = videoRatioAndPosition(candidate);
          if (prog.ratio < WATCHED_RATIO) {
            pushEntry({
              course: summary.course,
              video: candidate,
              ratio: prog.ratio,
              positionSec: prog.positionSec,
              updatedAt: 0,
            });
          }
        }
      }
    }

    return { historyItems: historyList, resumable: picked.slice(0, RESUME_LIMIT) };
  }, [summaries]);

  // 将数据库中的学习记录同步进本地 50 条历史列表，方便「学习」页与全局弹窗随时读取
  useEffect(() => {
    summaries.forEach(({ course, videos }) => {
      videos.forEach((video) => {
        if ((video.last_studied_at ?? 0) > 0 || (video.position_ms ?? 0) > 0) {
          touchPlaybackHistoryVideo(
            course.id,
            video.id,
            video.position_ms ?? 0,
            video.duration_ms ?? 0,
            video.last_studied_at,
          );
        }
      });
    });
  }, [summaries]);

  useEffect(() => {
    if (!menuCourseId) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-overview-course-menu]")) return;
      setMenuCourseId(null);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [menuCourseId]);

  return (
    <div className="ca-main-col">
      <header className="ca-topbar" data-tauri-drag-region>
        <div className="tb-lead">
          <div className="tb-titles">
            <h1>{t("nav.courseLibrary")}</h1>
            <div className="sub">
              {t("library.overviewSub", { courses: courses.length, videos: totalVideos })}
            </div>
          </div>
        </div>
        <div className="tb-actions">
          {dueCount > 0 && onOpenDashboard && (
            <Button
              variant="outline"
              size="sm"
              onClick={onOpenDashboard}
              className="ca-touch-44"
            >
              <Brain className="h-4 w-4" />
              {t("library.dueReviewCta", {
                count: dueCount,
                defaultValue: `开始今日复习 (${dueCount})`,
              })}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={() => setImportOpen(true)}
            className="ca-touch-44"
          >
            <IconImportScroll className="h-4 w-4" />
            {t("import.title")}
          </Button>
        </div>
      </header>
      <div className="ca-scroll">
        {createError && <ErrorNote className="mb-4" error={createError} />}

        {resumable.length > 0 && (
          <section aria-labelledby="library-resume" className="ca-overview-section">
            <div className="ca-overview-heading-row">
              <h2 id="library-resume" className="ca-overview-heading">
                {t("library.continueSection")}
              </h2>
              <button
                type="button"
                className="ca-overview-history-link"
                onClick={() => setHistoryOpen(true)}
              >
                <History className="h-3.5 w-3.5" />
                <span>
                  {t("library.viewAllHistory", {
                    count: historyItems.length,
                    defaultValue:
                      historyItems.length > 0
                        ? `历史学习记录 (${historyItems.length})`
                        : "历史学习记录",
                  })}
                </span>
              </button>
            </div>
            <div className="ca-resume-stack">
              {resumable.map(({ course, video, ratio, positionSec }, index) => {
                const isPrimary = index === 0;
                const hasProgress = positionSec > 0 || ratio > 0;
                return (
                  <button
                    key={video.id}
                    type="button"
                    className={`ca-resume-card group ${
                      isPrimary ? "ca-resume-primary" : "ca-resume-compact"
                    }`}
                    aria-label={t("home.continueLearning", { title: displayTitle(video.title) })}
                    onClick={() => onResume(course.id, video.id, positionSec)}
                  >
                    <span className="ca-resume-cover">
                      <VideoCover videoId={video.id} internalOnly className="absolute inset-0 h-full w-full" />
                      <span className="ov-bar" aria-hidden="true">
                        <i style={{ width: `${ratio * 100}%` }} />
                      </span>
                    </span>
                    <span className="ca-resume-body min-w-0 flex-1">
                      <span className="ca-resume-course">{course.name}</span>
                      <span className="ca-resume-title">{displayTitle(video.title)}</span>
                      <span className="ca-resume-pos">
                        {hasProgress ? (
                          <>
                            {t("home.continueAt", { time: formatMs(Math.round(positionSec * 1000)) })}
                            {" · "}
                            {t("home.watchedPercentShort", { percent: Math.round(ratio * 100) })}
                          </>
                        ) : (
                          t("library.nextEpisodeReady", { defaultValue: "下一集待学 · 从头开始" })
                        )}
                      </span>
                    </span>
                    <span className="ca-resume-cta" aria-hidden="true">
                      <Play className="h-3.5 w-3.5 fill-current" />
                      <span>{t("home.continueLearningLabel")}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <section aria-labelledby="library-courses" className="ca-overview-section">
          <h2 id="library-courses" className="ca-overview-heading">
            {t("library.allCourses")}
          </h2>
          <div className="ca-course-grid">
            {summaries.map(({ course, videos, watched }, courseIndex) => {
              const leadVideo = videos[0] ?? null;
              const ratio = videos.length > 0 ? watched / videos.length : 0;
              return (
                <div
                  key={course.id}
                  className={`group relative min-w-0 ${menuCourseId === course.id ? "z-30" : ""}`}
                >
                  <button
                    type="button"
                    data-folio={courseIndex % 4}
                    className="ca-course-card h-full w-full"
                    aria-label={t("library.openCourse", { name: course.name })}
                    onClick={() => onSelectCourse(course.id)}
                  >
                    <span
                      className="ca-course-cover"
                      data-tiles={leadVideo ? 1 : 0}
                      style={{ background: courseAlbumTone(course.name) } as CSSProperties}
                    >
                      {leadVideo ? (
                        <span className="ca-course-tile">
                          <VideoCover videoId={leadVideo.id} internalOnly className="absolute inset-0 h-full w-full" />
                        </span>
                      ) : (
                        <span className="ca-course-typographic" aria-hidden="true">
                          <span className="ca-course-initial">{course.name.slice(0, 1)}</span>
                          <span className="ca-course-typo-sub">
                            {course.video_count > 0
                              ? t("library.courseVideos", { count: course.video_count })
                              : t("library.courseEmpty")}
                          </span>
                        </span>
                      )}
                      <span className="ca-course-cover-play" aria-hidden="true">
                        <Play className="h-4 w-4 fill-current" />
                      </span>
                    </span>
                    <span className="ca-course-body">
                      <span className="ca-course-name">{course.name}</span>
                      <span className="ca-course-meta">
                        {course.video_count > 0
                          ? t("library.courseVideos", { count: course.video_count })
                          : t("library.courseEmpty")}
                        {watched > 0 && (
                          <>
                            <span aria-hidden="true"> · </span>
                            {ratio >= 1
                              ? t("library.courseAllWatched")
                              : t("library.courseWatched", { count: watched })}
                          </>
                        )}
                      </span>
                      {watched > 0 && (
                        <span className="ca-course-progress" aria-hidden="true">
                          <i style={{ width: `${ratio * 100}%` }} />
                        </span>
                      )}
                    </span>
                  </button>
                  {onPreprocessCourse && (
                    <>
                      <IconButton
                        ref={(node) => {
                          if (menuCourseId === course.id && node) menuTriggerRef.current = node;
                        }}
                        aria-label={t("courseList.courseActions")}
                        aria-haspopup="menu"
                        aria-expanded={menuCourseId === course.id}
                        aria-controls={menuCourseId === course.id ? `overview-course-actions-${course.id}` : undefined}
                        data-overview-course-menu
                        className="ca-course-more ca-touch-44 absolute bottom-1.5 right-0.5 z-10 h-8 w-8 rounded-full text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                        onClick={() => setMenuCourseId((id) => (id === course.id ? null : course.id))}
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </IconButton>
                      {menuCourseId === course.id && (
                        <Menu
                          id={`overview-course-actions-${course.id}`}
                          aria-label={t("courseList.courseActions")}
                          data-overview-course-menu
                          className="absolute bottom-11 right-0 z-20 w-44"
                          onClose={() => setMenuCourseId(null)}
                          triggerRef={menuTriggerRef}
                        >
                          <MenuItem
                            className="ca-touch-44 flex items-center gap-2"
                            onClick={() => {
                              setMenuCourseId(null);
                              onPreprocessCourse(course.id);
                            }}
                          >
                            <IconInkMillQueue className="h-4 w-4" />
                            {t("home.preprocessCourse")}
                          </MenuItem>
                        </Menu>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
      <GlobalImportDialog
        open={importOpen}
        courses={courses}
        creating={creatingCourse}
        onClose={() => setImportOpen(false)}
        onChoose={(courseId) => {
          setImportOpen(false);
          onImportToCourse?.(courseId);
        }}
        onCreateCourse={onCreateCourse}
      />
      <PlaybackHistoryDialog
        open={historyOpen}
        items={historyItems}
        onClose={() => setHistoryOpen(false)}
        onSelect={onResume}
      />
    </div>
  );
}
