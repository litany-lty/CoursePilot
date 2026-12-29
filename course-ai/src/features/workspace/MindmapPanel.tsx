import { useEffect, useMemo, useRef, useState } from "react";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListTree, Maximize2, Network, Share2, ZoomIn, ZoomOut } from "lucide-react";
import { createMarkmapTransformer } from "@/lib/markmapTransformer";
import { Markmap } from "markmap-view";
import { ipc } from "@/lib/ipc";
import { ErrorNote } from "@/ui/ErrorNote";
import { PanelEmptyState } from "@/ui/empty-state";
import { Skeleton } from "@/ui/skeleton";
import { useTheme } from "@/stores/theme";
import { usePlayer } from "@/stores/player";
import { PanelActions, GenerateEmptyAction } from "./PanelActions";
import { type ExportItem } from "./ExportMenu";
import { saveShareCard, shareCardHeader, useShareCardLabels } from "./useShareCard";
import { renderMindmapCard } from "@/lib/shareCard/render";
import { markmapToTree } from "@/lib/shareCard/mindmapTree";
import { useStaleArtifacts } from "@/lib/useStaleArtifacts";
import { useAiGeneration } from "@/lib/useAiGeneration";

const transformer = createMarkmapTransformer();

interface OutlineItem {
  depth: number;
  text: string;
  timestampLabel: string | null;
  timestampMs: number | null;
}

// 仅把显式方括号定位标记 `[mm:ss]` / `[hh:mm:ss]` 识别为播放锚点，保留正文中出现的时辰、时间范围与比例（如 `23:00至01:00`）。
const TIMESTAMP_MARKER_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/;
const TIMESTAMP_MARKER_GLOBAL_RE = /\s*\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

function parseTimestampMs(raw: string): number {
  const parts = raw.split(":").map(Number);
  if (parts.length === 3) {
    return ((parts[0] * 3600 + parts[1] * 60 + parts[2]) || 0) * 1000;
  }
  return ((parts[0] * 60 + (parts[1] ?? 0)) || 0) * 1000;
}

/** 将脑图 Markdown 解析为可读结构化大纲，提取内联 [mm:ss] 时间戳供点击定位。 */
function parseMindmapOutline(markdown: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let depth = 0;
    let content = trimmed;
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      depth = headingMatch[1].length - 1;
      content = headingMatch[2];
    } else {
      const bulletMatch = /^(\s*)[-*+]\s+(.*)$/.exec(rawLine);
      if (bulletMatch) {
        depth = Math.min(5, 1 + Math.floor(bulletMatch[1].length / 2));
        content = bulletMatch[2];
      }
    }
    const tsMatch = TIMESTAMP_MARKER_RE.exec(content);
    const timestampLabel = tsMatch ? tsMatch[1] : null;
    const timestampMs = timestampLabel ? parseTimestampMs(timestampLabel) : null;
    const cleanText = content
      .replace(TIMESTAMP_MARKER_GLOBAL_RE, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim();
    if (cleanText) {
      items.push({ depth, text: cleanText, timestampLabel, timestampMs });
    }
  }
  return items;
}

