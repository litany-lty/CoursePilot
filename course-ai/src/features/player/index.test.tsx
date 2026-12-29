import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VideoPlayer } from "./.";
import i18n from "@/i18n";
import { ipc } from "@/lib/ipc";
import { usePlayer } from "@/stores/player";
import { useAttentionPrefs } from "@/stores/attentionPrefs";

const setFullscreen = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ipc", () => ({
  ipc: {
    transcripts: { list: vi.fn().mockResolvedValue([]) },
    playbackMarks: { list: vi.fn().mockResolvedValue([]), mark: vi.fn() },
    danmaku: {
      list: vi.fn().mockResolvedValue([]),
    },
    videos: {
      // 已探测过、无黑边。
      ensureCrop: vi.fn().mockResolvedValue({
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
        detecting: false,
      }),
      cancelCropDetect: vi.fn().mockResolvedValue(undefined),
    },
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setFullscreen }),
}));

vi.mock("@/lib/platform", () => ({
  isIOS: () => true,
  isMobile: () => true,
  isAndroid: () => false,
  isTablet: () => false,
  isDesktop: () => false,
}));

function renderPlayer(
  immersive = true,
  onFullscreenChange?: (fullscreen: boolean) => void,
  extra: {
    onNextEpisode?: () => void;
    onOpenPractice?: () => void;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <VideoPlayer
        src="http://127.0.0.1:1234/m/abc"
        videoId="video-1"
        immersive={immersive}
        onFullscreenChange={onFullscreenChange}
        onNextEpisode={extra.onNextEpisode}
        onOpenPractice={extra.onOpenPractice}
      />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  localStorage.removeItem("quick-learning-playback-rate");
});

