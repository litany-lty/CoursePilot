import { FolderPlus, Loader2, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { Modal } from "@/ui/dialog";
import type { Course } from "@/lib/types";

/** 全局「导入」先选目标课程，再进入既有的导入菜单。
 *  先选目标可以避免取消文件选择时留下空课程；新建课程也只在用户明确点击时发生。 */
export function GlobalImportDialog({
  open,
  courses,
  creating,
  onClose,
  onChoose,
  onCreateCourse,
}: {
  open: boolean;
  courses: Course[];
  creating: boolean;
  onClose: () => void;
  onChoose: (courseId: string) => void;
  onCreateCourse: () => Promise<Course | null>;
}) {
  const { t } = useTranslation();
  const choseCourseRef = useRef(false);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("import.globalTitle")}
      description={t("import.globalDescription")}
      size="md"
      returnFocusTo={
        choseCourseRef.current
          ? () => {
              choseCourseRef.current = false;
              return null;
            }
          : undefined
      }
      headerAction={
        <IconButton
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
          className="ca-touch-44 h-8 w-8 rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
        >
          <X className="h-4 w-4" />
        </IconButton>
      }
    >
      <div className="mt-4 flex flex-col gap-1.5">
        {courses.length === 0 ? (
          <p className="rounded-lg bg-[var(--surface-card-hover)] px-3 py-2.5 text-sm text-[var(--text-muted)]">
            {t("import.globalNoCourses")}
          </p>
        ) : (
          <>
            <div className="text-xs font-semibold text-[var(--text-muted)]">
              {t("import.globalChooseCourse")}
            </div>
            {courses.map((course) => (
              <button
                key={course.id}
                type="button"
                className="ca-touch-44 flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-[var(--surface-card-hover)]"
                onClick={() => {
                  choseCourseRef.current = true;
                  onChoose(course.id);
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-[var(--text-strong)]">
                    {course.name}
                  </span>
                  <span className="block text-xs text-[var(--text-muted)]">
                    {t("library.courseVideos", { count: course.video_count })}
                  </span>
                </span>
              </button>
            ))}
          </>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-faint)] pt-3">
        <Button
          variant="outline"
          disabled={creating}
          onClick={() =>
            void onCreateCourse().then((course) => {
              if (course) {
                choseCourseRef.current = true;
                onChoose(course.id);
              }
            })
          }
        >
          {creating ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <FolderPlus className="h-4 w-4" />
          )}
          {t("import.globalNewCourse")}
        </Button>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t("common.cancel")}
        </Button>
      </div>
    </Modal>
  );
}
