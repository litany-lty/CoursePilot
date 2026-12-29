import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BINDINGS, useShortcuts } from "@/stores/shortcuts";
import { ShortcutsSection } from "./sections/ShortcutsSection";

describe("ShortcutsSection", () => {
  beforeEach(() => {
    localStorage.clear();
    useShortcuts.setState({ bindings: { ...DEFAULT_BINDINGS } });
  });

  it("names the action that loses a key when a shortcut is reassigned", () => {
    render(<ShortcutsSection />);

    fireEvent.click(
      screen.getByRole("button", { name: /^设置「静音」快捷键/ }),
    );
    fireEvent.keyDown(window, { key: "k" });

    expect(screen.getByRole("status")).toHaveTextContent(
      "该键原先绑定「播放 / 暂停」",
    );
    expect(useShortcuts.getState().bindings.playPause).toBe("");
    expect(useShortcuts.getState().bindings.mute).toBe("k");
  });

  it("does not show a conflict notice for an unused key", () => {
    render(<ShortcutsSection />);

    fireEvent.click(
      screen.getByRole("button", { name: /^设置「静音」快捷键/ }),
    );
    fireEvent.keyDown(window, { key: "q" });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(useShortcuts.getState().bindings.mute).toBe("q");
  });
});
