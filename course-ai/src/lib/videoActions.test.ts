import { describe, expect, it } from "vitest";
import { batchPreprocessTargets, canRecorrect, preprocessingSummary } from "./videoActions";
import type { VideoListItem } from "@/lib/types";

function video(over: Partial<VideoListItem> = {}): VideoListItem {
  return {
    id: "v1",
    course_id: "c1",
    title: "第一讲",
    source_type: "bilibili",
    source_uri: null,
    file_path: "/v.mp4",
    duration_ms: 1000,
    width: null,
    height: null,
    order_index: 0,
    data_dir: "/data",
    processed_status: "pending",
    created_at: 0,
    has_transcript: false,
    ...over,
  };
}

describe("canRecorrect", () => {
  it("刚导入、还没处理的自带字幕视频不能纠错", () => {
    // 真实场景：B 站带字幕导入完成，状态还是「待处理」，一句文稿都没有。字幕标记是
    // 下载完当场写上的，只看它的话菜单会给出「重新纠错」——点下去必然失败，而这一项
    // 又是列表里唯一能触发「开始处理」的地方，视频就此卡死，怎么点都动不了。
    expect(canRecorrect(video({ subtitle_lang: "zh-Hans" }))).toBe(false);
  });

  it("字幕消化进库之后才可以只重跑纠错", () => {
    // 这类视频状态不一定是「已处理」（比如后续步骤失败，或处理中途取消过），
    // 但它的文稿是导入来的，重跑完整流程会丢掉自带字幕改用语音识别，既慢又更差。
    expect(
      canRecorrect(video({ subtitle_lang: "zh-Hans", has_transcript: true })),
    ).toBe(true);
  });

  it("处理完成的视频可以纠错", () => {
    expect(canRecorrect(video({ processed_status: "done", has_transcript: true }))).toBe(
      true,
    );
  });

  it("批量预处理只收未处理和失败的，跳过已完成、处理中和已在队列里的", () => {
    const videos = [
      video({ id: "pending" }),
      video({ id: "failed", processed_status: "failed" }),
      video({ id: "done", processed_status: "done" }),
      video({ id: "running", processed_status: "processing" }),
      video({ id: "queued-pending" }),
    ];
    expect(
      batchPreprocessTargets(videos, new Set(["queued-pending"])).map((item) => item.id),
    ).toEqual(["pending", "failed"]);
  });

  it("既没有文稿也没有字幕标记的，只能从头处理", () => {
    expect(canRecorrect(video())).toBe(false);
    // 状态写着已处理但库里没有文稿（处理失败后状态没回滚等）也一样：没得可纠。
    expect(canRecorrect(video({ processed_status: "done" }))).toBe(false);
  });
});


describe("preprocessing summary", () => {
  it("does not treat completed speech recognition as complete materials", () => {
    const summary = preprocessingSummary(video({ processed_status: "done", has_transcript: true }), {
      asr: { stage: "asr", status: "done", progress: 1 },
      chapters: { stage: "chapters", status: "failed", progress: 0, message: "parse error" },
    });
    expect(summary).toMatchObject({ status: "partial", failed: 1, completed: 1, stage: "chapters" });
  });

  it("includes partially completed lessons in the course batch", () => {
    const partial = video({ processed_status: "done", preprocessing: { status: "partial", completed: 9, total: 10, failed: 1, stage: "chapters", message: "parse error" } });
    expect(batchPreprocessTargets([partial], new Set())).toEqual([partial]);
    expect(batchPreprocessTargets([partial], new Set([partial.id]))).toEqual([]);
  });

  it("keeps the full summary when only one completed stage was pushed", () => {
    const snapshot = { status: "partial" as const, completed: 9, total: 10, failed: 0, stage: null, message: null };
    expect(preprocessingSummary(video({ preprocessing: snapshot }), {
      chapters: { stage: "chapters", status: "done", progress: 1 },
    })).toEqual(snapshot);
    expect(preprocessingSummary(video({ preprocessing: { ...snapshot, status: "done", completed: 10 } }), {
      chapters: { stage: "chapters", status: "done", progress: 1 },
    }).status).toBe("done");
  });

  it("shows an admitted retry as queued while old failed jobs are being refreshed", () => {
    const queued = video({ preprocessing: { status: "queued", completed: 1, total: 2, failed: 1, stage: "chapters", message: "old error" } });
    expect(preprocessingSummary(queued, {
      asr: { stage: "asr", status: "done", progress: 1 },
      chapters: { stage: "chapters", status: "failed", progress: 0 },
    }, true).status).toBe("queued");
  });

  it("keeps interrupted steps distinct from fully ready materials", () => {
    expect(preprocessingSummary(video(), {
      asr: { stage: "asr", status: "done", progress: 1 },
      chapters: { stage: "chapters", status: "canceled", progress: 0 },
    }).status).toBe("partial");
  });

  it("业务跳过的步骤不算欠活，不该劝用户继续处理", () => {
    // 自带字幕的视频抽音轨那步是「跳过」而不是完成。只数 done 的话，一条已经处理到头
    // 的视频会显示成部分完成、卡片给「继续处理」——点下去只会把整条捷径再空跑一遍，
    // 而且那次空跑正是留下「提取音频 处理中 1%」的那条路。
    const summary = preprocessingSummary(video({ processed_status: "done", has_transcript: true }), {
      audio: { stage: "audio", status: "canceled", progress: 0, message: "自带字幕，无需抽音轨" },
      asr: { stage: "asr", status: "done", progress: 1 },
      mindmap: { stage: "mindmap", status: "done", progress: 1 },
    });
    expect(summary).toMatchObject({ status: "done", completed: 3, total: 3 });
  });
});
