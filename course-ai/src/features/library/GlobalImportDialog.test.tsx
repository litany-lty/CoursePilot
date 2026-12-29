import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Course } from "@/lib/types";
import { GlobalImportDialog } from "./GlobalImportDialog";

const course = {
  id: "course-1",
  name: "申论课程",
  root_path: "/tmp/c",
  cover_image: null,
  created_at: 1,
  updated_at: 1,
  video_count: 3,
} as Course;

function renderDialog(
  overrides: Partial<Parameters<typeof GlobalImportDialog>[0]> = {},
) {
  const props = {
    open: true,
    courses: [course],
    onClose: vi.fn(),
    onChoose: vi.fn(),
    onCreateCourse: vi.fn(),
    creating: false,
    ...overrides,
  };
  render(<GlobalImportDialog {...props} />);
  return props;
}

describe("GlobalImportDialog", () => {
  it("lists existing courses and imports into the chosen one", async () => {
    const props = renderDialog();
    const choice = await screen.findByRole("button", { name: /申论课程/ });
    expect(choice).toHaveTextContent("3 个视频");
    fireEvent.click(choice);
    expect(props.onChoose).toHaveBeenCalledWith("course-1");
  });

  it("creates a course only when asked, then imports into it", async () => {
    const created = { ...course, id: "course-2", name: "新课程" } as Course;
    const onCreateCourse = vi.fn().mockResolvedValue(created);
    const props = renderDialog({ onCreateCourse });

    fireEvent.click(screen.getByRole("button", { name: "新建课程并导入" }));

    await waitFor(() => expect(onCreateCourse).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(props.onChoose).toHaveBeenCalledWith("course-2"));
  });

  it("stays put when course creation is cancelled", async () => {
    const onCreateCourse = vi.fn().mockResolvedValue(null);
    const props = renderDialog({ onCreateCourse });

    fireEvent.click(screen.getByRole("button", { name: "新建课程并导入" }));
    await waitFor(() => expect(onCreateCourse).toHaveBeenCalledTimes(1));
    expect(props.onChoose).not.toHaveBeenCalled();
  });

  it("explains the empty state before any course exists", () => {
    renderDialog({ courses: [] });
    expect(screen.getByText(/还没有课程/)).toBeInTheDocument();
  });

  it("provides explicit close and cancel buttons without relying on Escape (D09)", () => {
    const props = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});
