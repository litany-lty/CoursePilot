/** 单个视频的处理流水线与产物：任务、讲稿、AI 产物、课件、片段、导出、弹幕评论。 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AskEvent,
  Chapter,
  ChatMessage,
  Citation,
  Clip,
  CommentSection,
  DanmakuEntry,
  Job,
  LlmProfile,
  RagAnswer,
  Screenshot,
  Slide,
  TranscriptSegment,
  Video,
} from "../types";
import type {
  NoteVersion,
  SlidesProgress,
  SlidesExtractEvent,
  SlidesOcrProgress,
  SlidesOcrEvent,
  SlidesOcrOutcome,
  HandoutOutcome,
  HandoutProgress,
  TranslateProgress,
  TranslationRow,
} from "./types";

export const pipeline = {
  process: (videoId: string): Promise<void> =>
    invoke("cmd_process_video", { videoId }),
  processMany: (videoIds: string[]): Promise<void> =>
    invoke("cmd_process_videos", { videoIds }),
  cancel: (videoId: string): Promise<void> =>
    invoke("cmd_cancel_processing", { videoId }),
  cancelAll: (): Promise<void> => invoke("cmd_cancel_all_processing"),
  pause: (videoId: string): Promise<void> =>
    invoke("cmd_pause_processing", { videoId }),
  pauseAll: (): Promise<void> => invoke("cmd_pause_all_processing"),
  rerunStage: (videoId: string, stage: string): Promise<void> =>
    invoke("cmd_rerun_stage", { videoId, stage }),
  dismiss: (videoId: string): Promise<void> =>
    invoke("cmd_dismiss_processing_video", { videoId }),
  // 已有字幕时「仅重新纠错」：回到原始稿 + 重跑 AI 纠错，不重新识别。
  recorrect: (videoId: string): Promise<void> =>
    invoke("cmd_recorrect_transcript", { videoId }),
  jobs: (videoId: string): Promise<Job[]> =>
    invoke("cmd_list_jobs", { videoId }),
  active: (): Promise<Video[]> => invoke("cmd_list_processing_videos"),
};

export const playbackMarks = {
  list: (videoId: string) =>
    invoke<import("@/lib/playbackMarks").PlaybackMark[]>("cmd_list_playback_marks", { videoId }),
  mark: (videoId: string) =>
    invoke<import("@/lib/playbackMarks").PlaybackMark[]>("cmd_mark_playback", { videoId }),
  /** 用户手动纠正（标为重点 / 原速 / 可略），重新标记不会冲掉。 */
  overrides: (videoId: string) =>
    invoke<import("@/lib/attention").AttentionOverride[]>("cmd_list_attention_overrides", { videoId }),
  /** 设置一段的手动纠正（会替换与之重叠的旧纠正）；kind 为 null 表示恢复自动。返回最新列表。 */
  setOverride: (
    videoId: string,
    startMs: number,
    endMs: number,
    kind: import("@/lib/attention").AttentionOverrideKind | null,
  ) =>
    invoke<import("@/lib/attention").AttentionOverride[]>("cmd_set_attention_override", {
      videoId,
      startMs,
      endMs,
      kind,
    }),
  clearOverrides: (videoId: string) =>
    invoke<import("@/lib/attention").AttentionOverride[]>("cmd_clear_attention_overrides", { videoId }),
};

export type TranscriptReview = {
  video_id: string;
  topic: string;
  content_type: string;
  term_count: number;
  replacement_count: number;
};

export type SentenceOptimizeResult = {
  before_count: number;
  after_count: number;
  added_count: number;
};

export const transcripts = {
  list: (videoId: string): Promise<TranscriptSegment[]> =>
    invoke("cmd_list_transcripts", { videoId }),
  update: (segmentId: number, text: string): Promise<void> =>
    invoke("cmd_update_transcript", { segmentId, text }),
  optimizeSentences: (videoId: string): Promise<SentenceOptimizeResult> =>
    invoke("cmd_optimize_transcript_sentences", { videoId }),
  review: (videoId: string): Promise<TranscriptReview | null> =>
    invoke("cmd_get_transcript_review", { videoId }),
  runReview: (videoId: string): Promise<TranscriptReview> =>
    invoke("cmd_review_transcript", { videoId }),
};

export const translation = {
  /** 把讲稿翻成目标语言，返回新翻的句数。已翻且原文没变的句子会跳过。 */
  run: async (
    videoId: string,
    lang: string,
    requestId: string,
    onProgress?: (progress: TranslateProgress) => void,
  ): Promise<number> => {
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<{ type: "progress" } & TranslateProgress>(
      `translate:${requestId}`,
      (evt) => {
        if (evt.payload.type === "progress") onProgress?.(evt.payload);
      },
    );
    try {
      return await invoke<number>("cmd_translate_transcript", { videoId, lang, requestId });
    } finally {
      unlisten();
    }
  },
  cancel: (requestId: string): Promise<void> => invoke("cmd_cancel_translation", { requestId }),
  list: (videoId: string, lang: string): Promise<TranslationRow[]> =>
    invoke("cmd_get_translations", { videoId, lang }),
};

