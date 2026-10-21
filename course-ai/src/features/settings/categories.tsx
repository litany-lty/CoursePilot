/** 设置分类：路由参数 `/settings/$category` 的取值即这里的键。 */
import { type ReactNode } from "react";
import { Terminal } from "lucide-react";
import {
  IconBellChime,
  IconCourseFolio,
  IconKeyboardJade,
  IconPaletteSeal,
  IconScholarAi,
  IconSlideDeck,
  IconWaveScroll,
} from "@/ui/icons/QuickLearningIcons";

export type SettingsCategory =
  | "appearance"
  | "study"
  | "shortcuts"
  | "storage"
  | "asr"
  | "llm"
  | "courseware"
  | "dev";

export const CATEGORY_META: Record<
  SettingsCategory,
  { i18nKey: string; icon: ReactNode; tint: string }
> = {
  appearance: { i18nKey: "settings.categories.appearance", icon: <IconPaletteSeal className="h-4 w-4" />, tint: "#235047" },
  study: { i18nKey: "settings.categories.study", icon: <IconBellChime className="h-4 w-4" />, tint: "#8A4F17" },
  shortcuts: { i18nKey: "settings.categories.shortcuts", icon: <IconKeyboardJade className="h-4 w-4" />, tint: "#3D6B5E" },
  storage: { i18nKey: "settings.categories.storage", icon: <IconCourseFolio className="h-4 w-4" />, tint: "#7D5B3F" },
  asr: { i18nKey: "settings.categories.asr", icon: <IconWaveScroll className="h-4 w-4" />, tint: "#3E5A6E" },
  llm: { i18nKey: "settings.categories.llm", icon: <IconScholarAi className="h-4 w-4" />, tint: "#563E68" },
  courseware: { i18nKey: "settings.categories.courseware", icon: <IconSlideDeck className="h-4 w-4" />, tint: "#8A4F17" },
  dev: { i18nKey: "settings.categories.dev", icon: <Terminal className="h-4 w-4" />, tint: "#5E645D" },
};

/** 分类的展示顺序。开发者分类只在宿主提供控制台入口时出现。 */
export const SETTINGS_CATEGORIES: SettingsCategory[] = [
  "appearance",
  "study",
  "shortcuts",
  "storage",
  "asr",
  "llm",
  "courseware",
  "dev",
];

export function isSettingsCategory(value: unknown): value is SettingsCategory {
  return typeof value === "string" && (SETTINGS_CATEGORIES as string[]).includes(value);
}
