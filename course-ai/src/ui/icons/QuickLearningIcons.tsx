import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

/**
 * 「快学（Quick Learning）」双调流光图标系统（Apple Music Vibrancy & Duotone Icons）
 * 统一规范：24×24 视口，1.65px 圆润主线 + 18%~26% 双调高透光填充层。
 */

/** 1. 快学（Quick Learning）品牌徽标：流光播放棱镜 + 跃动声波书脊 + 灵动光点 */
export function IconBrandQuickLearning(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="5.2"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M9.6 7.65C9.6 6.82 10.52 6.33 11.21 6.79L16.58 10.34C17.2 10.75 17.2 11.65 16.58 12.06L11.21 15.61C10.52 16.07 9.6 15.58 9.6 14.75V7.65Z"
        fill="currentColor"
        fillOpacity="0.32"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M6.8 9.2V13.2"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <circle
        cx="17.2"
        cy="6.8"
        r="1.35"
        fill="var(--highlight-key-marker, #FF375F)"
      />
    </svg>
  );
}

/** 2. 博古架侧栏收起（左推竹帘） */
export function IconDrawerCollapse(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="4.5"
        width="17"
        height="15"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M3.5 7.5C3.5 5.84 4.84 4.5 6.5 4.5H9.5V19.5H6.5C4.84 19.5 3.5 18.16 3.5 16.5V7.5Z"
        fill="currentColor"
        fillOpacity="0.2"
      />
      <path
        d="M9.5 4.5V19.5"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M15.2 9.8L12.8 12L15.2 14.2"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 3. 博古架侧栏展开（右展竹帘） */
export function IconDrawerExpand(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="4.5"
        width="17"
        height="15"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M3.5 7.5C3.5 5.84 4.84 4.5 6.5 4.5H9.5V19.5H6.5C4.84 19.5 3.5 18.16 3.5 16.5V7.5Z"
        fill="currentColor"
        fillOpacity="0.2"
      />
      <path
        d="M9.5 4.5V19.5"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M13 9.8L15.4 12L13 14.2"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 4. 藏书阁（课程库）：三卷立册（两册直立 + 一册微倾玉简） */
export function IconShelfArchive(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="4"
        y="5"
        width="4.2"
        height="14.5"
        rx="1.3"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <rect
        x="9.6"
        y="4"
        width="4.2"
        height="15.5"
        rx="1.3"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M15.4 6.2L19.2 5.2C19.85 5.03 20.5 5.42 20.66 6.08L22 17.8C22.1 18.46 21.64 19.08 20.98 19.2L17.1 19.8C16.44 19.9 15.82 19.44 15.72 18.78L14.5 7.4C14.42 6.78 14.8 6.35 15.4 6.2Z"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 5. 研习志（学习面板）：日晷年轮与上升竹筹 */
export function IconStudyChronicle(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="4"
        width="17"
        height="16"
        rx="3.2"
        fill="currentColor"
        fillOpacity="0.14"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M8 15.5V12M12 15.5V8.5M16 15.5V10.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="12" cy="8.2" r="1.1" fill="currentColor" />
    </svg>
  );
}

/** 6. 工坊队列（任务中心）：卷轴匣与双层流转轨 */
export function IconInkMillQueue(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="4.5"
        y="4"
        width="15"
        height="16.5"
        rx="2.8"
        fill="currentColor"
        fillOpacity="0.15"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M8.5 4V6.2H15.5V4"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M8 10.5H16M8 14H13.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <circle cx="16" cy="14" r="1.25" fill="currentColor" />
    </svg>
  );
}

/** 7. 快学伴读（问 AI）：灵犀墨晶星轨（专属暮山紫点染） */
export function IconScholarAi(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M11.5 3.5L13.75 8.75L19 11L13.75 13.25L11.5 18.5L9.25 13.25L4 11L9.25 8.75L11.5 3.5Z"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M18.5 15.5L19.2 17.3L21 18L19.2 18.7L18.5 20.5L17.8 18.7L16 18L17.8 17.3L18.5 15.5Z"
        fill="currentColor"
      />
      <circle cx="18.2" cy="5.5" r="1.2" fill="currentColor" />
    </svg>
  );
}

/** 8. 朔望月相章（夜晚模式） */
export function IconMoonSeal(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M19.5 14.2A7.8 7.8 0 0 1 9.8 4.5a7.8 7.8 0 1 0 9.7 9.7Z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <circle cx="16.5" cy="6.5" r="1.1" fill="currentColor" fillOpacity="0.6" />
    </svg>
  );
}