describe("VideoPlayer iOS gestures", () => {
  it("offers replay, next episode and practice when the episode ends without auto-advancing", () => {
    const onNextEpisode = vi.fn();
    const onOpenPractice = vi.fn();
    renderPlayer(false, undefined, { onNextEpisode, onOpenPractice });

    const video = screen.getByLabelText("课程视频播放器");
    fireEvent.ended(video);

    expect(
      screen.getByRole("heading", { name: "本集已结束" }),
    ).toBeInTheDocument();
    // 没有倒计时或自动跳转：只有用户点击才前进。
    expect(onNextEpisode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "练习" }));
    expect(onOpenPractice).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("heading", { name: "本集已结束" }),
    ).not.toBeInTheDocument();

    fireEvent.ended(video);
    fireEvent.click(screen.getByRole("button", { name: "下一集" }));
    expect(onNextEpisode).toHaveBeenCalledTimes(1);

    fireEvent.ended(video);
    fireEvent.click(screen.getByRole("button", { name: "重播" }));
    expect(
      screen.queryByRole("heading", { name: "本集已结束" }),
    ).not.toBeInTheDocument();
  });

  it("expands the uncropped video element to every stage edge", () => {
    renderPlayer(false);

    const video = screen.getByLabelText("课程视频播放器");
    expect(video).toHaveClass("h-full", "w-full", "object-contain");
    expect(video).toHaveClass("bg-[var(--surface-stage)]");
    expect(video).not.toHaveClass("bg-black");
    expect(video).toHaveAttribute("data-theme-heavy");
    // 去黑边会放大并偏移 video，所以它套在 stageBox 里（relative overflow-hidden 裁剪负偏移），
    // 而不是原先那个 absolute inset-0 的满铺容器。
    expect(video.parentElement).toHaveClass("relative", "overflow-hidden");
    expect(video.parentElement).not.toHaveClass("absolute");
    expect(video.parentElement).not.toHaveClass("rounded-xl");
  });

  it("keeps controls always visible in normal mode and when paused, auto-hiding after three still seconds only during fullscreen playback", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const stage = screen.getByLabelText("课程视频舞台");
      const controls = screen.getByLabelText("视频播放控制栏", { selector: "div" });
      expect(controls).toHaveAttribute("aria-hidden", "false");
      expect(controls).not.toHaveAttribute("inert");

      // 全屏播放中：静止 3 秒后收起；暂停后立即重新常显（D02）。
      fireEvent.click(screen.getByRole("button", { name: "全屏" }));
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      fireEvent.play(video);

      act(() => {
        vi.advanceTimersByTime(2999);
      });
      expect(controls).toHaveAttribute("aria-hidden", "false");

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(controls).toHaveAttribute("aria-hidden", "true");
      expect(controls).toHaveAttribute("inert");

      fireEvent.mouseMove(stage);
      expect(controls).toHaveAttribute("aria-hidden", "false");

      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      fireEvent.pause(video);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(controls).toHaveAttribute("aria-hidden", "false");
      expect(controls).not.toHaveAttribute("inert");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reveals hidden fullscreen controls when the stage receives keyboard focus", () => {
    vi.useFakeTimers();
    try {
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const stage = screen.getByLabelText("课程视频舞台");
      const controls = screen.getByLabelText("视频播放控制栏", { selector: "div" });

      fireEvent.click(screen.getByRole("button", { name: "全屏" }));
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      fireEvent.play(video);
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(controls).toHaveAttribute("aria-hidden", "true");
      expect(controls).toHaveAttribute("inert");

      fireEvent.focus(stage);

      expect(controls).toHaveAttribute("aria-hidden", "false");
      expect(controls).not.toHaveAttribute("inert");
      expect(controls).toHaveClass("opacity-100");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores and persists the selected base playback rate", () => {
    localStorage.setItem("quick-learning-playback-rate", "1.25");
    renderPlayer();

    fireEvent.click(screen.getByRole("button", { name: "倍速，当前 1.25x" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5x" }));

    expect(localStorage.getItem("quick-learning-playback-rate")).toBe("1.5");
    expect(screen.getByRole("button", { name: "倍速，当前 1.5x" })).toBeInTheDocument();
  });

  it("reapplies the persisted rate after a media resource resets playback", () => {
    localStorage.setItem("quick-learning-playback-rate", "1.5");
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setRate = vi.fn();
    Object.defineProperty(video, "playbackRate", {
      configurable: true,
      get: () => 1,
      set: setRate,
    });

    fireEvent.loadedMetadata(video);

    expect(setRate).toHaveBeenLastCalledWith(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
  });

  it("toggles fullscreen on double tap", async () => {
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);

    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 122,
      clientY: 121,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 122,
      clientY: 121,
    });

    await waitFor(() => expect(setFullscreen).toHaveBeenCalledWith(true));
  });

  it("reports fullscreen changes and exits fullscreen on Escape", async () => {
    const onFullscreenChange = vi.fn();
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);
    renderPlayer(true, onFullscreenChange);

    fireEvent.click(screen.getByRole("button", { name: "全屏" }));
    await waitFor(() => expect(onFullscreenChange).toHaveBeenLastCalledWith(true));

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(setFullscreen).toHaveBeenLastCalledWith(false));
    await waitFor(() => expect(onFullscreenChange).toHaveBeenLastCalledWith(false));
  });

  it("seeks forward on right swipe", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 30,
      set: setCurrentTime,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 104,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 104,
    });

    expect(setCurrentTime).toHaveBeenCalled();
    expect(setCurrentTime.mock.calls[setCurrentTime.mock.calls.length - 1]?.[0]).toBeGreaterThan(30);
  });

  it("bases repeated scrub moves on the initial time", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();
    let currentTime = 30;

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
        setCurrentTime(value);
      },
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 104,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 130,
      clientY: 104,
    });

    expect(setCurrentTime.mock.calls.map(([value]) => value)).toEqual([32, 33]);
  });

  it("seeks backward on left swipe", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 30,
      set: setCurrentTime,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 95,
      clientY: 104,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 95,
      clientY: 104,
    });

    expect(setCurrentTime).toHaveBeenCalled();
    expect(setCurrentTime.mock.calls[setCurrentTime.mock.calls.length - 1]?.[0]).toBeLessThan(30);
  });

  it("shows a brightness overlay while adjusting brightness", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器");
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    // Default brightness must not force every decoded frame through a CSS filter.
    expect(video).not.toHaveStyle({ filter: "brightness(1)" });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 80,
      clientY: 200,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 80,
      clientY: 280,
    });

    expect(screen.getByLabelText("播放手势提示")).toBeInTheDocument();
    expect(screen.getByText(/亮度/)).toBeInTheDocument();
    expect(video).toHaveStyle({ filter: "brightness(0.8)" });
  });

  it("shows a volume overlay while adjusting volume", () => {
    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 780,
      clientY: 200,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 780,
      clientY: 120,
    });

    expect(screen.getByLabelText("播放手势提示")).toBeInTheDocument();
    expect(screen.getByText(/音量/)).toBeInTheDocument();
  });

  it("doubles the current playback rate while long pressing", async () => {
    vi.useFakeTimers();
    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setRate = vi.fn();
    Object.defineProperty(video, "playbackRate", {
      configurable: true,
      get: () => 1,
      set: setRate,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(setRate).toHaveBeenCalledWith(2);

    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    expect(setRate).toHaveBeenLastCalledWith(1);
    vi.useRealTimers();
  });

  it("keeps an effective smart rate separate from the base rate during long press", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const gestureLayer = screen.getByLabelText("课程视频手势层");
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setRate = vi.fn();
      let rateValue = 1.5;
      let pitchValue = true;
      Object.defineProperty(video, "playbackRate", {
        configurable: true,
        get: () => rateValue,
        set: (value: number) => {
          rateValue = value;
          setRate(value);
        },
      });
      Object.defineProperty(video, "preservesPitch", {
        configurable: true,
        get: () => pitchValue,
        set: (value: boolean) => {
          pitchValue = value;
        },
      });

      fireEvent.pointerDown(gestureLayer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      // 1.5x 已是叠加后的有效速度；Apple 播放内核长按仍封顶 2x。
      expect(setRate).toHaveBeenLastCalledWith(2);
      expect(pitchValue).toBe(false);
      // 临时快进不能污染控制栏里的基础倍速。
      expect(screen.getByRole("button", { name: "倍速，当前 1.0x" })).toBeInTheDocument();

      fireEvent.pointerUp(gestureLayer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      expect(setRate).toHaveBeenLastCalledWith(1.5);
      expect(pitchValue).toBe(true);
      expect(screen.getByRole("button", { name: "倍速，当前 1.0x" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rebuild the empty smart-rate plan while transcripts are pending", async () => {
    localStorage.setItem("smart-rate", "on");
    vi.mocked(ipc.transcripts.list).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      renderPlayer();
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByLabelText("课程视频播放器")).toBeInTheDocument();
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
        "Maximum update depth exceeded",
      );
    } finally {
      consoleError.mockRestore();
      localStorage.removeItem("smart-rate");
    }
  });

  it("seeks +5s on a short right-arrow tap (committed on release)", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setCurrentTime = vi.fn();
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 100,
      set: setCurrentTime,
    });

    fireEvent.keyDown(window, { key: "ArrowRight" });
    // 需要区分长短按：短按的 seek 在松键时提交。
    expect(setCurrentTime).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: "ArrowRight" });
    expect(setCurrentTime).toHaveBeenCalledWith(105);
  });

  it("fast-forwards at 2x while the right arrow is held and restores on release", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setCurrentTime = vi.fn();
      const setRate = vi.fn();
      let rateValue = 1;
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => 100,
        set: setCurrentTime,
      });
      Object.defineProperty(video, "playbackRate", {
        configurable: true,
        get: () => rateValue,
        set: (v: number) => {
          rateValue = v;
          setRate(v);
        },
      });
      // 变速不变调在扫描期间要临时关掉（WKWebView 切倍速时重建变调管线会卡顿）。
      let pitchValue = true;
      Object.defineProperty(video, "preservesPitch", {
        configurable: true,
        get: () => pitchValue,
        set: (v: boolean) => {
          pitchValue = v;
        },
      });

      fireEvent.keyDown(window, { key: "ArrowRight" });
      // 系统 auto-repeat 的 keydown 不应打断长按流程。
      fireEvent.keyDown(window, { key: "ArrowRight", repeat: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });

      expect(setRate).toHaveBeenCalledWith(2);
      expect(pitchValue).toBe(false);
      expect(screen.getByText("2x 快进中")).toBeInTheDocument();

      fireEvent.keyUp(window, { key: "ArrowRight" });
      expect(setRate).toHaveBeenLastCalledWith(1);
      expect(pitchValue).toBe(true);
      // 长按结束不追加短按的 +5s。
      expect(setCurrentTime).not.toHaveBeenCalled();
      expect(screen.queryByText("2x 快进中")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rewinds continuously while the left arrow is held", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setCurrentTime = vi.fn();
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => 100,
        set: setCurrentTime,
      });

      fireEvent.keyDown(window, { key: "ArrowLeft" });
      await act(async () => {
        // 200ms 进入扫描后再过 2 个回退周期（各 200ms）。
        await vi.advanceTimersByTimeAsync(200 + 410);
      });

      expect(setCurrentTime).toHaveBeenCalledTimes(2);
      expect(setCurrentTime).toHaveBeenCalledWith(100 - 0.8);
      expect(screen.getByText("快退中")).toBeInTheDocument();

      fireEvent.keyUp(window, { key: "ArrowLeft" });
      setCurrentTime.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      // 松开后扫描停止、也不补 ±5s。
      expect(setCurrentTime).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows placing the caption at the very bottom without forced lift and slices long segments into single-line timed clauses", async () => {
    localStorage.setItem(
      "caption-box",
      JSON.stringify({ left: 0.08, top: 0.86, width: 0.84, height: 0.14 }),
    );
    vi.mocked(ipc.transcripts.list).mockResolvedValueOnce([
      {
        id: 1,
        video_id: "video-1",
        segment_idx: 0,
        start_ms: 0,
        end_ms: 20000,
        text: "其实一个命盘里面这些不会只是符号你往往会看到它们一直都出现在你的日常生活当中如果你很会去对应这些符号你已经很熟了你会发现马上看得出来这个能量就是命盘的哪个能量",
      },
    ]);
    act(() => usePlayer.getState().setCurrentMs(1000));

    renderPlayer(false);

    const firstClause = await screen.findByText("其实一个命盘里面这些不会只是符号");
    const group = firstClause.closest(".group") as HTMLElement;
    expect(group.style.transform).toBe("");
    expect(group.style.top).toBe("86%");

    // 推进播放时间后，字幕自动切换到后续单行短句，绝不一次性堆叠三行。
    act(() => usePlayer.getState().setCurrentMs(18500));
    expect(await screen.findByText("这个能量就是命盘的哪个能量")).toBeInTheDocument();
  });

  it("auto-hides desktop controls after 3s of stillness even when the mouse rests on the control bar, without synthetic mousemove flicker", async () => {
    vi.useFakeTimers();
    try {
      const { container } = renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const hudWrap = container.querySelector(".ca-player-hud-wrap") as HTMLElement;
      const stage = screen.getByLabelText("课程视频舞台");
      expect(hudWrap).toBeTruthy();

      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      fireEvent.play(video);
      fireEvent.click(screen.getByRole("button", { name: "全屏" }));

      fireEvent.mouseMove(hudWrap, { clientX: 420, clientY: 680 });
      expect(hudWrap.className).toContain("opacity-100");
      expect(hudWrap.className).not.toContain("pointer-events-none");

      // 鼠标停在控制栏上静置满 3 秒，同样自动隐藏消失。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(hudWrap.className).toContain("opacity-0");
      expect(hudWrap.className).toContain("pointer-events-none");

      // 浏览器因 pointer-events:none 触发的同坐标合成 mousemove 不会把控制栏闪回来。
      fireEvent.mouseMove(stage, { clientX: 420, clientY: 680 });
      expect(hudWrap.className).toContain("opacity-0");

      // 鼠标真实移动后立即重新唤出控制栏，再静置 3 秒再次隐藏。
      fireEvent.mouseMove(stage, { clientX: 425, clientY: 675 });
      expect(hudWrap.className).toContain("opacity-100");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      expect(hudWrap.className).toContain("opacity-0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies constant plateau rate per mark, smooth zero-jump ±1.5 dB asymptotic volume transitions without pumping, and cognitive-load rate protection on key spans", async () => {
    vi.mocked(ipc.playbackMarks.list).mockResolvedValueOnce([
      {
        id: 1,
        video_id: "video-1",
        start_ms: 10_000,
        end_ms: 18_000,
        kind: "filler",
        label: "",
      },
      {
        id: 2,
        video_id: "video-1",
        start_ms: 25_000,
        end_ms: 65_000,
        kind: "filler",
        label: "",
      },
      {
        id: 3,
        video_id: "video-1",
        start_ms: 70_000,
        end_ms: 78_000,
        kind: "key",
        label: "核心定理推导",
      },
    ]);

    act(() => usePlayer.getState().setCurrentMs(0));
    renderPlayer(false);
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const normalVol = Number(Math.pow(10, -1.5 / 20).toFixed(4)); // ~0.8414 (-1.5 dB headroom)

    // 1) 短无用段（10s~18s，8s）：单段恒定 1.5x（不反复改 playbackRate），入段起点 10s 从 0 dB 无跳变起步，中段轻柔过渡（不冲顶 -1.5 dB 防忽大忽低），出段前恢复正常音量。
    await act(async () => {
      usePlayer.getState().setCurrentMs(10_000);
    });
    await waitFor(() => {
      expect(video.playbackRate).toBe(1.5);
    });
    expect(video.preservesPitch).toBe(true);
    expect(video.volume).toBeCloseTo(normalVol, 3);
    expect(await screen.findByText(/可略 · 1\.5×/)).toBeInTheDocument();

    // 模拟 AVPlayer 在刚进入无用段并切换倍速时 currentTime 轻微回跳到 9.2s（< 2.5s）：
    // 播放器应保持在当前无用段内，不来回震荡重播。
    await act(async () => {
      usePlayer.getState().setCurrentMs(9_200);
    });
    expect(video.playbackRate).toBe(1.5);

    // 触发浏览器原生 volumechange 事件不应把调制后的有效音量写回基础 volume。
    fireEvent.volumeChange(video);

    // 短无用段中段（14.5s）：温和压低音量（但因时长仅 8s，不会猛压到 -1.5 dB 极限），倍速恒定 1.5x。
    await act(async () => {
      usePlayer.getState().setCurrentMs(14_500);
    });
    expect(video.playbackRate).toBe(1.5);
    expect(video.volume).toBeLessThan(normalVol);
    expect(video.volume).toBeGreaterThan(normalVol * Math.pow(10, -1.0 / 20));

    // 短无用段结束前（17.8s）：平滑恢复正常音量，倍速保持恒定 1.5x。
    await act(async () => {
      usePlayer.getState().setCurrentMs(17_800);
    });
    expect(video.volume).toBeCloseTo(normalVol, 3);
    expect(video.playbackRate).toBe(1.5);

    // 走出短无用段到 18.3s 后，若 AVPlayer 因倍速切换回跳 1.2s 到 17.1s，不应重新进入刚播完的无用段造成重复播放。
    await act(async () => {
      usePlayer.getState().setCurrentMs(18_300);
    });
    expect(video.playbackRate).toBe(1);
    await act(async () => {
      usePlayer.getState().setCurrentMs(17_100);
    });
    expect(video.playbackRate).toBe(1);

    // 2) 长无用段（25s~65s，持续 40s）：全程恒定 1.5x（0 次段内变速），音量丝滑趋近 -1.5 dB 并在平台期保持稳定。
    await act(async () => {
      usePlayer.getState().setCurrentMs(43_000);
    });
    expect(video.playbackRate).toBe(1.5);
    expect(video.preservesPitch).toBe(true);
    const plateauVol = video.volume;
    expect(plateauVol).toBeLessThan(normalVol * Math.pow(10, -1.2 / 20));
    expect(plateauVol).toBeGreaterThanOrEqual(normalVol * Math.pow(10, -1.5 / 20) - 1e-3);

    // 平台期内（43s -> 52s）音量保持恒定，不反复触发修改。
    await act(async () => {
      usePlayer.getState().setCurrentMs(52_000);
    });
    expect(video.playbackRate).toBe(1.5);
    expect(video.volume).toBeCloseTo(plateauVol, 4);

    // 3) 长无用段即将进入普通内容之前（63.5s 恢复过渡 -> 64.8s 已恢复）：音量丝滑恢复至 normalVol。
    await act(async () => {
      usePlayer.getState().setCurrentMs(63_500);
    });
    expect(video.volume).toBeGreaterThan(plateauVol);
    expect(video.volume).toBeLessThan(normalVol);

    await act(async () => {
      usePlayer.getState().setCurrentMs(64_800);
    });
    expect(video.volume).toBeCloseTo(normalVol, 3);
    expect(video.playbackRate).toBe(1.5);

    // 4) 进入普通内容（67s）：保持正常基准音量与 1x 倍速，无音量跳变。
    await act(async () => {
      usePlayer.getState().setCurrentMs(67_000);
    });
    expect(video.playbackRate).toBe(1);
    expect(video.volume).toBeCloseTo(normalVol, 3);

    // 5) 重点段（70s~78s）：常速且正常语速下保持 1.0x 原速；若用户处于 1.5x 高速看课，进入重点段自动回落至 1.0x 认知舒适区；音量从 0 dB 丝滑提升并在出段前恢复。
    fireEvent.click(screen.getByRole("button", { name: /^倍速，当前/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5x" }));
    expect(video.playbackRate).toBe(1.5);

    await act(async () => {
      usePlayer.getState().setCurrentMs(70_000);
    });
    expect(await screen.findByText(/重点 · 核心定理推导 · 1×/)).toBeInTheDocument();
    expect(video.playbackRate).toBe(1);
    expect(video.preservesPitch).toBe(true);
    expect(video.volume).toBeCloseTo(normalVol, 3); // 70.0s 入段起点 0 dB 零跳变

    await act(async () => {
      usePlayer.getState().setCurrentMs(74_500);
    });
    expect(video.playbackRate).toBe(1);
    expect(video.volume).toBeGreaterThan(normalVol * Math.pow(10, 0.6 / 20));
    expect(video.volume).toBeLessThanOrEqual(1.0);

    // 6) 重点段结束前（77.8s 已恢复）与回到普通内容（80s）：到达普通内容前平滑恢复正常音量，出段后回到用户选的 1.5x。
    await act(async () => {
      usePlayer.getState().setCurrentMs(77_800);
    });
    expect(video.volume).toBeCloseTo(normalVol, 3);

    await act(async () => {
      usePlayer.getState().setCurrentMs(80_000);
    });
    expect(video.playbackRate).toBe(1.5);
    expect(video.volume).toBeCloseTo(normalVol, 3);
  });

  it("plays a big filler block at a fixed 3x while a small filler block stays gentle", async () => {
    const transcript = Array.from({ length: 24 }, (_, i) => {
      const start = i * 10_000;
      return {
        id: i + 1,
        video_id: "video-1",
        segment_idx: i,
        start_ms: start,
        end_ms: start + 9_400,
        text: "今天讲生年四化的四化",
      };
    });
    // 开场整块寒暄：4 句，超过「>3 句」阈值。
    transcript[0].text = "能听到吗？能看到我的画面吗？";
    transcript[1].text = "先签到，帮我扣个1";
    transcript[2].text = "稍等一下，马上开始讲课";
    // 40~50s：一句话八个字，够不上阈值。
    transcript[4].text = "等我一下，马上开始";

    vi.mocked(ipc.transcripts.list).mockResolvedValueOnce(transcript);
    vi.mocked(ipc.playbackMarks.list).mockResolvedValueOnce([
      {
        id: 1,
        video_id: "video-1",
        start_ms: 0,
        end_ms: 30_000,
        kind: "filler",
        label: "",
      },
      {
        id: 2,
        video_id: "video-1",
        start_ms: 40_000,
        end_ms: 50_000,
        kind: "filler",
        label: "",
      },
    ]);

    act(() => usePlayer.getState().setCurrentMs(0));
    renderPlayer(false);
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;

    // 大块无用内容：整块固定 3×，角标如实显示速度。
    await act(async () => {
      usePlayer.getState().setCurrentMs(15_000);
    });
    await waitFor(() => {
      expect(video.playbackRate).toBe(3);
    });
    expect(await screen.findByText(/可略 · 3×/)).toBeInTheDocument();

    // 块内后段仍是 3×：整块一个速度，段内不反复变档。
    await act(async () => {
      usePlayer.getState().setCurrentMs(25_000);
    });
    expect(video.playbackRate).toBe(3);

    // 走出无用块回到普通内容：回到用户选的基准倍速，不留残留 3×。
    await act(async () => {
      usePlayer.getState().setCurrentMs(35_000);
    });
    expect(video.playbackRate).toBe(1);

    // 小块无用内容：仍走原来的轻度快略，不会被误判成大块。
    await act(async () => {
      usePlayer.getState().setCurrentMs(45_000);
    });
    await waitFor(() => {
      expect(video.playbackRate).toBeGreaterThan(1);
    });
    expect(video.playbackRate).toBeLessThan(3);
  });

  describe("attention mode", () => {
    const fillerLesson = () => {
      const transcript = Array.from({ length: 24 }, (_, i) => {
        const start = i * 10_000;
        return {
          id: i + 1,
          video_id: "video-1",
          segment_idx: i,
          start_ms: start,
          end_ms: start + 9_400,
          text: "今天讲生年四化的四化",
        };
      });
      transcript[0].text = "能听到吗？能看到我的画面吗？";
      transcript[1].text = "先签到，帮我扣个1";
      transcript[2].text = "稍等一下，马上开始讲课";
      vi.mocked(ipc.transcripts.list).mockResolvedValueOnce(transcript);
      vi.mocked(ipc.playbackMarks.list).mockResolvedValueOnce([
        { id: 1, video_id: "video-1", start_ms: 0, end_ms: 30_000, kind: "filler", label: "" },
      ]);
    };
    const trackCurrentTime = (video: HTMLVideoElement) => {
      let currentTime = 15;
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => currentTime,
        set: (value: number) => {
          currentTime = value;
        },
      });
      return () => currentTime;
    };

    afterEach(() => {
      useAttentionPrefs.getState().setMode("standard");
    });

    it("off mode keeps the user's own rate inside a skippable block and hides the badge", async () => {
      useAttentionPrefs.getState().setMode("off");
      fillerLesson();
      act(() => usePlayer.getState().setCurrentMs(0));
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      await screen.findByTestId("attention-map");
      await act(async () => {
        usePlayer.getState().setCurrentMs(15_000);
      });
      expect(video.playbackRate).toBe(1);
      expect(screen.queryByText(/可略 · /)).not.toBeInTheDocument();
    });

    it("the badge's skip button jumps to the end of the block and can be undone", async () => {
      fillerLesson();
      act(() => usePlayer.getState().setCurrentMs(0));
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const currentTime = trackCurrentTime(video);
      await act(async () => {
        usePlayer.getState().setCurrentMs(15_000);
      });
      expect(await screen.findByText(/可略 · 3×/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "跳过" }));
      // 落点是这块可略内容的末尾（已对齐到句间空隙）。
      expect(currentTime()).toBeGreaterThanOrEqual(29);
      expect(currentTime()).toBeLessThanOrEqual(30);
      expect(await screen.findByText(/已跳过这一段，省下 1[45] 秒/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
      expect(currentTime()).toBe(15);
    });

    it("aggressive mode skips a skippable block on its own while playing", async () => {
      useAttentionPrefs.getState().setMode("aggressive");
      fillerLesson();
      act(() => usePlayer.getState().setCurrentMs(0));
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const currentTime = trackCurrentTime(video);
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await screen.findByTestId("attention-map");
      await act(async () => {
        usePlayer.getState().setCurrentMs(15_000);
      });
      await waitFor(() => expect(currentTime()).toBeGreaterThanOrEqual(29));
      expect(await screen.findByText(/已跳过可略段/)).toBeInTheDocument();
    });

    it("marking the current part as key with the shortcut saves an override", async () => {
      const setOverride = vi.fn().mockResolvedValue([
        { id: 1, video_id: "video-1", start_ms: 0, end_ms: 30_000, kind: "key" },
      ]);
      (ipc.playbackMarks as Record<string, unknown>).setOverride = setOverride;
      try {
        fillerLesson();
        act(() => usePlayer.getState().setCurrentMs(0));
        renderPlayer(false);
        await screen.findByTestId("attention-map");
        await act(async () => {
          usePlayer.getState().setCurrentMs(15_000);
        });
        await screen.findByText(/可略 · 3×/);
        fireEvent.keyDown(window, { key: "z" });
        expect(setOverride).toHaveBeenCalledWith("video-1", 0, expect.any(Number), "key");
        expect(await screen.findByText(/已标为重点/)).toBeInTheDocument();
      } finally {
        delete (ipc.playbackMarks as Record<string, unknown>).setOverride;
      }
    });
  });

  it("verifies scientific rate matrix, punctuation-free CPS, slew-limited volume, and nextMarkBoundaryMs across edge cases", async () => {
    const {
      buildAttentionZones,
      measureMarkSpeechCps,
      nextMarkBoundaryMs,
      resolveMarkPlaybackRate,
      resolvePlaybackMarks,
      smoothPlaybackRateStep,
      smoothVolumeStep,
      spokenSyllableCount,
    } = await import("@/lib/playbackMarks");

    // 标点符号不虚增发音音节数；全大写缩写按字母计音节，英文单词按音节折算
    expect(spokenSyllableCount("“那么，我们今天来讲一下：PPT！”")).toBe(13);
    const cpsWithHeavyPunct = measureMarkSpeechCps(
      { start_ms: 0, end_ms: 5_000 },
      [{ start_ms: 0, end_ms: 5_000, text: "“核心结论：第一，天动地不动；第二，生年四化！”" }],
    );
    expect(cpsWithHeavyPunct).toBeCloseTo(17 / 5, 2);

    // 常速 1.0x 下正常语速（3.4 CPS）重点段保持 1.0x，高语速（4.5 CPS）重点段温和降至 0.9x
    const keyMark = { start_ms: 0, end_ms: 6_000, kind: "key" as const, label: "定理" };
    expect(resolveMarkPlaybackRate(keyMark, { baseRate: 1.0, cps: 3.4 })).toBe(1.0);
    expect(resolveMarkPlaybackRate(keyMark, { baseRate: 1.0, cps: 4.5 })).toBe(0.9);
    // 慢速 0.75x 下重点段保持 0.75x，绝不反向提速
    expect(resolveMarkPlaybackRate(keyMark, { baseRate: 0.75, cps: 3.4 })).toBe(0.75);

    // 无用段在 2.0x 下保持 2.0x 不倒挂，在 1.25x 下按比例提速至 1.7x
    const fillerMark = { start_ms: 0, end_ms: 10_000, kind: "filler" as const, label: "" };
    expect(resolveMarkPlaybackRate(fillerMark, { baseRate: 2.0, cps: 3.6 })).toBe(2.0);
    expect(resolveMarkPlaybackRate(fillerMark, { baseRate: 1.25, cps: 3.6 })).toBe(1.7);

    // 巡航段（cruise）：常速 1.0x 下根据语速自动控制在 1.0x~1.25x 之间（绝不超过 1.25x）
    const cruiseMark = { start_ms: 0, end_ms: 30_000, kind: "cruise" as const, label: "" };
    expect(resolveMarkPlaybackRate(cruiseMark, { baseRate: 1.0, cps: 4.1 })).toBe(1.0);
    expect(resolveMarkPlaybackRate(cruiseMark, { baseRate: 1.0, cps: 3.5 })).toBe(1.15);
    expect(resolveMarkPlaybackRate(cruiseMark, { baseRate: 1.0, cps: 2.8 })).toBe(1.25);

    // 单步最大 ΔRate <= 0.35x 软步进：1.8x -> 1.0x 不会一次性跳变 0.8x
    expect(smoothPlaybackRateStep(1.8, 1.0)).toBe(1.45);
    expect(smoothPlaybackRateStep(1.45, 1.0)).toBe(1.1);
    expect(smoothPlaybackRateStep(1.1, 1.0)).toBe(1.0);

    // 一阶分贝变化率限制器：单步不超过 0.35 dB，消除突变
    const stepped = smoothVolumeStep(0.7, 1.0, 0.35);
    const steppedDb = 20 * Math.log10(stepped / 0.7);
    expect(steppedDb).toBeCloseTo(0.35, 1);

    // 离散边界查找：准确返回下一个起点或当前标记终点
    const marks = [
      { start_ms: 10_000, end_ms: 18_000, kind: "filler" as const, label: "" },
      { start_ms: 30_000, end_ms: 36_000, kind: "key" as const, label: "重点" },
    ];
    expect(nextMarkBoundaryMs(marks, 5_000)).toBe(10_000);
    expect(nextMarkBoundaryMs(marks, 12_000)).toBe(18_000);
    expect(nextMarkBoundaryMs(marks, 20_000)).toBe(30_000);
    expect(nextMarkBoundaryMs(marks, 40_000)).toBeNull();

    // 宏观三级注意力分区（buildAttentionZones）：合并课前候场、剔除 <8s 碎词、将重点钉扩窗为完整推导焦点区并自动生成巡航区
    const courseSegments = Array.from({ length: 24 }, (_, idx) => {
      const start = idx * 10_000;
      const end = start + 9_400; // 600ms 句间呼吸停顿供 snapToSentenceGap 对齐
      if (idx === 0) return { segment_idx: idx, start_ms: start, end_ms: end, text: "哈喽，声音画面正常扣1" };
      if (idx === 1) return { segment_idx: idx, start_ms: start, end_ms: end, text: "再等一下晚到的同学，马上开始" };
      if (idx === 2) return { segment_idx: idx, start_ms: start, end_ms: end, text: "好，我们正式开始讲课，今天讲核心概念" };
      if (idx === 8) return { segment_idx: idx, start_ms: start, end_ms: start + 2_400, text: "这个" }; // 2.4s 单字停顿不应成为无用段
      if (idx === 12) return { segment_idx: idx, start_ms: start, end_ms: end, text: "最重要的一点是：核心公式的推导逻辑必须掌握" };
      return { segment_idx: idx, start_ms: start, end_ms: end, text: "接下来我们结合具体案例详细展开说明这一节的常规推导步骤" };
    });
    const resolvedRaw = resolvePlaybackMarks(
      [
        { start_ms: 0, end_ms: 9_400, kind: "filler", label: "开场寒暄" },
        { start_ms: 80_000, end_ms: 82_400, kind: "filler", label: "" }, // 2.4s 碎词应被剔除
        { start_ms: 120_000, end_ms: 126_000, kind: "key", label: "核心公式" },
      ],
      courseSegments,
    );
    expect(resolvedRaw.some((m) => m.kind === "filler" && m.end_ms - m.start_ms < 8_000)).toBe(false);
    // 开场候场（0~20s）被完整聚合
    expect(resolvedRaw[0]).toMatchObject({ kind: "filler", start_ms: 0, end_ms: 19_400 });

    const zones = buildAttentionZones({
      rawMarks: resolvedRaw,
      overviewKeyMarks: [{ start_ms: 120_000, end_ms: 126_000, kind: "key", label: "核心公式" }],
      segments: courseSegments,
    });
    const keyZones = zones.filter((z) => z.kind === "key");
    const cruiseZones = zones.filter((z) => z.kind === "cruise");
    expect(keyZones.length).toBe(1);
    expect(keyZones[0]!.end_ms - keyZones[0]!.start_ms).toBeGreaterThanOrEqual(45_000);
    expect(cruiseZones.length).toBeGreaterThanOrEqual(2);
  });
});


