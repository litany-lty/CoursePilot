import {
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

export type SidebarDestination =
  | "library"
  | "dashboard"
  | "queue"
  | "settings"
  | "recycle"
  | "dev";

/** 展开侧栏的共享状态：上部目的地、底部全局动作都从这里取。 */
export type SidebarNavState = {
  /** 当前目的地的来源页；回收站/开发者工具属于次级入口，不占用主目的地高亮。 */
  active: SidebarDestination;
  queueCount: number;
  assistantActive: boolean;
  theme: "light" | "dark";
  themeToggleLabel: string;
  onSelectDestination: (destination: "library" | "dashboard" | "queue") => void;
  onOpenSettings: () => void;
  onOpenRecycleBin: () => void;
  onToggleAssistant: () => void;
  onToggleTheme: () => void;
};

/** 展开侧栏的上部目的地。只表示「去哪里」，不承载导入/删除等对象动作。 */
export function SidebarNav({
  active,
  queueCount,
  onSelectDestination,
  hasSelectedCourse = false,
}: Pick<SidebarNavState, "active" | "queueCount" | "onSelectDestination"> & {
  /** 下方「我的课程」已选中某门课时，顶部「课程库」不再叠第二道绿色高亮胶囊（#02） */
  hasSelectedCourse?: boolean;
}) {
  const { t } = useTranslation();
  const destinations = [
    {
      key: "library" as const,
      label: t("nav.destinations.courses"),
      Icon: IconShelfArchive,
    },
    {
      key: "dashboard" as const,
      label: t("nav.destinations.study"),
      Icon: IconStudyChronicle,
    },
    {
      key: "queue" as const,
      label: t("nav.destinations.tasks"),
      Icon: IconInkMillQueue,
      badge: queueCount,
    },
  ];

  return (
    <nav aria-label={t("nav.sidebarNav")} className="ca-side-nav">
      {destinations.map(({ key, label, Icon, badge }) => {
        const isCurrent = active === key;
        const isVisuallyActive =
          isCurrent && !(key === "library" && hasSelectedCourse);
        return (
          <button
            key={key}
            type="button"
            aria-label={label}
            aria-current={isCurrent ? "page" : undefined}
            className={`ca-nav-item ca-side-dest ${isVisuallyActive ? "active" : ""}`}
            onClick={() => onSelectDestination(key)}
          >
            <Icon className="ic h-[18px] w-[18px]" aria-hidden="true" />
            <span className="nm">{label}</span>
            {badge ? <span className="ca-side-badge">{badge}</span> : null}
          </button>
        );
      })}
    </nav>
  );
}

/** 展开侧栏底部：助手、主题、回收站与设置；设置是目的地，其余是全局动作。 */
export function SidebarActions({
  active,
  assistantActive,
  theme,
  themeToggleLabel,
  onOpenSettings,
  onOpenRecycleBin,
  onToggleAssistant,
  onToggleTheme,
}: Pick<
  SidebarNavState,
  | "active"
  | "assistantActive"
  | "theme"
  | "themeToggleLabel"
  | "onOpenSettings"
  | "onOpenRecycleBin"
  | "onToggleAssistant"
  | "onToggleTheme"
>) {
  const { t } = useTranslation();

  return (
    <div className="ca-side-footer">
      <button
        type="button"
        aria-label={t("nav.askAi")}
        aria-pressed={assistantActive}
        className={`ca-nav-item ca-side-dest ca-side-dest-ai ${assistantActive ? "active" : ""}`}
        onClick={onToggleAssistant}
      >
        <IconScholarAi className="ic h-[18px] w-[18px]" aria-hidden="true" />
        <span className="nm">{t("nav.askAi")}</span>
        <kbd aria-hidden="true" className="ca-side-kbd">⌘J</kbd>
      </button>
      <button
        type="button"
        aria-label={themeToggleLabel}
        className="ca-nav-item ca-side-dest"
        onClick={onToggleTheme}
      >
        {theme === "light" ? (
          <IconMoonSeal className="ic h-[18px] w-[18px]" aria-hidden="true" />
        ) : (
          <IconSunSeal className="ic h-[18px] w-[18px]" aria-hidden="true" />
        )}
        <span className="nm">{themeToggleLabel}</span>
      </button>
      <button
        type="button"
        aria-label={t("nav.recycleBin")}
        aria-current={active === "recycle" ? "page" : undefined}
        className={`ca-nav-item ca-side-dest ${active === "recycle" ? "active" : ""}`}
        onClick={onOpenRecycleBin}
      >
        <IconPaperBasket className="ic h-[18px] w-[18px]" aria-hidden="true" />
        <span className="nm">{t("nav.recycleBin")}</span>
      </button>
      <button
        type="button"
        aria-label={t("nav.settings")}
        aria-current={active === "settings" || active === "dev" ? "page" : undefined}
        className={`ca-nav-item ca-side-dest ${active === "settings" || active === "dev" ? "active" : ""}`}
        onClick={onOpenSettings}
      >
        <IconStudioSlider className="ic h-[18px] w-[18px]" aria-hidden="true" />
        <span className="nm">{t("nav.destinations.settings")}</span>
      </button>
    </div>
  );
}