/** 9. 暖日金轮章（白天模式） */
export function IconSunSeal(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="12"
        cy="12"
        r="4.5"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M12 3.5V5.5M12 18.5V20.5M3.5 12H5.5M18.5 12H20.5M6 6L7.4 7.4M16.6 16.6L18 18M18 6L16.6 7.4M7.4 16.6L6 18"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 10. 竹编字纸篓（回收站） */
export function IconPaperBasket(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.5 6.5H19.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M9 6.5V4.8C9 4.25 9.45 3.8 10 3.8H14C14.55 3.8 15 4.25 15 4.8V6.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M6.2 6.5L7.3 18.4C7.4 19.4 8.24 20.2 9.25 20.2H14.75C15.76 20.2 16.6 19.4 16.7 18.4L17.8 6.5"
        fill="currentColor"
        fillOpacity="0.15"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M10.2 10.5V16.2M13.8 10.5V16.2"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 11. 双轨玉衡滑尺（书房设置，告别工业齿轮） */
export function IconStudioSlider(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4 7.5H11M15.5 7.5H20M4 16.5H8.5M13 16.5H20"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <circle
        cx="13.2"
        cy="7.5"
        r="2.4"
        fill="currentColor"
        fillOpacity="0.24"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="10.8"
        cy="16.5"
        r="2.4"
        fill="currentColor"
        fillOpacity="0.24"
        stroke="currentColor"
        strokeWidth="1.65"
      />
    </svg>
  );
}

/** 12. 线装书函文件夹（我的课程专属图标） */
export function IconCourseFolio(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M3.75 7.2C3.75 5.98 4.73 5 5.95 5H9.6L11.5 7.1H18.05C19.27 7.1 20.25 8.08 20.25 9.3V17.3C20.25 18.52 19.27 19.5 18.05 19.5H5.95C4.73 19.5 3.75 18.52 3.75 17.3V7.2Z"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M7.5 13.5H16.5"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeOpacity="0.65"
      />
    </svg>
  );
}

/** 13. 司南导读罗盘（概览页签专属，彻底告别 Sparkles 混用） */
export function IconChapterCompass(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="12"
        cy="12"
        r="8.25"
        fill="currentColor"
        fillOpacity="0.15"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M15.2 8.8L13.3 13.3L8.8 15.2L10.7 10.7L15.2 8.8Z"
        fill="currentColor"
        fillOpacity="0.28"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
    </svg>
  );
}

