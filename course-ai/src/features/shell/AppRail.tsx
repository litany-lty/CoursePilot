import {
  IconBrandQuickLearning,
  IconDrawerExpand,
  IconInkMillQueue,
  IconMoonSeal,
  IconPaperBasket,
  IconScholarAi,
  IconShelfArchive,
  IconStudioSlider,
  IconStudyChronicle,
  IconSunSeal,
} from "@/ui/icons/QuickLearningIcons";
import { useTranslation } from "react-i18next";
import type { SidebarDestination } from "./SidebarNav";

/**
 * 全局唯一常驻细 rail（桌面端折叠态渲染），接管所有全局动作：
 * 缩放后，点击「当前所在页面」的图标即可展开侧栏；点击其他页面图标则直接切换页面，不展开侧栏。
 */
export function AppRail({
  view,
  active,
  sidebarExpanded,
  onExpandSidebar,
  queueOpen,
  queueCount,
  onToggleQueue,
  onOpenDashboard,
  assistantActive,
  onToggleAssistant,
  theme,
  themeToggleLabel,
  onToggleTheme,
  onOpenRecycleBin,
  onOpenSettings,
  onBackToLibrary,
  onGoLibraryHome,
}: {
  view: "library" | "workbench";
  active?: SidebarDestination;
  sidebarExpanded: boolean;
  onExpandSidebar: () => void;
  queueOpen: boolean;
  queueCount: number;
  onToggleQueue: () => void;
  onOpenDashboard: () => void;
  assistantActive: boolean;
  onToggleAssistant: () => void;
  theme: "dark" | "light";
  themeToggleLabel: string;
  onToggleTheme: () => void;
  onOpenRecycleBin: () => void;
  onOpenSettings: () => void;
  onBackToLibrary: () => void;
  onGoLibraryHome: () => void;
}) {
  const { t } = useTranslation();

  const inWorkbench = view === "workbench";
  const currentActive: SidebarDestination =
    active ?? (queueOpen ? "queue" : "library");
  const isLibraryActive = currentActive === "library";
  const isDashboardActive = currentActive === "dashboard";
  const isQueueActive = currentActive === "queue" || queueOpen;
  const isRecycleActive = currentActive === "recycle";
  const isSettingsActive =
    currentActive === "settings" || currentActive === "dev";

  return (
    <nav className="ca-rail" data-tauri-drag-region aria-label={t("nav.toolbar")}>
      <button
        className={`rail-logo ${!inWorkbench && isLibraryActive ? "active" : ""}`}
        data-tip={inWorkbench ? t("nav.backToLibrary") : t("nav.libraryHome")}
        aria-label={inWorkbench ? t("nav.backToLibrary") : t("nav.libraryHome")}
        aria-current={!inWorkbench && isLibraryActive ? "page" : undefined}
        onClick={() => {
          if (inWorkbench) {
            onBackToLibrary();
          } else if (!sidebarExpanded && isLibraryActive) {
            onExpandSidebar();
          } else {
            onGoLibraryHome();
          }
        }}
      >
        {inWorkbench ? (
          <IconShelfArchive className="h-[19px] w-[19px]" />
        ) : (
          <IconBrandQuickLearning className="h-[20px] w-[20px]" />
        )}
      </button>
      {inWorkbench && !sidebarExpanded && (
        <button
          className="rail-btn"
          data-tip={t("nav.expandSidebar")}
          aria-label={t("nav.expandSidebar")}
          onClick={onExpandSidebar}
        >
          <IconDrawerExpand className="h-5 w-5" />
        </button>
      )}
      <button
        className={`rail-btn ${isDashboardActive ? "active" : ""}`}
        data-tip={t("nav.destinations.study")}
        aria-label={t("nav.destinations.study")}
        aria-current={isDashboardActive ? "page" : undefined}
        onClick={() => {
          if (!sidebarExpanded && isDashboardActive) {
            onExpandSidebar();
          } else {
            onOpenDashboard();
          }
        }}
      >
        <IconStudyChronicle className="h-5 w-5" />
      </button>
      <button
        className={`rail-btn ${isQueueActive ? "active" : ""}`}
        data-tip={t("nav.destinations.tasks")}
        aria-label={t("nav.destinations.tasks")}
        aria-current={isQueueActive ? "page" : undefined}
        onClick={() => {
          if (!sidebarExpanded && isQueueActive && active !== undefined) {
            onExpandSidebar();
          } else {
            onToggleQueue();
          }
        }}
      >
        <IconInkMillQueue className="h-5 w-5" />
        {queueCount > 0 && <span className="rail-badge">{queueCount}</span>}
      </button>
      <button
        className={`rail-btn rail-btn-ai ${assistantActive ? "active" : ""}`}
        data-tip={t("assistant.toggleAssistant")}
        aria-label={t("assistant.toggleAssistant")}
        onClick={onToggleAssistant}
      >
        <IconScholarAi className="h-5 w-5" />
      </button>
      <div className="rail-sp" />
      <div className="rail-divider" aria-hidden="true" />
      <button
        className="rail-btn"
        data-tip={themeToggleLabel}
        aria-label={themeToggleLabel}
        onClick={onToggleTheme}
      >
        {theme === "light" ? (
          <IconMoonSeal className="h-5 w-5" />
        ) : (
          <IconSunSeal className="h-5 w-5" />
        )}
      </button>
      <button
        className={`rail-btn ${isRecycleActive ? "active" : ""}`}
        data-tip={t("nav.recycleBin")}
        aria-label={t("nav.recycleBin")}
        aria-current={isRecycleActive ? "page" : undefined}
        onClick={() => {
          if (!sidebarExpanded && isRecycleActive) {
            onExpandSidebar();
          } else {
            onOpenRecycleBin();
          }
        }}
      >
        <IconPaperBasket className="h-5 w-5" />
      </button>
      <button
        className={`rail-btn ${isSettingsActive ? "active" : ""}`}
        data-tip={t("nav.destinations.settings")}
        aria-label={t("nav.destinations.settings")}
        aria-current={isSettingsActive ? "page" : undefined}
        onClick={() => {
          if (!sidebarExpanded && isSettingsActive) {
            onExpandSidebar();
          } else {
            onOpenSettings();
          }
        }}
      >
        <IconStudioSlider className="h-5 w-5" />
      </button>
    </nav>
  );
}