export function MindmapPanel({ videoId }: { videoId: string }) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.effective);
  const [viewMode, setViewMode] = useState<"graph" | "outline">("graph");
  const [branchLevel, setBranchLevel] = useState<"all" | "level1">("all");
  const svgRef = useRef<SVGSVGElement>(null);
  const mmRef = useRef<Markmap | undefined>(undefined);
  const rootRef = useRef<ReturnType<typeof transformer.transform>["root"] | null>(null);
  const {
    data: md,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: qk.artifact("mindmap", videoId),
    queryFn: () => ipc.ai.getMindmap(videoId),
  });
  const stale = useStaleArtifacts(videoId);
  const generate = useAiGeneration(videoId, "mindmap");
  const queryClient = useQueryClient();
  const shareLabels = useShareCardLabels();
  const outlineItems = useMemo(() => (md ? parseMindmapOutline(md) : []), [md]);
  const exportItems: ExportItem[] = md
    ? [
        {
          label: t("export.mindmapImage"),
          run: () => {
            const shareHeader = shareCardHeader(queryClient, videoId, t("shareCard.mindmapKind"));
            const tree = markmapToTree(md, shareHeader.title);
            if (!tree) return Promise.reject(new Error(t("mindmap.emptyTitle")));
            const canvas = renderMindmapCard(shareHeader, tree, shareLabels);
            return saveShareCard(canvas, { videoId, fileName: t("shareCard.mindmapFile") });
          },
          mime: "image/png",
        },
        {
          label: "Markdown",
          run: () => ipc.export.mindmap(videoId),
          mime: "text/markdown",
          saveAs: "mindmap.md",
        },
      ]
    : [];

  useEffect(() => {
    if (!svgRef.current || !md) return;
    if (!mmRef.current) {
      mmRef.current = Markmap.create(svgRef.current, {
        autoFit: true,
        fitRatio: 0.92,
        maxInitialScale: 1.15,
        maxWidth: 260,
        initialExpandLevel: 2,
      });
    }
    const mm = mmRef.current;
    let cancelled = false;
    const { root } = transformer.transform(md);
    rootRef.current = root;
    // Markmap.setData 内部需等一帧 requestAnimationFrame 才会完成 _relayout 计算节点包围盒；
    // 必须在 setData 完成后再调用 fit()，否则包围盒仍为 0 会按最大缩放比把根节点放大裁切。
    void Promise.resolve(
      mm.setData(root, { initialExpandLevel: branchLevel === "level1" ? 1 : 2 }),
    ).then(() => {
      if (cancelled) return;
      void mm.fit();
    });
    return () => {
      cancelled = true;
    };
  }, [md, branchLevel]);

  // 面板常常是先藏着挂载的（「更多」页签没选中时 display:none）：那时 markmap 量到的
  // 节点尺寸和画布都是 0，布局与 fit 全错。从不可见变可见时按真实尺寸重排一次；
  // 之后尺寸再变（拖宽侧栏）超过 8px 才重新 fit。
  useEffect(() => {
    if (!svgRef.current || !md || viewMode !== "graph") return;
    const svg = svgRef.current;
    const expandLevel = branchLevel === "level1" ? 1 : 2;
    const fitWhenReady = () => {
      if (svg.clientWidth > 0 && svg.clientHeight > 0) {
        void mmRef.current?.fit();
      }
    };
    const rafId = requestAnimationFrame(fitWhenReady);
    if (typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(rafId);
    }
    let prevW = svg.clientWidth;
    let prevH = svg.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextW = svg.clientWidth;
      const nextH = svg.clientHeight;
      if (nextW === 0 || nextH === 0) {
        prevW = 0;
        prevH = 0;
        return;
      }
      const wasHidden = prevW === 0 || prevH === 0;
      if (!wasHidden && Math.abs(nextW - prevW) <= 8 && Math.abs(nextH - prevH) <= 8) return;
      prevW = nextW;
      prevH = nextH;
      const mm = mmRef.current;
      if (!mm) return;
      if (wasHidden && rootRef.current) {
        void Promise.resolve(mm.setData(rootRef.current, { initialExpandLevel: expandLevel })).then(() =>
          mm.fit(),
        );
      } else {
        requestAnimationFrame(() => void mm.fit());
      }
    });
    observer.observe(svg);
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [md, viewMode, branchLevel]);

  function zoom(scale: number) {
    void mmRef.current?.rescale(scale);
  }

  return (
    <div
      className={`relative flex h-full min-h-0 flex-col ${
        theme === "dark" ? "markmap-dark" : ""
      }`}
    >
      {!isError && md && (
        <>
          <div
            role="group"
            aria-label={t("mindmap.outlineLabel")}
            className="ca-seg absolute left-3 top-3 z-10 shadow-[var(--shadow-raise)]"
          >
            <button
              type="button"
              aria-pressed={viewMode === "graph" && branchLevel === "all"}
              onClick={() => {
                setViewMode("graph");
                setBranchLevel("all");
                requestAnimationFrame(() => void mmRef.current?.fit());
              }}
              className={`inline-flex items-center gap-1.5 !w-auto px-2.5 text-xs font-medium ${
                viewMode === "graph" && branchLevel === "all" ? "on" : ""
              }`}
            >
              <Network className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("mindmap.viewGraph")}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "graph" && branchLevel === "level1"}
              onClick={() => {
                setViewMode("graph");
                setBranchLevel((prev) => (prev === "level1" ? "all" : "level1"));
              }}
              className={`inline-flex items-center gap-1 !w-auto px-2 text-xs font-medium ${
                viewMode === "graph" && branchLevel === "level1" ? "on" : ""
              }`}
            >
              <span>{t("mindmap.level1Branches")}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "outline"}
              onClick={() => setViewMode("outline")}
              title={t("mindmap.readableView")}
              className={`inline-flex items-center gap-1.5 !w-auto px-2.5 text-xs font-medium ${
                viewMode === "outline" ? "on" : ""
              }`}
            >
              <ListTree className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("mindmap.viewOutline")}</span>
            </button>
          </div>
          {viewMode === "graph" && (
            <div className="absolute right-2 top-2 z-10 flex flex-col gap-1">
              {(
                [
                  [ZoomIn, t("mindmap.zoomIn"), () => zoom(1.25)],
                  [ZoomOut, t("mindmap.zoomOut"), () => zoom(0.8)],
                  [Maximize2, t("mindmap.fitWindow"), () => void mmRef.current?.fit()],
                ] as const
              ).map(([Icon, label, onClick]) => (
                <button
                  key={label}
                  aria-label={label}
                  title={label}
                  onClick={onClick}
                  className="ca-touch-44 grid h-8 w-8 place-items-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] text-[var(--text-muted)] shadow-[var(--shadow-raise)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                >
                  <Icon className="h-4 w-4" />
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {!isError && generate.isError && (
        <div className="shrink-0 px-4 pt-4">
          <ErrorNote error={generate.error} onRetry={generate.start} />
        </div>
      )}
      {isLoading && (
        <div className="min-h-0 flex-1 p-4" role="status" aria-label={t("mindmap.loading")}>
          <Skeleton className="h-full min-h-[200px] w-full" />
        </div>
      )}
      {!isLoading && isError && (
        <div className="min-h-0 flex-1 p-4">
          <ErrorNote error={error} onRetry={() => void refetch()} />
        </div>
      )}
      {!isLoading && !isError && !md && (
        <PanelEmptyState
          icon={<Share2 className="h-7 w-7" />}
          title={t("mindmap.emptyTitle")}
          description={t("mindmap.emptyDescription")}
          action={<GenerateEmptyAction onGenerate={generate.start} generating={generate.isPending} />}
        />
      )}
      {!isError && md && viewMode === "outline" && (
        <div
          aria-label={t("mindmap.outlineLabel")}
          className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-14"
        >
          <ul className="flex flex-col gap-1.5">
            {outlineItems.map((item, idx) => (
              <li
                key={idx}
                style={{ paddingLeft: `${item.depth * 16}px` }}
                className="flex items-baseline gap-2 rounded-lg px-2.5 py-1.5 text-sm leading-relaxed text-[var(--text-strong)] transition hover:bg-[var(--surface-card-hover)]"
              >
                <span
                  aria-hidden="true"
                  className={`mt-1.5 h-1.5 w-1.5 flex-none rounded-full ${
                    item.depth === 0
                      ? "bg-[var(--accent)]"
                      : "bg-[var(--border-strong)]"
                  }`}
                />
                <span
                  className={
                    item.depth === 0
                      ? "font-semibold text-[var(--text-strong)]"
                      : "text-[var(--text-normal)]"
                  }
                >
                  {item.text}
                </span>
                {item.timestampLabel && item.timestampMs != null && (
                  <button
                    type="button"
                    onClick={() => usePlayer.getState().requestSeek(item.timestampMs!)}
                    className="ml-auto flex-none rounded-md bg-[var(--accent-weak)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--accent-text)] tabular-nums transition hover:bg-[var(--accent-weak-2)]"
                  >
                    {item.timestampLabel}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* svg 常驻，没图或切到大纲时只是藏起来。它一旦卸载再挂回来就是个新节点，而 Markmap 实例
          绑在创建它的那个节点上——沿用旧实例等于往一张已经脱离文档的画布上画，
          点了生成、请求也成功了，画面却还是空的。不卸载，这种状态就不存在。 */}
      <svg
        ref={svgRef}
        aria-hidden={isError || !md || viewMode !== "graph"}
        className={`min-h-0 w-full flex-1 ${!isError && md && viewMode === "graph" ? "" : "hidden"}`}
      />
      {/* 空状态和加载中原先是提前 return 的，绕过了整个外壳——「点右下角生成」
          承诺的那个按钮，恰恰在最需要它的空状态下不存在。 */}
      {!isError && (
        <PanelActions
          onRegenerate={generate.start}
          regenerating={generate.isPending}
          hasContent={!!md}
          stale={stale.has("mindmap")}
          exportItems={exportItems}
        />
      )}
    </div>
  );
}
