import { cjk } from "@streamdown/cjk";
import { defaultSchema, sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remend from "remend";
import { unified } from "unified";
import { visit } from "unist-util-visit";

const markdown = unified()
  .use(remarkParse)
  .use(cjk.remarkPluginsBefore)
  .use(remarkGfm)
  .use(cjk.remarkPluginsAfter)
  .use(remarkRehype, {
    clobberPrefix: "",
    handlers: {
      html(_state, { value }: { value: string }, parent) {
        const text = { type: "text" as const, value };
        switch (parent?.type) {
          case "root":
          case "blockquote":
          case "listItem":
          case "footnoteDefinition":
            return { type: "element", tagName: "pre", properties: {}, children: [text] };
          default:
            return text;
        }
      },
      image: imageAlt,
      imageReference: imageAlt,
    },
  })
  .freeze();

function imageAlt(_state: unknown, { alt }: { alt?: string | null }) {
  return { type: "text" as const, value: alt ?? "" };
}

export function renderMarkdown(text: string, id: string, streaming = false): Array<string> {
  const source = streaming
    ? remend(text, {
        cjkAutolinkBoundary: true,
        htmlTags: false,
        katex: false,
        linkMode: "text-only",
        pendingInlineMarkers: true,
      })
    : text;
  const clobberPrefix = `markdown-${id}-`;
  const tree = sanitize(markdown.runSync(markdown.parse(source), source), {
    ...defaultSchema,
    clobberPrefix,
  });

  if (tree.type !== "root") {
    return [];
  }
  visit(tree, "element", ({ properties }) => {
    const { href, dataFootnoteRef, dataFootnoteBackref } = properties;
    if (
      (dataFootnoteRef !== undefined || dataFootnoteBackref !== undefined) &&
      typeof href === "string" &&
      href.startsWith("#")
    ) {
      properties.href = `#${clobberPrefix}${href.slice(1)}`;
    }
  });

  return tree.children.filter(({ type }) => type === "element").map((block) => toHtml(block));
}
