import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useContainerPixelWidth } from "@/lib/useContainerWidth";
import { SPLIT_NOTES_MIN_WIDTH } from "./workbenchLayout";
import { useTranslation } from "react-i18next";
import {
  IconBrushNote,
  IconChapterCompass,
  IconManuscriptPage,
  IconScholarToolbox,
} from "@/ui/icons/QuickLearningIcons";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { TextSkeleton } from "@/ui/skeleton";
import {
  readVideoResumeState,
  type MoreView,
  type StudyTab,
  writeVideoResumeState,
} from "@/lib/resumeState";

// 重组件（tiptap / markmap / katex）按需懒加载，缩小首屏主包体积。
const AiViewPanel = lazy(() =>
  import("./AiViewPanel").then((m) => ({ default: m.AiViewPanel })),
);
const NotesPanel = lazy(() =>
  import("./NotesPanel").then((m) => ({ default: m.NotesPanel })),
);
const TranscriptPanel = lazy(() =>
  import("./TranscriptPanel").then((m) => ({ default: m.TranscriptPanel })),
);
const MoreStudyPanel = lazy(() =>
  import("./MoreStudyPanel").then((m) => ({ default: m.MoreStudyPanel })),
);

// 练习收进「更多」后只剩 4 个一级 tab：面板拖到最窄（384px）也能全部放下，
// 「更多」不会再被挤出可视区。StudyTab 里的 "quiz" 只作为存量存储值被迁移读取。
const TAB_KEYS: Exclude<StudyTab, "quiz">[] = [
  "overview",
  "transcript",
  "notes",
  "more",
];
type Tab = Exclude<StudyTab, "quiz">;

/** 一次性学习面板跳转请求（如片尾「练习」）；token 变化才生效，避免重挂后重放。 */
export type StudyTabRequest = {
  tab: Tab;
  moreView?: MoreView;
  token: number;
};

// 每个 tab 一枚快学专属双调图标（概览=司南罗盘，文稿=朱批书页，笔记=素笺手札，工具=多宝格）
const TAB_ICONS: Record<Tab, typeof IconChapterCompass> = {
  overview: IconChapterCompass,
  transcript: IconManuscriptPage,
  notes: IconBrushNote,
  more: IconScholarToolbox,
};

function PanelFallback() {
  return <TextSkeleton lines={6} />;
}

