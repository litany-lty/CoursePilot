import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppRail } from "./AppRail";

function baseProps(overrides: Partial<Parameters<typeof AppRail>[0]> = {}) {
  return {
    view: "library" as const,
    sidebarExpanded: true,
    onExpandSidebar: vi.fn(),
    queueOpen: false,
    queueCount: 0,
    onToggleQueue: vi.fn(),
    onOpenDashboard: vi.fn(),
    assistantActive: false,
    onToggleAssistant: vi.fn(),
    theme: "light" as const,
    themeToggleLabel: "切换到夜晚模式",
    onToggleTheme: vi.fn(),
    onOpenRecycleBin: vi.fn(),
    onOpenSettings: vi.fn(),
    onBackToLibrary: vi.fn(),
    onGoLibraryHome: vi.fn(),
    ...overrides,
  };
}

function renderRail(overrides: Partial<Parameters<typeof AppRail>[0]> = {}) {
  return { ...render(<AppRail {...baseProps(overrides)} />), props: baseProps(overrides) };
}

describe("AppRail", () => {
  it("renders the toolbar navigation with all global entries", () => {
    renderRail();
    expect(screen.getByRole("navigation", { name: "工具栏" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "学习" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换助手" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "回收站" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "设置" })).toBeInTheDocument();
  });

  it("library view: logo goes to the course hub; no expand button when expanded", () => {
    const onGoLibraryHome = vi.fn();
    renderRail({ view: "library", sidebarExpanded: true, onGoLibraryHome });
    fireEvent.click(screen.getByRole("button", { name: "回到课程库首页" }));
    expect(onGoLibraryHome).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "展开侧栏" })).not.toBeInTheDocument();
  });

  it("workbench view: logo goes back to library; expand button shown when collapsed", () => {
    const onBackToLibrary = vi.fn();
    renderRail({ view: "workbench", sidebarExpanded: false, onBackToLibrary });
    fireEvent.click(screen.getByRole("button", { name: "返回课程库" }));
    expect(onBackToLibrary).toHaveBeenCalledTimes(1);
    const expand = screen.getByRole("button", { name: "展开侧栏" });
    fireEvent.click(expand);
  });

  it("shows the tasks entry with badge in every view", () => {
    renderRail({ view: "library", queueCount: 3, queueOpen: true });
    const queue = screen.getByRole("button", { name: "任务" });
    expect(queue).toHaveClass("active");
    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("keeps the tasks destination available in the workbench view", () => {
    renderRail({ view: "workbench" });
    expect(screen.getByRole("button", { name: "任务" })).toBeInTheDocument();
  });

  it("reflects assistant active state and toggles it", () => {
    const onToggleAssistant = vi.fn();
    renderRail({ assistantActive: true, onToggleAssistant });
    const btn = screen.getByRole("button", { name: "切换助手" });
    expect(btn).toHaveClass("active");
    fireEvent.click(btn);
    expect(onToggleAssistant).toHaveBeenCalledTimes(1);
  });

  it("toggles the theme from the rail button", () => {
    const onToggleTheme = vi.fn();
    renderRail({ onToggleTheme });
    fireEvent.click(screen.getByRole("button", { name: "切换到夜晚模式" }));
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
  });

  it("shows the sun icon when theme is dark", () => {
    renderRail({ theme: "dark", themeToggleLabel: "切换到夜晚模式" });
    expect(screen.getByRole("button", { name: "切换到夜晚模式" })).toBeInTheDocument();
  });

  it("expands sidebar when clicking the active page icon while collapsed, and switches directly when clicking another page icon", () => {
    const onExpandSidebar = vi.fn();
    const onOpenDashboard = vi.fn();
    const onGoLibraryHome = vi.fn();
    renderRail({
      view: "library",
      active: "dashboard",
      sidebarExpanded: false,
      onExpandSidebar,
      onOpenDashboard,
      onGoLibraryHome,
    });

    // 当前在「学习」页：点「学习」图标应展开侧栏，不重复触发切换
    const dashboardBtn = screen.getByRole("button", { name: "学习" });
    expect(dashboardBtn).toHaveClass("active");
    fireEvent.click(dashboardBtn);
    expect(onExpandSidebar).toHaveBeenCalledTimes(1);
    expect(onOpenDashboard).not.toHaveBeenCalled();

    // 点其他页面（「课程库」）图标应直接切换，不展开侧栏
    fireEvent.click(screen.getByRole("button", { name: "回到课程库首页" }));
    expect(onGoLibraryHome).toHaveBeenCalledTimes(1);
    expect(onExpandSidebar).toHaveBeenCalledTimes(1);
  });
});