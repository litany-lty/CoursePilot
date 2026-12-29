import { beforeEach, describe, expect, it } from "vitest";
import { useAttentionPrefs } from "./attentionPrefs";

describe("attentionPrefs", () => {
  beforeEach(() => {
    localStorage.clear();
    useAttentionPrefs.getState().resetSaved();
    useAttentionPrefs.setState({ mode: "standard" });
  });

  it("persists the attention mode", () => {
    useAttentionPrefs.getState().setMode("aggressive");
    expect(useAttentionPrefs.getState().mode).toBe("aggressive");
    expect(localStorage.getItem("quick-learning-attention-mode")).toBe("aggressive");
  });

  it("accumulates saved time but only publishes whole seconds", () => {
    const { addSavedMs } = useAttentionPrefs.getState();
    addSavedMs(400);
    expect(useAttentionPrefs.getState().savedMs).toBe(0);
    addSavedMs(700);
    expect(useAttentionPrefs.getState().savedMs).toBe(1_000);
    expect(Number(localStorage.getItem("quick-learning-attention-saved-ms"))).toBe(1_100);
  });

  it("never goes below zero when key zones cost more than fillers saved", () => {
    useAttentionPrefs.getState().addSavedMs(-5_000);
    expect(useAttentionPrefs.getState().savedMs).toBe(0);
  });
});
