import { describe, expect, it } from "vitest";
import {
  applyAttentionOverrides,
  attentionZoneRate,
  estimateAttentionTime,
  formatSavedDuration,
  overrideRangeAt,
  shouldAutoSkip,
  summarizeAttentionZones,
  upsertAttentionOverride,
  type AttentionOverride,
} from "./attention";
import { FILLER_FAST_PLAYBACK_RATE, markAt, type AttentionZone } from "./playbackMarks";

const zone = (start_ms: number, end_ms: number, kind: AttentionZone["kind"], extra: Partial<AttentionZone> = {}): AttentionZone => ({
  start_ms,
  end_ms,
  kind,
  label: "",
  cps: 3.6,
  ...extra,
});

const seg = (start_ms: number, end_ms: number, text = "这是一句正常的讲解内容") => ({ start_ms, end_ms, text });

describe("upsertAttentionOverride", () => {
  it("replaces anything it overlaps and keeps the list sorted", () => {
    const list: AttentionOverride[] = [
      { start_ms: 0, end_ms: 10_000, kind: "key" },
      { start_ms: 30_000, end_ms: 40_000, kind: "filler" },
    ];
    const next = upsertAttentionOverride(list, { start_ms: 5_000, end_ms: 20_000, kind: "normal" });
    expect(next).toEqual([
      { start_ms: 5_000, end_ms: 20_000, kind: "normal" },
      { start_ms: 30_000, end_ms: 40_000, kind: "filler" },
    ]);
  });

  it("with kind null only removes what it overlaps (restore automatic)", () => {
    const list: AttentionOverride[] = [{ start_ms: 0, end_ms: 10_000, kind: "key" }];
    expect(upsertAttentionOverride(list, { start_ms: 2_000, end_ms: 3_000, kind: null })).toEqual([]);
  });
});

describe("applyAttentionOverrides", () => {
  const zones = [zone(0, 30_000, "filler", { fastFiller: true }), zone(30_000, 90_000, "cruise"), zone(90_000, 150_000, "key")];

  it("returns machine zones untouched when there are no overrides", () => {
    expect(applyAttentionOverrides(zones, [])).toEqual(zones);
  });

  it("a normal override carves the machine zone out so that range plays at the user's own rate", () => {
    const out = applyAttentionOverrides(zones, [{ start_ms: 0, end_ms: 30_000, kind: "normal" }]);
    expect(out.map((z) => z.kind)).toEqual(["cruise", "key"]);
    expect(markAt(out, 10_000)).toBeNull();
  });

  it("key/filler overrides become user zones, split machine zones and never overlap", () => {
    const out = applyAttentionOverrides(zones, [
      { id: 7, start_ms: 50_000, end_ms: 70_000, kind: "key" },
      { start_ms: 100_000, end_ms: 150_000, kind: "filler" },
    ]);
    expect(out.map((z) => [z.start_ms, z.end_ms, z.kind, z.userSet ?? false])).toEqual([
      [0, 30_000, "filler", false],
      [30_000, 50_000, "cruise", false],
      [50_000, 70_000, "key", true],
      [70_000, 90_000, "cruise", false],
      [90_000, 100_000, "key", false],
      [100_000, 150_000, "filler", true],
    ]);
    expect(out.find((z) => z.userSet && z.kind === "filler")?.fastFiller).toBe(true);
    for (let i = 1; i < out.length; i += 1) expect(out[i].start_ms).toBeGreaterThanOrEqual(out[i - 1].end_ms);
  });

  it("drops slivers shorter than 3s left over after cutting", () => {
    const out = applyAttentionOverrides([zone(0, 21_000, "cruise")], [{ start_ms: 1_000, end_ms: 20_000, kind: "normal" }]);
    expect(out).toEqual([]);
  });

  it("when overrides overlap each other the later one wins", () => {
    const out = applyAttentionOverrides([], [
      { start_ms: 0, end_ms: 20_000, kind: "key" },
      { start_ms: 10_000, end_ms: 30_000, kind: "filler" },
    ]);
    expect(out.map((z) => z.kind)).toEqual(["filler"]);
  });
});

describe("attentionZoneRate", () => {
  it("off mode and gaps play at the user's own rate", () => {
    expect(attentionZoneRate(zone(0, 10_000, "filler", { fastFiller: true }), { baseRate: 1.25, mode: "off" })).toBe(1.25);
    expect(attentionZoneRate(null, { baseRate: 1.5, mode: "standard" })).toBe(1.5);
  });

  it("big filler blocks go 3× even on the Apple engine, key zones never exceed 1×", () => {
    expect(attentionZoneRate(zone(0, 30_000, "filler", { fastFiller: true }), { baseRate: 1, mode: "standard", appleEngine: true })).toBe(
      FILLER_FAST_PLAYBACK_RATE,
    );
    expect(attentionZoneRate(zone(0, 30_000, "key"), { baseRate: 1.5, mode: "standard" })).toBeLessThanOrEqual(1);
  });
});