/** 14. 朱批书页（文稿页签专属） */
export function IconManuscriptPage(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="2.8"
        fill="currentColor"
        fillOpacity="0.15"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M8.2 8.5V15.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M11.2 9H16M11.2 12H16M11.2 15H14.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 15. 素笺手札（笔记页签专属） */
export function IconBrushNote(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M14.5 4.5H7C5.62 4.5 4.5 5.62 4.5 7V17.5C4.5 18.88 5.62 20 7 20H16.5C17.88 20 19 18.88 19 17.5V10.5"
        fill="currentColor"
        fillOpacity="0.15"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M17.6 4.2C18.2 3.6 19.15 3.6 19.75 4.2C20.35 4.8 20.35 5.75 19.75 6.35L12.8 13.3L10 13.8L10.5 11L17.6 4.2Z"
        fill="currentColor"
        fillOpacity="0.28"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 16. 多宝格工具箱（工具页签专属） */
export function IconScholarToolbox(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="4"
        y="4"
        width="6.8"
        height="6.8"
        rx="1.8"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <rect
        x="13.2"
        y="4"
        width="6.8"
        height="6.8"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <rect
        x="4"
        y="13.2"
        width="6.8"
        height="6.8"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <rect
        x="13.2"
        y="13.2"
        width="6.8"
        height="6.8"
        rx="1.8"
        fill="currentColor"
        fillOpacity="0.22"
        stroke="currentColor"
        strokeWidth="1.65"
      />
    </svg>
  );
}

/** 17. 朱印考卷（练习 Quiz） */
export function IconQuizSeal(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="4.5"
        y="3.8"
        width="15"
        height="16.4"
        rx="2.6"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M9 12.2L11.1 14.3L15.4 9.8"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 18. 叠影画片（课件 Slides） */
export function IconSlideDeck(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="5.5"
        width="14.5"
        height="11"
        rx="2.2"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M7.5 19.2H18.2C19.47 19.2 20.5 18.17 20.5 16.9V8.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 19. 分枝竹脉（脑图 Mindmap） */
export function IconMindBough(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="6"
        cy="12"
        r="2.4"
        fill="currentColor"
        fillOpacity="0.25"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="18"
        cy="6.5"
        r="2.2"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="18"
        cy="17.5"
        r="2.2"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M8.4 11.2C11.5 10.2 12.5 7.2 15.8 6.8M8.4 12.8C11.5 13.8 12.5 16.8 15.8 17.2"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 20. 胶片锦集（片段 Clips） */
export function IconClipReel(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="6.5"
        cy="6.8"
        r="2.5"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="6.5"
        cy="17.2"
        r="2.5"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M8.6 8.3L19.5 18M19.5 6L8.6 15.7"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 21. 玉璧寻章（搜索 Search） */
export function IconLensSearch(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="11"
        cy="11"
        r="6.6"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M16 16L20.2 20.2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 22. 眉批研讨（评论 Comments） */
export function IconMarginComment(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.5 6.8C4.5 5.53 5.53 4.5 6.8 4.5H17.2C18.47 4.5 19.5 5.53 19.5 6.8V14.2C19.5 15.47 18.47 16.5 17.2 16.5H10.2L6.2 19.5V16.5H6.8C5.53 16.5 4.5 15.47 4.5 14.2V6.8Z"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M8.5 9.5H15.5M8.5 12.5H13"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 23. 星宿洛书图谱（课程知识点脉络） */
export function IconKnowledgeConstellation(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle
        cx="12"
        cy="6"
        r="2.4"
        fill="currentColor"
        fillOpacity="0.26"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="6.2"
        cy="16.8"
        r="2.2"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <circle
        cx="17.8"
        cy="16.8"
        r="2.2"
        fill="currentColor"
        fillOpacity="0.2"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M10.6 8L7.4 14.8M13.4 8L16.6 14.8M8.4 16.8H15.6"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </svg>
  );
}


/** 24. 卷轴入匣（导入课程/视频） */
export function IconImportScroll(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.5 14.5V17.2C4.5 18.47 5.53 19.5 6.8 19.5H17.2C18.47 19.5 19.5 18.47 19.5 17.2V14.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <rect
        x="6.5"
        y="15"
        width="11"
        height="3.2"
        rx="1.2"
        fill="currentColor"
        fillOpacity="0.18"
      />
      <path
        d="M12 4.5V14M12 14L8.5 10.5M12 14L15.5 10.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 25. 设置分类：丹青色板（外观） */
export function IconPaletteSeal(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M12 3.8a8.2 8.2 0 1 0 0 16.4c1.38 0 2.4-1.02 2.4-2.3 0-.6-.22-1.12-.58-1.54-.34-.4-.52-.9-.52-1.42 0-1.22 1-2.2 2.24-2.2H17a3.2 3.2 0 0 0 3.2-3.2C20.2 6.42 16.52 3.8 12 3.8Z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <circle cx="8.5" cy="10.2" r="1.15" fill="currentColor" />
      <circle cx="11.8" cy="7.8" r="1.15" fill="currentColor" />
      <circle cx="15.2" cy="9.8" r="1.15" fill="currentColor" />
    </svg>
  );
}

/** 26. 设置分类：清磬提醒（学习与提醒） */
export function IconBellChime(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M6.5 10.5a5.5 5.5 0 0 1 11 0c0 3.2 1.3 4.8 1.8 5.5H4.7c.5-.7 1.8-2.3 1.8-5.5Z"
        fill="currentColor"
        fillOpacity="0.18"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path
        d="M10 18.8a2.2 2.2 0 0 0 4 0"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 27. 设置分类：玉键阵列（快捷键） */
export function IconKeyboardJade(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="5.5"
        width="17"
        height="13"
        rx="2.6"
        fill="currentColor"
        fillOpacity="0.16"
        stroke="currentColor"
        strokeWidth="1.65"
      />
      <path
        d="M7.5 9.5H8.5M11.5 9.5H12.5M15.5 9.5H16.5M7.5 12.5H8.5M11.5 12.5H12.5M15.5 12.5H16.5M8.5 15.5H15.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 28. 设置分类：藏经声纹（语音识别 ASR） */
export function IconWaveScroll(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <rect
        x="3.5"
        y="4.5"
        width="17"
        height="15"
        rx="3.2"
        fill="currentColor"
        fillOpacity="0.14"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M7.5 12V12.01M10.5 9V15M13.5 7.5V16.5M16.5 10.2V13.8"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}
