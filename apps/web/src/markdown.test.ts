import { expect, test } from "vite-plus/test";
import { renderMarkdown } from "./markdown.ts";

test("parses CJK emphasis, strikethrough, and bare URL boundaries", () => {
  expect(
    renderMarkdown(
      "日本語**「太字」**と*（斜体）*。中文~~「删除」~~。한국어**「강조」**입니다。**https://example.com**、次へ。",
      "message",
    ),
  ).toEqual([
    '<p>日本語<strong>「太字」</strong>と<em>（斜体）</em>。中文<del>「删除」</del>。한국어<strong>「강조」</strong>입니다。<strong><a href="https://example.com">https://example.com</a></strong>、次へ。</p>',
  ]);
});

test("repairs incomplete formatting only when streaming and keeps unfinished links inert", () => {
  expect(renderMarkdown("文中**強調", "message", true)).toEqual([
    "<p>文中<strong>強調</strong></p>",
  ]);
  expect(renderMarkdown("文中**強調", "message")).toEqual(["<p>文中**強調</p>"]);
  expect(renderMarkdown("参照：[詳細](https://exa", "message", true)).toEqual([
    "<p>参照：詳細</p>",
  ]);
  expect(renderMarkdown("参照：[詳細](https://example.com)", "message", true)).toEqual([
    '<p>参照：<a href="https://example.com">詳細</a></p>',
  ]);
  expect(renderMarkdown("数式は$$未完", "message", true)).toEqual(["<p>数式は$$未完</p>"]);
});

test("renders GFM tables and disabled task checkboxes and resolves links across blocks", () => {
  const blocks = renderMarkdown(
    [
      "[Reference][site]",
      "- [x] checked\n- [ ] open",
      "| Field | Value |\n| --- | ---: |\n| One | 1 |",
      "[site]: https://example.com",
    ].join("\n\n"),
    "message",
  );
  expect(blocks).toHaveLength(3);
  expect(blocks[0]).toBe('<p><a href="https://example.com">Reference</a></p>');
  expect(blocks[1]).toContain('<input type="checkbox" checked disabled>');
  expect(blocks[1]).toContain('<input type="checkbox" disabled>');
  expect(blocks[2]).toContain('<td align="right">1</td>');
});

test("scopes GFM footnote links and IDs to their message", () => {
  const text = "脚注[^a]。\n\n[^a]: 説明";
  for (const id of ["first", "second"]) {
    const [reference, note] = renderMarkdown(text, id);
    expect(reference).toContain(`href="#markdown-${id}-fn-a"`);
    expect(reference).toContain(`aria-describedby="markdown-${id}-footnote-label"`);
    expect(note).toContain(`id="markdown-${id}-footnote-label"`);
    expect(note).toContain(`id="markdown-${id}-fn-a"`);
    expect(note).toContain(`href="#markdown-${id}-fnref-a"`);
  }
});

test.each([false, true])(
  "preserves raw HTML and adjacent text as inert text (streaming: %s)",
  (streaming) => {
    expect(
      renderMarkdown(
        '<div>補足</div>\n次に行うこと: バックアップを確認してください。\n\nInline <img src="https://example.com/a.png"> text.',
        "message",
        streaming,
      ),
    ).toEqual([
      "<pre>&#x3C;div>補足&#x3C;/div>\n次に行うこと: バックアップを確認してください。</pre>",
      '<p>Inline &#x3C;img src="https://example.com/a.png"> text.</p>',
    ]);
  },
);

test.each([false, true])(
  "renders image descriptions without loading their URLs (streaming: %s)",
  (streaming) => {
    expect(
      renderMarkdown(
        [
          "![Remote](https://example.com/a.png) ![Local](/a.png) ![Data](data:image/gif;base64,abcd)",
          "![Reference][image] [![Linked](/b.png)](https://example.com)",
          "[image]: https://example.com/c.png",
        ].join("\n\n"),
        "message",
        streaming,
      ),
    ).toEqual([
      "<p>Remote Local Data</p>",
      '<p>Reference <a href="https://example.com">Linked</a></p>',
    ]);
  },
);

test("keeps unsafe link URLs inert", () => {
  expect(
    renderMarkdown("[bad](javascript:alert%281%29) [safe](https://example.com)", "message"),
  ).toEqual(['<p><a>bad</a> <a href="https://example.com">safe</a></p>']);
});
