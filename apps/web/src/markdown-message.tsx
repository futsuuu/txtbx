import { createUniqueId, For } from "solid-js";
import { renderMarkdown } from "./markdown.ts";

export function MarkdownMessage(props: { text: string; streaming?: boolean }) {
  const id = createUniqueId();
  return (
    <div class="markdown">
      <For each={renderMarkdown(props.text, id, props.streaming)} keyed>
        {(html) => <div innerHTML={html} />}
      </For>
    </div>
  );
}
