import { TxtbxAbortResultSchema, TxtbxRunResultSchema } from "@txtbx/protocol";
import { createContext, createSignal, Show, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { errorMessage, post } from "./api.ts";

type Submission = { prompt: string; requestId: string };
type PendingSubmission = { request: Submission } & (
  | { status: "sending" }
  | { status: "failed"; error: string }
);

const Submissions = createContext<{
  get: (path: string) => PendingSubmission | undefined;
  peek: (path: string) => PendingSubmission | undefined;
  set: (path: string, pending: PendingSubmission | undefined) => void;
}>();

export function ComposerScope(props: { children: JSX.Element }) {
  // Keep only submitted prompts, including sends still awaiting a response.
  let current = new Map<string, PendingSubmission>();
  const [pending, setPending] = createSignal(current);
  return (
    <Submissions
      value={{
        get: (path) => pending().get(path),
        // Event handlers need to see a send immediately, before Solid flushes.
        peek: (path) => current.get(path),
        set: (path, submission) => {
          const next = new Map(current);
          if (submission === undefined) {
            next.delete(path);
          } else {
            next.set(path, submission);
          }
          current = next;
          setPending(next);
        },
      }}
    >
      {props.children}
    </Submissions>
  );
}

export function Composer(props: {
  path: string;
  showPrompt: boolean;
  connected: boolean;
  running: boolean;
  workRunning?: boolean;
}) {
  const path = props.path;
  const submissions = useContext(Submissions);
  const [draft, setDraft] = createSignal("");
  const [aborting, setAborting] = createSignal(false);
  const [runError, setRunError] = createSignal("");
  const [abortError, setAbortError] = createSignal("");
  const pending = () => submissions.get(path);
  const sending = () => pending()?.status === "sending";
  const retry = () => {
    const submission = pending();
    return submission?.status === "failed" ? submission : undefined;
  };
  const prompt = () => pending()?.request.prompt ?? draft();
  const canSend = (submission: PendingSubmission | undefined) =>
    props.showPrompt &&
    props.connected &&
    submission?.status !== "sending" &&
    !aborting() &&
    (submission?.request.prompt ?? draft()).trim() !== "";
  const error = () => retry()?.error ?? runError();

  async function send() {
    const submission = submissions.peek(path);
    if (!canSend(submission)) {
      return;
    }
    const request = submission?.request ?? { prompt: draft(), requestId: crypto.randomUUID() };
    submissions.set(path, { status: "sending", request });
    setDraft("");
    setRunError("");
    try {
      // The daemon waits for settlement. Only SSE supplies the visible answer.
      const result = await post(`${path}/run`, TxtbxRunResultSchema, request);
      submissions.set(path, undefined);
      if (result.status === "unanswered" && result.reason !== "aborted") {
        setRunError(result.reason ? `Run unanswered: ${result.reason}` : "Run unanswered");
      }
    } catch (error_) {
      submissions.set(path, { status: "failed", request, error: errorMessage(error_) });
    }
  }

  async function abort() {
    if (aborting()) {
      return;
    }
    setAborting(true);
    setAbortError("");
    try {
      await post(`${path}/abort`, TxtbxAbortResultSchema);
    } catch (error_) {
      setAbortError(errorMessage(error_));
    } finally {
      setAborting(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div hidden={!props.showPrompt}>
        <label for="prompt">Prompt</label>
        <textarea
          id="prompt"
          rows={3}
          value={prompt()}
          readonly={pending() !== undefined}
          onInput={(event) => setDraft(event.currentTarget.value)}
        />
        <div class="actions">
          <button type="submit" disabled={!canSend(pending())}>
            {sending()
              ? "Sending…"
              : retry()
                ? "Retry send"
                : props.running
                  ? "Queue prompt"
                  : "Send"}
          </button>
          <Show when={retry()}>
            <button
              type="button"
              onClick={() => {
                if (submissions.peek(path)?.status === "failed") {
                  submissions.set(path, undefined);
                }
              }}
            >
              Discard retry
            </button>
          </Show>
        </div>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      </div>
      <Show when={props.running || (props.connected && props.workRunning) || aborting()}>
        <button type="button" disabled={aborting()} onClick={() => void abort()}>
          Abort
        </button>
      </Show>
      <Show when={abortError()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </form>
  );
}
