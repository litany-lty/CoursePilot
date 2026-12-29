import { Transformer } from "markmap-lib";

/**
 * 脑图用的 markmap 解析器，统一关掉原始 HTML。
 *
 * 脑图 Markdown 由大模型按字幕、课件 OCR 和视频标题写成，这些内容都来自网上。
 * markmap-lib 默认让 markdown-it 原样输出 HTML，markmap-view 再把节点内容写进
 * innerHTML：混进来的一段 <img src=x onerror=…> 就能在应用里执行脚本。
 * 关掉后标签按文字显示；KaTeX 等插件自己生成的 HTML 不受影响。
 */
export function createMarkmapTransformer(): Transformer {
  const transformer = new Transformer();
  // 测试里常把 markmap-lib 整个 mock 掉，那时没有 md。
  transformer.md?.set({ html: false });
  return transformer;
}
