import { useTranslation } from "react-i18next";
import { changeLanguage } from "@/i18n";
import { useTheme, type ThemePref } from "@/stores/theme";
import { Select, Group, Row, StackRow } from "@/features/settings/primitives";

/** 外观：主题（浅色 / 深色 / 跟随系统）与界面语言。v2「静场」采用固定语义色板，不再提供强调色取色器。 */
const THEME_OPTIONS: { key: ThemePref; i18nKey: string }[] = [
  { key: "light", i18nKey: "settings.theme.light" },
  { key: "dark", i18nKey: "settings.theme.dark" },
  { key: "auto", i18nKey: "settings.theme.auto" },
];

type PalettePreview = {
  bg: string;
  side: string;
  panel: string;
  line: string;
  primary: string;
  active: string;
  coverA: string;
  coverB: string;
};

const LIGHT_PREVIEW: PalettePreview = {
  bg: "#f8f7f4",
  side: "#f2efe9",
  panel: "#ffffff",
  line: "#e8e4dc",
  primary: "#1f3a3d",
  active: "#e6efea",
  coverA: "#344b48",
  coverB: "#5c4b61",
};

const DARK_PREVIEW: PalettePreview = {
  bg: "#121311",
  side: "#181a17",
  panel: "#1a1c19",
  line: "#282b27",
  primary: "#d8e6e2",
  active: "#233834",
  coverA: "#344b48",
  coverB: "#806b4a",
};

function MiniWindow({ c }: { c: PalettePreview }) {
  return (
    <span className="relative block h-full w-full overflow-hidden" style={{ background: c.bg }}>
      {/* 左侧雾面导航栏 */}
      <span
        className="absolute bottom-1.5 left-1.5 top-1.5 w-5 rounded-[5px]"
        style={{ background: c.side, boxShadow: `inset 0 0 0 0.5px ${c.line}` }}
      >
        <span
          className="absolute left-1 right-1 top-1.5 h-1.5 rounded-[2px]"
          style={{ background: c.active }}
        />
        <span
          className="absolute left-1 top-4 h-1 w-2.5 rounded-full opacity-50"
          style={{ background: c.primary }}
        />
      </span>
      {/* 右侧主阅读区 + 课程封面缩略 */}
      <span
        className="absolute bottom-1.5 left-7 right-1.5 top-1.5 rounded-[5px]"
        style={{ background: c.panel, boxShadow: `inset 0 0 0 0.5px ${c.line}` }}
      >
        <span
          className="absolute left-1.5 top-1.5 h-1.5 w-6 rounded-full"
          style={{ background: c.primary }}
        />
        <span
          className="absolute left-1.5 top-4 h-5 w-5 rounded-[3px]"
          style={{ background: c.coverA }}
        />
        <span
          className="absolute left-8 top-4 h-5 w-5 rounded-[3px]"
          style={{ background: c.coverB }}
        />
      </span>
    </span>
  );
}

/** 外观主题的真实布局缩略预览（左雾面导航 + 右阅读面与专辑封面）。auto 用左浅右深斜分。 */
function ThemeMock({ pref }: { pref: ThemePref }) {
  if (pref === "auto") {
    return (
      <span className="relative block h-full w-full overflow-hidden">
        <span className="absolute inset-0">
          <MiniWindow c={LIGHT_PREVIEW} />
        </span>
        <span
          className="absolute inset-0"
          style={{ clipPath: "polygon(100% 0, 18% 100%, 100% 100%)" }}
        >
          <MiniWindow c={DARK_PREVIEW} />
        </span>
      </span>
    );
  }
  return <MiniWindow c={pref === "dark" ? DARK_PREVIEW : LIGHT_PREVIEW} />;
}

export function AppearanceSection() {
  const { t, i18n } = useTranslation();
  const themePref = useTheme((s) => s.pref);
  const setThemePref = useTheme((s) => s.setPref);

  return (
    <>
      <Group header={t("settings.appearance.themeGroup")}>
        <StackRow>
          <div className="flex flex-wrap gap-5">
            {THEME_OPTIONS.map((opt) => {
              const active = themePref === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setThemePref(opt.key)}
                  className="flex flex-col items-center gap-2"
                  aria-pressed={active}
                >
                  <span
                    className={`block h-16 w-24 overflow-hidden rounded-xl ring-2 transition ${
                      active
                        ? "ring-[var(--accent)]"
                        : "ring-[var(--border-subtle)] hover:ring-[var(--text-faint)]"
                    }`}
                  >
                    <ThemeMock pref={opt.key} />
                  </span>
                  <span
                    className={`text-xs ${
                      active
                        ? "font-medium text-[var(--text-strong)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {t(opt.i18nKey)}
                  </span>
                </button>
              );
            })}
          </div>
        </StackRow>
      </Group>

      <Group header={t("settings.appearance.language")}>
        <Row label={t("settings.appearance.language")} htmlFor="app-language">
          <Select
            id="app-language"
            value={i18n.language}
            onChange={(e) => changeLanguage(e.target.value)}
          >
            <option value="zh-CN">{t("settings.appearance.languageZh")}</option>
            <option value="en">{t("settings.appearance.languageEn")}</option>
          </Select>
        </Row>
      </Group>
    </>
  );
}