export const ai = {
  getProfiles: (): Promise<LlmProfile[]> => invoke("cmd_get_llm_profiles"),
  saveProfiles: (profilesJson: string, routingJson: string): Promise<void> =>
    invoke("cmd_save_llm_profiles", { profilesJson, routingJson }),
  setApiKey: (profileId: string, apiKey: string): Promise<void> =>
    invoke("cmd_set_api_key", { profileId, apiKey }),
  hasApiKey: (profileId: string): Promise<boolean> =>
    invoke("cmd_has_api_key", { profileId }),
  generate: (videoId: string, task: string): Promise<void> =>
    invoke("cmd_generate_ai", { videoId, task }),
  getChapters: (videoId: string): Promise<Chapter[]> =>
    invoke("cmd_get_chapters", { videoId }),
  getNotes: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_notes", { videoId }),
  // 哪些 AI 产物是基于旧讲稿生成的（改过字幕、重跑过纠错、补认了课件文字之后）。
  // 只用于标「已过期」，重不重跑由用户决定。
  staleArtifacts: (videoId: string): Promise<string[]> =>
    invoke("cmd_stale_ai_artifacts", { videoId }),
  getSummary: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_summary", { videoId }),
  saveNotes: (videoId: string, contentJson: string): Promise<void> =>
    invoke("cmd_save_notes", { videoId, contentJson }),
  // 笔记的历史版本（本机留底 + 每日启动快照），新的在前；只读，恢复由前端装回编辑器。
  noteVersions: (videoId: string): Promise<NoteVersion[]> =>
    invoke("cmd_list_note_versions", { videoId }),
  getQuiz: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_quiz", { videoId }),
  getMindmap: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_mindmap", { videoId }),
  ragQuery: (
    videoId: string,
    query: string,
    history: ChatMessage[] = [],
  ): Promise<RagAnswer> => invoke("cmd_rag_query", { videoId, query, history }),
  // scope ∈ {video, course, all}：course/all 跨视频检索问答，答案带来源引用（citations 事件）。
  ragQueryStream: async (
    videoId: string,
    scope: "video" | "course" | "all",
    query: string,
    history: ChatMessage[],
    requestId: string,
    onEvent: (e: AskEvent) => void,
  ): Promise<RagAnswer> => {
    // 命令会立刻返回、把流式活儿丢后台跑，事件（含最终 done / error）走全局事件实时到达。
    // 先注册监听再 invoke（避免漏掉早到的事件）；答案从 done 事件拿，不再靠命令返回值。
    let resolveAnswer!: (a: RagAnswer) => void;
    let rejectAnswer!: (e: unknown) => void;
    // 课程级问答的来源引用先于 done 事件到达，暂存后随最终答案一起交回。
    let citations: Citation[] = [];
    const answer = new Promise<RagAnswer>((res, rej) => {
      resolveAnswer = res;
      rejectAnswer = rej;
    });
    const unlisten = await listen<AskEvent>(`ask-stream:${requestId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "citations") {
        citations = e.citations;
        onEvent(e); // 同时转发给调用方，可在流式期间就展示出处
      } else if (e.type === "done") resolveAnswer({ answer: e.answer, citations });
      else if (e.type === "error") rejectAnswer(new Error(e.message));
      else onEvent(e);
    });
    try {
      // 命令本身只在「配置错误（未配 Profile 等）」时才 reject。
      await invoke("cmd_rag_query_stream", { videoId, scope, query, history, requestId });
      return await answer;
    } catch (err) {
      rejectAnswer(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  cancelRagQuery: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_rag_query", { requestId }),
  // scope ∈ {video, course, all}：course/all 跨视频，引用带来源视频。
  searchTranscript: (
    videoId: string,
    scope: "video" | "course" | "all",
    query: string,
  ): Promise<Citation[]> =>
    invoke("cmd_search_transcript", { videoId, scope, query }),
};

export const slides = {
  // threshold 为单块亮度差门槛；null/省略表示让后端按画面噪声自估。
  // 给了 requestId 才有进度事件与可取消；不给就是一发到底（老行为）。
  extract: async (
    videoId: string,
    threshold?: number | null,
    requestId?: string,
    onProgress?: (progress: SlidesProgress) => void,
  ): Promise<number> => {
    if (!requestId) return invoke("cmd_extract_slides", { videoId, threshold });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<SlidesExtractEvent>(
      `slides-extract:${requestId}`,
      (evt) => {
        if (evt.payload.type === "progress") onProgress?.(evt.payload);
      },
    );
    try {
      return await invoke<number>("cmd_extract_slides", { videoId, threshold, requestId });
    } finally {
      unlisten();
    }
  },
  // 取消进行中的提取：采样会杀掉 ffmpeg、截图会在下一页前停下，库里的旧课件页不动。
  cancelExtract: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_slides_extract", { requestId }),
  // 识别课件页上的文字。已认过的页跳过（force 为真时全部重认）。
  ocr: async (
    videoId: string,
    requestId?: string,
    force?: boolean,
    onProgress?: (progress: SlidesOcrProgress) => void,
  ): Promise<SlidesOcrOutcome> => {
    if (!requestId) return invoke("cmd_ocr_slides", { videoId, force });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<SlidesOcrEvent>(`slides-ocr:${requestId}`, (evt) => {
      if (evt.payload.type === "progress") onProgress?.(evt.payload);
    });
    try {
      return await invoke<SlidesOcrOutcome>("cmd_ocr_slides", { videoId, requestId, force });
    } finally {
      unlisten();
    }
  },
  // 取消进行中的识别：已认出文字的页留在库里，下次接着认。
  cancelOcr: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_slides_ocr", { requestId }),
  list: (videoId: string): Promise<Slide[]> =>
    invoke("cmd_get_slides", { videoId }),
  capture: (videoId: string, atMs: number): Promise<Screenshot> =>
    invoke("cmd_capture_frame", { videoId, atMs }),
  screenshots: (videoId: string): Promise<Screenshot[]> =>
    invoke("cmd_get_screenshots", { videoId }),
  // 原始二进制（后端 ipc::Response），不是 JSON 数字数组。
  image: (videoId: string, imagePath: string): Promise<ArrayBuffer> =>
    invoke("cmd_read_slide_image", { videoId, imagePath }),
};

export const clips = {
  list: (videoId: string): Promise<Clip[]> =>
    invoke("cmd_list_clips", { videoId }),
  add: (
    videoId: string,
    startMs: number,
    endMs: number,
    note: string,
  ): Promise<Clip> =>
    invoke("cmd_add_clip", { videoId, startMs, endMs, note }),
  update: (
    id: number,
    startMs: number,
    endMs: number,
    note: string,
  ): Promise<void> =>
    invoke("cmd_update_clip", { id, startMs, endMs, note }),
  delete: (id: number): Promise<void> => invoke("cmd_delete_clip", { id }),
};

export const exporting = {
  subtitles: (videoId: string, format: "srt" | "vtt"): Promise<string> =>
    invoke("cmd_export_subtitles", { videoId, format }),
  notes: (videoId: string, contentMarkdown?: string): Promise<string> =>
    invoke("cmd_export_notes", { videoId, contentMarkdown }),
  quiz: (videoId: string): Promise<string> =>
    invoke("cmd_export_quiz", { videoId }),
  mindmap: (videoId: string): Promise<string> =>
    invoke("cmd_export_mindmap", { videoId }),
  /**
   * 讲义 HTML：每页课件配讲解要点。`open` 时桌面端导出后直接用浏览器打开（自动弹打印框）。
   *
   * 三两百页的讲义要跑二三十次模型请求，所以给了 `requestId` 就按批次收进度，
   * 并且可以用 `cancelHandout` 停掉：点一下「讲义」之后界面不能只剩一句静止的
   * 「生成讲义中…」。
   */
  handout: async (
    videoId: string,
    options: { useAi: boolean; english: boolean; open: boolean },
    requestId?: string,
    onProgress?: (progress: HandoutProgress) => void,
  ): Promise<HandoutOutcome> => {
    if (!requestId) return invoke("cmd_export_handout", { videoId, ...options });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<HandoutProgress>(`handout:${requestId}`, (evt) =>
      onProgress?.(evt.payload),
    );
    try {
      return await invoke<HandoutOutcome>("cmd_export_handout", {
        videoId,
        ...options,
        requestId,
      });
    } finally {
      unlisten();
    }
  },
  /** 停掉在跑的讲义提炼：已提炼的页留着，剩下的按讲稿摘录排。 */
  cancelHandout: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_handout", { requestId }),
  /** 保存前端画好的分享图（PNG base64）。videoId 为 null 时存进通用分享目录（学习周报）。 */
  shareImage: (
    videoId: string | null,
    fileName: string,
    pngBase64: string,
    open: boolean,
  ): Promise<string> =>
    invoke("cmd_save_share_image", { videoId, fileName, pngBase64, open }),
};

export const danmaku = {
  // 库里没有且是在线 B 站视频时，后端会先在线抓一次并缓存（尽力而为）。
  list: (videoId: string): Promise<DanmakuEntry[]> =>
    invoke("cmd_get_danmaku", { videoId }),
  comments: (videoId: string): Promise<CommentSection> =>
    invoke("cmd_get_comments", { videoId }),
};
