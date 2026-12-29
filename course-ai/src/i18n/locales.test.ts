import { describe, expect, it } from "vitest";
import en from "./locales/en.json";
import zh from "./locales/zh-CN.json";

/** 叶子键列表；英文的复数形式（key_one / key_other）按 i18next 规则归到同一个键。 */
function keys(tree: unknown, prefix = ""): string[] {
  if (tree === null || typeof tree !== "object") return [prefix];
  return Object.entries(tree as Record<string, unknown>).flatMap(([key, value]) =>
    keys(value, prefix ? `${prefix}.${key}` : key),
  );
}

const normalize = (list: string[]) =>
  [...new Set(list.map((key) => key.replace(/_(zero|one|two|few|many|other)$/, "")))].sort();

describe("语言包", () => {
  it("中英文的键一一对应，新文案不会只在一种语言里出现", () => {
    const zhKeys = normalize(keys(zh));
    const enKeys = normalize(keys(en));
    expect(zhKeys.filter((key) => !enKeys.includes(key))).toEqual([]);
    expect(enKeys.filter((key) => !zhKeys.includes(key))).toEqual([]);
  });
});