function VideoTabsPanel({
  videoId,
  split,
  tabRequest,
  onRequestHandled,
}: {
  videoId: string;
  split: boolean;
  tabRequest?: StudyTabRequest;
  onRequestHandled?: () => void;
}) {
  const { t } = useTranslation();
  // 存量恢复：练习已并入「更多」，读到旧值 "quiz" 时落到更多并直接定位练习视图。
  const [restored] = useState(() => readVideoResumeState(videoId));
  const [activeTab, setActiveTab] = useState<Tab>(() =>
    restored.activeTab === "quiz"
      ? "more"
      : (restored.activeTab as Tab | null) ?? "overview",
  );
  const restoredQuizView = restored.activeTab === "quiz";
  // 保活：记录访问过的标签。访问过的面板用 forceMount 常驻 DOM（非活动时隐藏），
  // 再切回时不必重建重组件（tiptap/markmap）或上千行文稿 DOM —— 切换从此瞬时完成。
  // 未访问过的不渲染，保持懒加载、不拖累首屏。
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set([activeTab]));
  // 分栏时笔记在右边常驻，不再是一个标签；记住的标签若是笔记，左边先显示概览。
  const tabKeys = useMemo(
    () => (split ? TAB_KEYS.filter((tab) => tab !== "notes") : TAB_KEYS),
    [split],
  );
  const shownTab: Tab = split && activeTab === "notes" ? "overview" : activeTab;

  const changeTab = useCallback(
    (tab: Tab) => {
      setVisited((prev) => {
        if (prev.has(tab)) return prev;
        const next = new Set(prev);
        next.add(tab);
        return next;
      });
      setActiveTab(tab);
      writeVideoResumeState(videoId, { activeTab: tab });
    },
    [videoId],
  );

  // 一次性跳转请求：例如片尾「练习」直接落到工具 → 练习。
  useEffect(() => {
    if (!tabRequest) return;
    changeTab(tabRequest.tab);
    onRequestHandled?.();
  }, [tabRequest, changeTab, onRequestHandled]);

  // 数字键 1-4 直接切 tab（播放器快捷键不占数字键，无冲突）。
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > tabKeys.length) return;
      const tab = tabKeys[digit - 1];
      if (tab) changeTab(tab);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changeTab, tabKeys]);

  const panels: { tab: Tab; node: React.ReactNode }[] = [
    { tab: "overview", node: <AiViewPanel videoId={videoId} /> },
    { tab: "transcript", node: <TranscriptPanel videoId={videoId} /> },
    { tab: "notes", node: <NotesPanel videoId={videoId} /> },
    {
      tab: "more",
      node: (
        <MoreStudyPanel
          videoId={videoId}
          initialView={restoredQuizView ? "quiz" : undefined}
          viewRequest={
            tabRequest?.tab === "more" && tabRequest.moreView
              ? { view: tabRequest.moreView, token: tabRequest.token }
              : undefined
          }
        />
      ),
    },
  ];

  const tabs = (
    <Tabs
      value={shownTab}
      onValueChange={(value) => changeTab(value as Tab)}
      data-study-tab={shownTab}
      className="flex h-full flex-col bg-transparent text-[var(--text-normal)]"
    >
      {/* 分段控件：macOS 式凹槽轨道 + 选中丸，取代下划线 tab。面板拖窄时轨道横向
          滚动；核心任务保持一级可见，低频资料统一收进「更多」。 */}
      <TabsList className="ca-study-tabs-band block">
        <div className="ca-study-tabs">
          {tabKeys.map((tab) => {
            const Icon = TAB_ICONS[tab];
            return (
              <TabsTrigger
                key={tab}
                value={tab}
                onClick={() => changeTab(tab)}
                className="ca-study-tab ca-touch-44"
              >
                <Icon aria-hidden="true" className="h-4 w-4 flex-none" />
                <span>{t(`studyTab.${tab}`)}</span>
              </TabsTrigger>
            );
          })}
        </div>
      </TabsList>
      {panels
        .filter(({ tab }) => tabKeys.includes(tab))
        .map(({ tab, node }) => {
          const mounted = visited.has(tab) || tab === shownTab;
          return (
            <TabsContent
              key={tab}
              value={tab}
              // 访问过即常驻：Radix 在非活动时不再卸载，由 data-[state=inactive]:hidden 隐藏。
              forceMount={mounted ? true : undefined}
              className="ca-tab-content min-h-0 flex-1 overflow-hidden bg-[var(--glass-reading-mask)] data-[state=inactive]:hidden"
            >
              {mounted ? <Suspense fallback={<PanelFallback />}>{node}</Suspense> : null}
            </TabsContent>
          );
        })}
    </Tabs>
  );

  if (!split) return tabs;
  return (
    <div className="ca-study-split">
      {tabs}
      <section aria-label={t("studyTab.notes")} className="ca-study-split-notes">
        {/* 与左边标签条同一套结构（同高同底色），只有一个常亮的「笔记」。 */}
        <div className="ca-study-tabs-band">
          <div className="ca-study-tabs">
            <span className="ca-study-tab ca-touch-44" data-state="active">
              <IconBrushNote aria-hidden="true" className="h-4 w-4 flex-none" />
              <span>{t("studyTab.notes")}</span>
            </span>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={<PanelFallback />}>
            <NotesPanel videoId={videoId} />
          </Suspense>
        </div>
      </section>
    </div>
  );
}

export const TabsPanel = memo(function TabsPanel({
  videoId,
  tabRequest,
  onRequestHandled,
  allowSplit = false,
}: {
  videoId: string;
  tabRequest?: StudyTabRequest;
  onRequestHandled?: () => void;
  /** 布局允许分栏（播放器不与面板并排）；真正分不分，看面板自身是否够宽。 */
  allowSplit?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const width = useContainerPixelWidth(rootRef);
  const split = allowSplit && width >= SPLIT_NOTES_MIN_WIDTH;
  // videoId 是学习现场的边界。换视频时重建内部状态，重新读取该视频保存的
  // activeTab，同时让 visited 只从当前标签开始，避免上一视频的重面板继续保活。
  return (
    <div ref={rootRef} className="h-full min-h-0">
      <VideoTabsPanel
        key={videoId}
        videoId={videoId}
        split={split}
        tabRequest={tabRequest}
        onRequestHandled={onRequestHandled}
      />
    </div>
  );
});
