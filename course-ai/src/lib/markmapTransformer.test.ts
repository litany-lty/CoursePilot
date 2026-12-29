import { describe, expect, it } from "vitest";
import { createMarkmapTransformer } from "./markmapTransformer";

describe("createMarkmapTransformer", () => {
  it("把混进脑图的 HTML 标签当文字，不生成可执行的元素", () => {
    const { root } = createMarkmapTransformer().transform(
      "# 王阳明\n\n- 立志<img src=x onerror=alert(1)>\n- <script>alert(2)</script>知行合一",
    );
    const json = JSON.stringify(root);
    expect(json).not.toContain("<img");
    expect(json).not.toContain("<script");
    expect(json).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("普通的 Markdown 照常解析成层级", () => {
    // markmap 的节点内容是 HTML 片段，中文会编码成实体，比较前先还原成文字。
    const text = (html: string | undefined) =>
      new DOMParser().parseFromString(html ?? "", "text/html").body.textContent;
    const { root } = createMarkmapTransformer().transform("# 课程\n\n## 第一章\n\n- 要点");
    expect(text(root.content)).toBe("课程");
    expect(text(root.children?.[0]?.content)).toBe("第一章");
    expect(text(root.children?.[0]?.children?.[0]?.content)).toBe("要点");
  });
});
