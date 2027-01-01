import { TxtbxAbortResultSchema, TxtbxRunResultSchema } from "@txtbx/protocol";
import { createSignal, Show } from "solid-js";
import { errorMessage, post } from "./api.ts";

export function Composer(props: {
  projectPath: string;
  showPrompt: boolean;
  connected: boolean;
  running: boolean;
  workRunning?: boolean;
}) {
  const [draft, setDraft] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [retry, setRetry] = createSignal<{ prompt: string; requestId: string }>();
  const [aborting, setAborting] = createSignal(false);
  const [error, setError] = createSignal("");
  const [abortError, setAbortError] = createSignal("");
  let sendInFlight = false;
  const canSend = () =>
    props.showPrompt && props.connected && !sending() && !aborting() && draft().trim() !== "";

  async function send() {
    if (sendInFlight || !canSend()) {
      return;
    }
    const submission = retry() ?? { prompt: draft(), requestId: crypto.randomUUID() };
    sendInFlight = true;
    setSending(true);
    setError("");
    try {
      // The daemon waits for settlement. Only SSE supplies the visible answer.
      const result = await post(`${props.projectPath}/run`, TxtbxRunResultSchema, submission);
      setRetry(undefined);
      setDraft("");
      if (result.status === "unanswered" && result.reason !== "aborted") {
        setError(result.reason ? `Run unanswered: ${result.reason}` : "Run unanswered");
      }
    } catch (error_) {
      setError(errorMessage(error_));
      setRetry(submission);
    } finally {
      sendInFlight = false;
      setSending(false);
    }
  }

  async function abort() {
    if (aborting()) {
      return;
    }
    setAborting(true);
    setAbortError("");
    try {
      await post(`${props.projectPath}/abort`, TxtbxAbortResultSchema);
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
          value={draft()}
          readonly={sending() || retry() !== undefined}
          onInput={(event) => setDraft(event.currentTarget.value)}
        />
        <div class="actions">
          <button type="submit" disabled={!canSend()}>
            {retry() ? "Retry send" : props.running ? "Queue prompt" : "Send"}
          </button>
          <Show when={retry() && !sending()}>
            <button
              type="button"
              onClick={() => {
                setRetry(undefined);
                setDraft("");
                setError("");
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
