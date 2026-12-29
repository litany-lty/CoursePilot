import { Loader2, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ErrorNote } from "@/ui/ErrorNote";
import { IconBrandQuickLearning, IconDrawerCollapse } from "@/ui/icons/QuickLearningIcons";
import { CourseList, useCreateCourse } from "@/features/library/CourseList";
import { displayTitle } from "@/lib/videoTitle";
import type { Video } from "@/lib/types";
import {
  SidebarActions,
  SidebarNav,
  type SidebarNavState,
} from "./SidebarNav";

/** 展开态的统一侧栏：上部全局目的地，中部课程列表，底部设置与次级入口。
   折叠后由 AppRail 以图标+提示承接同一组目的地。 */
export function AppSidebar({
  view,
  onToggleCollapsed,
  selectedCourseId,
  selectedCourseWatchedRatio,
  onSelectCourse,
  onPreprocessCourse,
  onClearCourseSelection,
  videos = [],
  selectedVideoId = null,
  onOpenVideo,
  queueOpen,
  nav,
}: {
  view: "library" | "workbench";
  /** 折叠侧栏：展开态侧栏头部的收起按钮。 */
  onToggleCollapsed: () => void;
  selectedCourseId: string | null;
  /** 选中课程已看完比例（0-1）；null = 没有数据（侧栏仅显示集数）。 */
  selectedCourseWatchedRatio?: number | null;
  onSelectCourse: (id: string) => void;
  onPreprocessCourse?: (id: string) => void;
  onClearCourseSelection?: () => void;
  videos?: Video[];
  selectedVideoId?: string | null;
  onOpenVideo?: (id: string) => void;
  /** 处理队列打开时取消课程选中高亮；入口由 nav 提供，这里只消费状态。 */
  queueOpen: boolean;
  /** 目的地、任务计数与全局动作。 */
  nav: SidebarNavState;
}) {
  const { t } = useTranslation();
  const { createCourse, creatingCourse, createError } = useCreateCourse();

  return (
    <aside aria-label={t("nav.sidebar")} className="ca-side">
      <div className="flex-none">
        <div className="ca-brand" data-tauri-drag-region>
          <span className="logo" aria-hidden="true">
            <IconBrandQuickLearning className="h-4 w-4" />
          </span>
          <div className="label">
            <h1>{t("app.brand")}</h1>
          </div>
          <button
            type="button"
            aria-label={t("nav.collapseSidebar")}
            title={t("nav.collapseSidebar")}
            className="ca-icon-btn ml-auto"
            onClick={onToggleCollapsed}
          >
            <IconDrawerCollapse className="h-4 w-4" />
          </button>
        </div>
        <SidebarNav
          active={nav.active}
          queueCount={nav.queueCount}
          onSelectDestination={nav.onSelectDestination}
          hasSelectedCourse={Boolean(selectedCourseId) && !queueOpen}
        />
        {view === "library" && createError && (
          <ErrorNote className="mt-2" error={createError} />
        )}
      </div>
      <div className="ca-nav-label">
        <span>{t("nav.myCourses")}</span>
        {view === "library" && (
          <button
            type="button"
            aria-label={t("nav.addCourseFolder")}
            title={t("nav.addCourseFolder")}
            className="ca-nav-add-btn ca-touch-44"
            disabled={creatingCourse}
            onClick={() => void createCourse()}
          >
            {creatingCourse ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
      <div className="ca-nav">
        <CourseList
          selectedCourseId={selectedCourseId}
          selectedCourseWatchedRatio={selectedCourseWatchedRatio}
          onSelect={onSelectCourse}
          onPreprocessCourse={onPreprocessCourse}
          onClearSelection={onClearCourseSelection}
          queueOpen={queueOpen}
          selectedCourseExtra={
            view === "workbench" ? (
              <div className="ca-side-videos" aria-label={t("nav.courseVideoList")}>
                {videos.map((video) => (
                  <button
                    key={video.id}
                    type="button"
                    className={`ca-side-video ${video.id === selectedVideoId ? "on" : ""}`}
                    aria-current={video.id === selectedVideoId ? "page" : undefined}
                    onClick={() => onOpenVideo?.(video.id)}
                  >
                    <span className="nm">{displayTitle(video.title)}</span>
                  </button>
                ))}
                {videos.length === 0 && (
                  <div className="ca-side-videos-empty">{t("nav.noCourseVideos")}</div>
                )}
              </div>
            ) : undefined
          }
        />
      </div>
      <SidebarActions
        active={nav.active}
        assistantActive={nav.assistantActive}
        theme={nav.theme}
        themeToggleLabel={nav.themeToggleLabel}
        onOpenSettings={nav.onOpenSettings}
        onOpenRecycleBin={nav.onOpenRecycleBin}
        onToggleAssistant={nav.onToggleAssistant}
        onToggleTheme={nav.onToggleTheme}
      />
    </aside>
  );
}