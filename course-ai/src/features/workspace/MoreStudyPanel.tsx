import { lazy, Suspense, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  IconClipReel,
  IconLensSearch,
  IconMarginComment,
  IconMindBough,
  IconQuizSeal,
  IconSlideDeck,
} from "@/ui/icons/QuickLearningIcons";
import { queries } from "@/lib/queries";
import {
  readVideoResumeState,
  writeVideoResumeState,
  type MoreView,
} from "@/lib/resumeState";
import { TextSkeleton } from "@/ui/skeleton";

const QuizPanel = lazy(() =>
  import("./QuizPanel").then((module) => ({ default: module.QuizPanel })),
);
const SlidesPanel = lazy(() =>
  import("./SlidesPanel").then((module) => ({ default: module.SlidesPanel })),
);
const MindmapPanel = lazy(() =>
  import("./MindmapPanel").then((module) => ({ default: module.MindmapPanel })),
);
const ClipsPanel = lazy(() =>
  import("./ClipsPanel").then((module) => ({ default: module.ClipsPanel })),
);
const RagSearchPanel = lazy(() =>
  import("./RagSearchPanel").then((module) => ({
    default: module.RagSearchPanel,
  })),
);
const CommentsPanel = lazy(() =>
  import("./CommentsPanel").then((module) => ({ default: module.CommentsPanel })),
);

const MORE_VIEW_KEYS: MoreView[] = [
  "quiz",
  "slides",
  "mindmap",
  "clips",
  "search",
  "comments",
];
// 与一级 tab 同款快学双调书简图标语言，二级导航使用紧凑等分胶囊条。
const MORE_ICONS: Record<MoreView, typeof IconQuizSeal> = {
  quiz: IconQuizSeal,
  slides: IconSlideDeck,
  mindmap: IconMindBough,
  clips: IconClipReel,
  search: IconLensSearch,
  comments: IconMarginComment,
};

function QuizCountBadgeInner({ videoId }: { videoId: string }) {
  const quiz = useQuery({ ...queries.quiz(videoId), staleTime: 60_000 });
  const quizCount = useMemo(() => {
    const raw = quiz.data;
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return 0;
      return parsed.filter(
        (item) =>
          item != null &&
          typeof item.stem === "string" &&
          item.stem.trim() !== "",
      ).length;
    } catch {
      return 0;
    }
  }, [quiz.data]);

  if (quizCount <= 0) return null;
  return (
    <span aria-hidden="true" className="ca-more-pill-count">
      {quizCount > 99 ? "99+" : quizCount}
    </span>
  );
}

function QuizCountBadge({ videoId }: { videoId: string }) {
  const client = useContext(QueryClientContext);
  if (!client) return null;
  return <QuizCountBadgeInner videoId={videoId} />;
}

/** initialView：上层把存量「练习」一级标签迁进来时，落点直接定位到练习视图。
 *  viewRequest：一次性跳转请求（如片尾「练习」），token 变化才生效。 */
export function MoreStudyPanel({
  videoId,
  initialView,
  viewRequest,
}: {
  videoId: string;
  initialView?: MoreView;
  viewRequest?: { view: MoreView; token: number };
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<MoreView>(
    () => initialView ?? readVideoResumeState(videoId).moreActiveView ?? "quiz",
  );
  const [visited, setVisited] = useState<Set<MoreView>>(() => new Set([view]));
  const [prevVideoId, setPrevVideoId] = useState(videoId);
  if (prevVideoId !== videoId) {
    const nextView = initialView ?? readVideoResumeState(videoId).moreActiveView ?? "quiz";
    setPrevVideoId(videoId);
    setView(nextView);
    setVisited(new Set([nextView]));
  } else if (!visited.has(view)) {
    const next = new Set(visited);
    next.add(view);
    setVisited(next);
  }

  function selectView(next: MoreView) {
    setView(next);
    writeVideoResumeState(videoId, { moreActiveView: next });
  }

  // 一次性请求：落到指定工具视图，并同步记忆，后续进入保持同一落点。
  useEffect(() => {
    if (!viewRequest) return;
    setView(viewRequest.view);
    writeVideoResumeState(videoId, { moreActiveView: viewRequest.view });
  }, [viewRequest, videoId]);

  const panels: { key: MoreView; node: React.ReactNode }[] = [
    { key: "quiz", node: <QuizPanel videoId={videoId} /> },
    { key: "slides", node: <SlidesPanel videoId={videoId} /> },
    { key: "mindmap", node: <MindmapPanel videoId={videoId} /> },
    { key: "clips", node: <ClipsPanel videoId={videoId} /> },
    { key: "search", node: <RagSearchPanel videoId={videoId} mode="search" /> },
    { key: "comments", node: <CommentsPanel videoId={videoId} /> },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 二级切换用紧凑等分胶囊条，与上方一级的分段控件对齐且拉开层级，6 项在面板最窄宽度下也能一排放下不出现横向滚动条。 */}
      <div className="ca-more-nav-band">
        <div
          role="group"
          aria-label={t("morePanel.label")}
          className="ca-more-nav ca-no-scrollbar"
        >
          {MORE_VIEW_KEYS.map((key) => {
            const Icon = MORE_ICONS[key];
            return (
              <button
                key={key}
                type="button"
                aria-pressed={view === key}
                onClick={() => selectView(key)}
                className="ca-more-pill"
              >
                <Icon aria-hidden="true" className="h-3.5 w-3.5 flex-none opacity-85" />
                <span>{t(`morePanel.${key}`)}</span>
                {key === "quiz" && <QuizCountBadge videoId={videoId} />}
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {panels.map(({ key, node }) =>
          visited.has(key) ? (
            <div
              key={key}
              data-more-view={key}
              aria-hidden={view !== key || undefined}
              className={view === key ? "h-full min-h-0" : "hidden"}
            >
              <Suspense
                fallback={
                  <div className="p-4">
                    <TextSkeleton lines={6} />
                  </div>
                }
              >
                {node}
              </Suspense>
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}
