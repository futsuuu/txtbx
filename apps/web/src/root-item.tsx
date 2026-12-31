import { ApprovalRecordSchema } from "@txtbx/protocol";
import type { ApprovalRecord, TimelineItem } from "@txtbx/protocol";
import { createSignal, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";
import { MarkdownMessage } from "./markdown-message.tsx";
import { Surface } from "./surface.tsx";

export function RootItem(props: {
  projectPath: string;
  item: TimelineItem;
  openWork: (workId: string) => void;
  approvals: ReadonlyMap<string, ApprovalRecord>;
}) {
  // The timeline's keyed list mounts a new row when an upsert replaces the item.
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
    case "request":
      return (
        <div class="plain">
          <strong>Request: </strong>
          {item.record.title} — {item.record.status}
        </div>
      );
    case "task":
      return (
        <div class="plain">
          <strong>Task: </strong>
          {item.record.title} — {item.record.status.replace("_", " ")}
          <Show when={item.record.result}>{(result) => <div>{result()}</div>}</Show>
        </div>
      );
    case "work":
      return (
        <div>
          <button type="button" onClick={() => props.openWork(item.record.work.id)}>
            {item.record.work.objective}
          </button>{" "}
          <span>{item.record.status}</span>
          <Show when={item.record.report}>
            {(report) => <MarkdownMessage text={report().summary} />}
          </Show>
        </div>
      );
    case "surface":
      return (
        <Surface
          projectPath={props.projectPath}
          artifact={item.artifact}
          approvals={props.approvals}
        />
      );
    case "approval":
      return <Approval projectPath={props.projectPath} record={item.record} />;
    case "invocation.result":
      return (
        <div>
          {item.capability}: {item.result.status}
        </div>
      );
    case "run.aborted":
      return <div>Run aborted</div>;
  }
}

function Approval(props: { projectPath: string; record: ApprovalRecord }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const result = props.record.result;
  const failure = result?.status === "completed" ? undefined : result;

  async function decide(action: "approve" | "reject") {
    if (busy()) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await post(
        `${props.projectPath}/approvals/${encodeURIComponent(props.record.id)}/${action}`,
        ApprovalRecordSchema,
      );
      // Keep the buttons disabled until the timeline replaces this pending row.
    } catch (error_) {
      setError(errorMessage(error_));
      setBusy(false);
    }
  }

  return (
    <Show
      when={props.record.status === "pending"}
      fallback={
        <div>
          Approval: {props.record.status}
          <Show when={failure}>
            {(outcome) => (
              <div>
                {outcome().status}: {outcome().message}
              </div>
            )}
          </Show>
        </div>
      }
    >
      <div>Approval pending: {props.record.invocation.capability}</div>
      <div class="actions">
        <button type="button" disabled={busy()} onClick={() => void decide("approve")}>
          Approve
        </button>
        <button type="button" disabled={busy()} onClick={() => void decide("reject")}>
          Reject
        </button>
      </div>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </Show>
  );
}
