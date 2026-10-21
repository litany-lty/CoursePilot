import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** 可见品牌名必须覆盖用户能看到的每一条入口；技术标识（identifier、包名、
 *  存储键、工程 target）不随显示名变化。 */
const BRAND = "快学";

function read(relative: string): string {
  return readFileSync(resolve(relative), "utf8");
}

describe("可见品牌名", () => {
  it("HTML 文档标题使用新品牌", () => {
    expect(read("index.html")).toContain(`<title>${BRAND}</title>`);
  });

  it("Tauri 桌面窗口与安装包显示名使用新品牌，identifier 保持不变", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json")) as {
      productName: string;
      identifier: string;
      app: { windows: { title: string }[] };
    };
    expect(config.productName).toBe(BRAND);
    expect(config.app.windows[0].title).toBe(BRAND);
    expect(config.identifier).toBe("dev.courseai.app");
  });

  it("Android 桌面标签使用新品牌，包名不变", () => {
    const strings = read(
      "src-tauri/gen/android/app/src/main/res/values/strings.xml",
    );
    expect(strings).toContain(`<string name="app_name">${BRAND}</string>`);
    expect(strings).toContain(
      `<string name="main_activity_title">${BRAND}</string>`,
    );
    expect(read("src-tauri/gen/android/app/build.gradle.kts")).toContain(
      "dev.courseai.app",
    );
  });

  it("iOS 显示名使用新品牌，PRODUCT_NAME 与 bundle id 不变", () => {
    const project = read("src-tauri/gen/apple/project.yml");
    expect(project).toContain(`CFBundleDisplayName: ${BRAND}`);
    expect(project).toContain("PRODUCT_NAME: quick-learning");
    expect(project).toContain("PRODUCT_BUNDLE_IDENTIFIER: dev.courseai.app");
  });

  it("分享长图使用新品牌且不含旧 GitHub 仓库水印", () => {
    const shareCard = read("src/lib/shareCard/render.ts");
    expect(shareCard).toContain(`"${BRAND}"`);
    expect(shareCard).not.toContain("wansui976");
    expect(shareCard).not.toContain("CoursePilot");
  });
});
