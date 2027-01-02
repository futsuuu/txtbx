import type { TimelineItem } from "@txtbx/protocol";
import { MarkdownMessage } from "./markdown-message.tsx";

type ChatItem = Extract<
  TimelineItem,
  { type: "user.prompt" | "orchestrator.message" | "run.aborted" }
>;

export function isChatItem(item: TimelineItem): item is ChatItem {
  return (
    item.type === "user.prompt" ||
    item.type === "orchestrator.message" ||
    item.type === "run.aborted"
  );
}

export function ChatMessage(props: { item: ChatItem }) {
  const item = props.item;
  switch (item.type) {
    case "user.prompt":
      return (
        <div class="plain">
          <strong>You: </strong>
          {item.text}
        </div>
      );
    case "orchestrator.message":
      return <MarkdownMessage text={item.text} />;
    case "run.aborted":
      return <div>Run aborted</div>;
  }
}
