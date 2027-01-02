import type { LoginEvent, LoginPrompt } from "@txtbx/protocol";
import { For, Match, Show, Switch } from "solid-js";

function webUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
  ) {
    return url.href;
  }
}

function LoginLink(props: { url: string; label: string }) {
  return (
    <Show when={webUrl(props.url)}>
      {(href) => (
        <a href={href()} target="_blank" rel="noopener noreferrer">
          {props.label}
        </a>
      )}
    </Show>
  );
}

function hasType<T extends LoginEvent["type"]>(
  event: LoginEvent,
  type: T,
): event is Extract<LoginEvent, { type: T }> {
  return event.type === type;
}

export function LoginNotification(props: { event: LoginEvent }) {
  function eventOf<T extends LoginEvent["type"]>(type: T) {
    const event = props.event;
    return hasType(event, type) ? event : undefined;
  }
  return (
    <Switch>
      <Match when={eventOf("info")}>
        {(info) => (
          <p>
            {info().message}
            <For each={info().links ?? []} keyed={false}>
              {(link) => (
                <>
                  {" "}
                  <LoginLink url={link().url} label={link().label ?? "More information"} />
                </>
              )}
            </For>
          </p>
        )}
      </Match>
      <Match when={eventOf("progress")}>{(progress) => <p>{progress().message}</p>}</Match>
      <Match when={eventOf("auth_url")}>
        {(auth) => (
          <p>
            {auth().instructions} <LoginLink url={auth().url} label="Open provider sign-in" />
          </p>
        )}
      </Match>
      <Match when={eventOf("device_code")}>
        {(device) => (
          <p>
            <LoginLink url={device().verificationUri} label="Open device verification" />
            {" · Enter this device code: "}
            <code>{device().userCode}</code>
          </p>
        )}
      </Match>
    </Switch>
  );
}

export function LoginResponseForm(props: {
  prompt: LoginPrompt;
  busy: boolean;
  respond: (value: string) => void;
}) {
  const prompt = props.prompt;
  const masked = prompt.type === "secret" || prompt.type === "manual_code";
  return (
    <form
      class="stack"
      autocomplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (props.busy) {
          return;
        }
        const field = event.currentTarget.querySelector<HTMLInputElement | HTMLSelectElement>(
          "input, select",
        );
        if (field === null) {
          return;
        }
        const value = field.value;
        if (prompt.type !== "select") {
          // Don't store or reflect login responses in reactive state, even on failure.
          field.value = "";
        }
        props.respond(value);
      }}
    >
      <label>
        {prompt.message}{" "}
        {prompt.type === "select" ? (
          <select required disabled={props.busy}>
            <For each={prompt.options} keyed>
              {(option) => (
                <option value={option.id} selected={option.id === prompt.default}>
                  {option.label}
                  {option.description ? ` — ${option.description}` : ""}
                </option>
              )}
            </For>
          </select>
        ) : (
          <input
            type={masked ? "password" : "text"}
            required={masked}
            autocomplete="off"
            spellcheck={false}
            autocapitalize="none"
            placeholder={prompt.placeholder}
            disabled={props.busy}
          />
        )}
      </label>
      <button type="submit" disabled={props.busy}>
        Continue
      </button>
    </form>
  );
}