describe("shouldAutoSkip", () => {
  it("only skips filler in aggressive mode", () => {
    expect(shouldAutoSkip(zone(0, 1, "filler"), "aggressive")).toBe(true);
    expect(shouldAutoSkip(zone(0, 1, "filler"), "standard")).toBe(false);
    expect(shouldAutoSkip(zone(0, 1, "key"), "aggressive")).toBe(false);
    expect(shouldAutoSkip(null, "aggressive")).toBe(false);
  });
});

describe("estimateAttentionTime", () => {
  const zones = [zone(0, 60_000, "filler", { fastFiller: true }), zone(60_000, 120_000, "key", { cps: 3 })];
  it("off saves nothing", () => {
    expect(estimateAttentionTime(zones, { baseRate: 1, mode: "off", durationMs: 600_000 })).toEqual({
      baseMs: 600_000,
      attentionMs: 600_000,
      savedMs: 0,
    });
  });

  it("standard: a 60s filler at 3× saves 40s; a key zone at 1× costs nothing at base 1×", () => {
    const est = estimateAttentionTime(zones, { baseRate: 1, mode: "standard", durationMs: 600_000 });
    expect(est.savedMs).toBeCloseTo(40_000, 0);
    expect(est.attentionMs).toBeCloseTo(560_000, 0);
  });

  it("aggressive skips the whole filler; slowing key zones down at 1.5× is subtracted", () => {
    const est = estimateAttentionTime(zones, { baseRate: 1.5, mode: "aggressive", durationMs: 600_000 });
    // 可略 60s 在 1.5× 下要 40s，跳过省 40s；重点 60s 从 1.5× 回到 ≤1×，多花至少 20s。
    expect(est.savedMs).toBeLessThanOrEqual(20_000 + 1);
    expect(est.savedMs).toBeGreaterThan(0);
    expect(est.baseMs).toBeCloseTo(400_000, 0);
  });

  it("clamps zones to the video duration", () => {
    const est = estimateAttentionTime([zone(0, 60_000, "filler", { fastFiller: true })], { baseRate: 1, mode: "aggressive", durationMs: 30_000 });
    expect(est.savedMs).toBe(30_000);
    expect(est.attentionMs).toBe(0);
  });
});

describe("summarizeAttentionZones", () => {
  it("counts key / filler / user zones", () => {
    expect(
      summarizeAttentionZones([zone(0, 10_000, "key"), zone(10_000, 40_000, "filler", { userSet: true }), zone(40_000, 90_000, "cruise")]),
    ).toEqual({ keyCount: 1, keyMs: 10_000, fillerCount: 1, fillerMs: 30_000, userCount: 1 });
  });
});

describe("overrideRangeAt", () => {
  it("uses the whole zone under the playhead", () => {
    expect(overrideRangeAt([zone(10_000, 50_000, "cruise")], [], 20_000)).toEqual({ start_ms: 10_000, end_ms: 50_000 });
  });

  it("outside any zone, takes about 20s of sentences from the current one", () => {
    const segs = [seg(0, 6_000), seg(6_000, 12_000), seg(12_000, 18_000), seg(18_000, 24_000), seg(24_000, 30_000)];
    expect(overrideRangeAt([], segs, 7_000)).toEqual({ start_ms: 6_000, end_ms: 30_000 });
  });

  it("returns null with nothing to anchor to", () => {
    expect(overrideRangeAt([], [], 1_000)).toBeNull();
  });
});

describe("formatSavedDuration", () => {
  const t = (key: string, opts?: Record<string, unknown>) => `${key}:${JSON.stringify(opts)}`;
  it("picks seconds, minutes or hours", () => {
    expect(formatSavedDuration(40_000, t)).toBe('attention.durationSeconds:{"count":40}');
    expect(formatSavedDuration(12 * 60_000, t)).toBe('attention.durationMinutes:{"count":12}');
    expect(formatSavedDuration(65 * 60_000, t)).toBe('attention.durationHoursMinutes:{"hours":1,"minutes":5}');
    expect(formatSavedDuration(120 * 60_000, t)).toBe('attention.durationHours:{"count":2}');
  });
});
