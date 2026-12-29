import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProgressBar } from "./ProgressBar";
import i18n from "@/i18n";
import { usePlayer } from "@/stores/player";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    ai: { getChapters: vi.fn() },
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderProgressBar(props: Partial<Parameters<typeof ProgressBar>[0]> = {}) {
  const base = {
    videoId: "video-1",
    skipRanges: [],
    onSeek: vi.fn(),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProgressBar {...base} {...props} />
    </QueryClientProvider>,
  );
}

describe("ProgressBar", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    usePlayer.setState({ currentMs: 0, durationMs: 60_000 });
    mockIpc.ai.getChapters.mockReset().mockResolvedValue([]);
  });

  it("exposes a keyboard-accessible seek slider", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });
    expect(slider).toHaveAttribute("max", "60000");
    expect(slider).toHaveAttribute("step", "1");
    expect(slider).toHaveAttribute("aria-valuetext", "00:30 / 01:00");
    expect(slider).toHaveValue("30000");
  });

  it("keeps millisecond precision when seeking via the native range input", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });

    fireEvent.change(screen.getByRole("slider", { name: "播放进度" }), {
      target: { value: "45123" },
    });
    expect(onSeek).toHaveBeenCalledWith(45_123);
  });

  it("seeks in useful increments without moving focus away from the slider", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });
    slider.focus();

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowDown" });
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    fireEvent.keyDown(slider, { key: "PageDown" });
    fireEvent.keyDown(slider, { key: "PageUp" });
    fireEvent.keyDown(slider, { key: "Home" });
    fireEvent.keyDown(slider, { key: "End" });

    expect(onSeek.mock.calls.map(([ms]) => ms)).toEqual([
      25_000,
      35_000,
      25_000,
      35_000,
      20_000,
      40_000,
      0,
      60_000,
    ]);
    expect(slider).toHaveFocus();
  });

  it("clamps keyboard seeks to the media bounds", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 1_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    act(() => usePlayer.setState({ currentMs: 59_000 }));
    fireEvent.keyDown(slider, { key: "ArrowRight" });

    expect(onSeek).toHaveBeenNthCalledWith(1, 0);
    expect(onSeek).toHaveBeenNthCalledWith(2, 60_000);
  });

  it("renders chapter tick marks from the shared chapters query", async () => {
    mockIpc.ai.getChapters.mockResolvedValue([
      { id: 1, video_id: "v1", title: "开场", summary: null, start_ms: 0, end_ms: 10_000, order_index: 0 },
      { id: 2, video_id: "v1", title: "主体", summary: null, start_ms: 10_000, end_ms: 60_000, order_index: 1 },
    ]);
    const { container } = renderProgressBar();
    // 章节刻度是绝对定位的 w-px 竖线，位于视觉轨 overlay 内；等章节查询解析。
    await waitFor(() => {
      expect(container.querySelectorAll(".w-px")).toHaveLength(2);
    });
  });

  it("draws a danmaku heat curve with clickable peaks when danmaku is passed", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 0, durationMs: 600_000 });
    const danmaku = [
      ...Array.from({ length: 40 }, (_, i) => i * 15_000),
      ...Array.from({ length: 100 }, (_, i) => 300_000 + i),
    ].map((start_ms) => ({
      mode: "scroll" as const,
      start_ms,
      text: "前方高能",
      color: null,
      font_size: null,
    }));
    renderProgressBar({ onSeek, danmaku });

    expect(screen.getByTestId("danmaku-heat")).toBeInTheDocument();
    const peak = screen.getByRole("button", { name: /^弹幕高峰 05:0/ });
    fireEvent.click(peak);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek.mock.calls[0][0]).toBeGreaterThanOrEqual(300_000);
    expect(onSeek.mock.calls[0][0]).toBeLessThan(305_000);
  });

  it("skips the heat curve when there are too few danmaku", () => {
    renderProgressBar({
      danmaku: [{ mode: "scroll", start_ms: 1000, text: "hi", color: null, font_size: null }],
    });
    expect(screen.queryByTestId("danmaku-heat")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /弹幕高峰/ })).not.toBeInTheDocument();
  });

  it("renders key-point markers on the progress track when keyMarks are passed", () => {
    usePlayer.setState({ currentMs: 0, durationMs: 60_000 });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ProgressBar
          videoId="v1"
          skipRanges={[]}
          keyMarks={[
            {
              segment_idx: 2,
              start_ms: 15_000,
              end_ms: 22_000,
              kind: "key",
              label: "核心定理推导",
            },
          ]}
          onSeek={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getAllByTestId("key-mark-dot")).toHaveLength(1);
  });

  it("derives sparse start-point keyMarks from Overview summary or chapters instead of dense sentence marks", async () => {
    const { deriveOverviewKeyMarks } = await import("@/lib/playbackMarks");
    const denseFallback = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      start_ms: (i + 1) * 3_000,
      end_ms: (i + 1) * 3_000 + 2_000,
      kind: "key" as const,
      label: "",
    }));
    const fromSummary = deriveOverviewKeyMarks({
      summary: "## 核心要点\n- 四象对应斗数四化 [02:00]\n- 五行相生顺序：木火土金水 [05:30]",
      segments: [
        { segment_idx: 10, start_ms: 119_500, end_ms: 123_000 },
        { segment_idx: 25, start_ms: 329_000, end_ms: 334_000 },
      ],
      fallbackMarks: denseFallback,
    });
    expect(fromSummary).toEqual([
      {
        id: -1,
        segment_idx: 10,
        start_ms: 119_500,
        end_ms: 123_000,
        kind: "key",
        label: "四象对应斗数四化",
      },
      {
        id: -2,
        segment_idx: 25,
        start_ms: 329_000,
        end_ms: 334_000,
        kind: "key",
        label: "五行相生顺序",
      },
    ]);

    const fromChapters = deriveOverviewKeyMarks({
      summary: "# 课程摘要\n无时间戳段落",
      chapters: [
        { start_ms: 0, title: "课程大纲与今日主题" },
        { start_ms: 148_000, title: "地支固定位置与口诀" },
        { start_ms: 367_000, title: "地支生肖与时空含义" },
      ],
      fallbackMarks: denseFallback,
    });
    expect(fromChapters.map((m) => [m.start_ms, m.label])).toEqual([
      [148_000, "地支固定位置与口诀"],
      [367_000, "地支生肖与时空含义"],
    ]);
  });

  it("draws the attention map: key and skippable bands, cruise left out, hover names the band", async () => {
    usePlayer.setState({ currentMs: 0, durationMs: 100_000 });
    const { container } = renderProgressBar({
      zones: [
        { start_ms: 0, end_ms: 20_000, kind: "filler", label: "", userSet: true },
        { start_ms: 20_000, end_ms: 60_000, kind: "cruise", label: "" },
        { start_ms: 60_000, end_ms: 80_000, kind: "key", label: "四化定义", reason: "首次给出定义" },
      ],
    });
    expect(screen.getByTestId("attention-zone-filler")).toHaveStyle({ left: "0%", width: "20%" });
    expect(screen.getByTestId("attention-zone-key")).toHaveStyle({ left: "60%", width: "20%" });
    expect(screen.queryByTestId("attention-zone-cruise")).not.toBeInTheDocument();

    const hit = container.querySelector(".group\\/progress") as HTMLElement;
    hit.getBoundingClientRect = () => ({ left: 0, width: 1000, top: 0, height: 24, right: 1000, bottom: 24, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerMove(hit, { clientX: 700 });
    expect(await screen.findByText(/四化定义/)).toBeInTheDocument();
    expect(screen.getByText(/首次给出定义/)).toBeInTheDocument();
    fireEvent.pointerMove(hit, { clientX: 100 });
    expect(await screen.findByText(/可略（你标的）/)).toBeInTheDocument();
  });

  it("fades the attention map when attention mode is off", () => {
    renderProgressBar({
      zones: [{ start_ms: 0, end_ms: 20_000, kind: "key", label: "" }],
      attentionOff: true,
    });
    expect(screen.getByTestId("attention-map")).toHaveClass("opacity-35");
  });
});
