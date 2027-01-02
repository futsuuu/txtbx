import {
  AuthStatusResponseSchema,
  LoginSessionSchema,
  LogoutResponseSchema,
} from "@txtbx/protocol";
import type { AuthType, JsonObject, LoginSession, ProviderAuthStatus } from "@txtbx/protocol";
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { post, readResponse } from "./api.ts";
import { LoginNotification, LoginResponseForm } from "./login-view.tsx";

const POLL_MS = 1000;
const sessionPath = (id: string) => `/auth/login/${encodeURIComponent(id)}`;
const authTypeLabel = { api_key: "API key", oauth: "OAuth" };
const sessionStatus = {
  pending: "Login in progress…",
  completed: "Login completed.",
  failed: "Login failed.",
  cancelled: "Login cancelled.",
  expired: "Login expired.",
};

export function Settings() {
  const [providers, setProviders] = createSignal<ReadonlyArray<ProviderAuthStatus>>();
  const [refreshing, setRefreshing] = createSignal(false);
  const [error, setError] = createSignal(false);
  let refreshRequest: AbortController | undefined;
  onCleanup(() => refreshRequest?.abort());
  onSettled(() => void refresh());

  async function refresh() {
    refreshRequest?.abort();
    const { signal } = (refreshRequest = new AbortController());
    setRefreshing(true);
    setError(false);
    try {
      const response = await fetch("/api/auth", { signal, cache: "no-store" });
      const { providers } = await readResponse(response, AuthStatusResponseSchema);
      if (!signal.aborted) {
        setProviders(providers);
      }
    } catch {
      if (!signal.aborted) {
        setError(true);
      }
    } finally {
      if (!signal.aborted) {
        setRefreshing(false);
      }
    }
  }

  return (
    <>
      <h2>Settings</h2>
      <h3>Provider credentials</h3>
      <button type="button" disabled={refreshing()} onClick={() => void refresh()}>
        Refresh status
      </button>
      <Show when={refreshing()}>
        <p role="status">Loading provider status…</p>
      </Show>
      <Show when={error()}>
        <p role="alert">Could not load provider status.</p>
      </Show>
      <Show when={providers()}>
        {(records) => (
          <For
            each={records()}
            keyed={(provider) => provider.providerId}
            fallback={<p>No providers.</p>}
          >
            {(provider) => <ProviderSettings provider={provider()} refresh={refresh} />}
          </For>
        )}
      </Show>
    </>
  );
}

function ProviderSettings(props: { provider: ProviderAuthStatus; refresh: () => Promise<void> }) {
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const [session, setSession] = createSignal<LoginSession>();
  const [missingId, setMissingId] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [pollError, setPollError] = createSignal("");
  let mutating = false;
  const pendingId = () => {
    const current = session();
    if (current?.status === "pending") {
      return current.id;
    }
    const reported = props.provider.loginSessionId;
    return reported !== current?.id && reported !== missingId() ? reported : undefined;
  };
  const prompt = createMemo(
    () => {
      const current = session();
      if (current?.status === "pending" && current.prompt) {
        return { sessionId: current.id, prompt: current.prompt };
      }
    },
    // An outstanding prompt is immutable. Keep its uncontrolled input across polls.
    { equals: (a, b) => a?.sessionId === b?.sessionId && a?.prompt.id === b?.prompt.id },
  );

  createEffect(
    () => (busy() ? undefined : pendingId()),
    (id) => {
      if (id === undefined) {
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      const path = `/api${sessionPath(id)}`;
      let timer = setTimeout(() => void poll(), POLL_MS);
      const active = () => !signal.aborted && !mutating && pendingId() === id;
      async function poll() {
        try {
          const response = await fetch(path, { signal, cache: "no-store" });
          if (!active()) {
            return;
          }
          if (response.status === 404) {
            setMissingId(id);
            setSession(undefined);
            setPollError("Login session is no longer available.");
            void props.refresh();
            return;
          }
          const next = await readResponse(response, LoginSessionSchema);
          if (active()) {
            setPollError("");
            acceptSession(next);
            if (next.status !== "pending") {
              return;
            }
          }
        } catch {
          if (active()) {
            setPollError("Could not check login status. Retrying…");
          }
        }
        if (active()) {
          timer = setTimeout(() => void poll(), POLL_MS);
        }
      }
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    },
  );

  function acceptSession(next: LoginSession) {
    if (next.status === "completed") {
      setActionError("");
    }
    setSession(next);
    if (next.status !== "pending") {
      void props.refresh();
    }
  }

  async function mutate(message: string, action: (signal: AbortSignal) => Promise<void>) {
    if (mutating || lifetime.signal.aborted) {
      return;
    }
    mutating = true;
    setBusy(true);
    setActionError("");
    setPollError("");
    try {
      await action(lifetime.signal);
    } catch {
      // Never put response errors or submitted values into auth UI or logs.
      if (!lifetime.signal.aborted) {
        setActionError(message);
        void props.refresh();
      }
    } finally {
      mutating = false;
      if (!lifetime.signal.aborted) {
        setBusy(false);
      }
    }
  }

  function changeSession(message: string, path: string, body?: JsonObject) {
    return mutate(message, async (signal) => {
      const next = await post(path, LoginSessionSchema, body, signal);
      if (!signal.aborted) {
        acceptSession(next);
      }
    });
  }

  function start(type: AuthType) {
    return changeSession("Could not start login.", "/auth/login", {
      providerId: props.provider.providerId,
      type,
    });
  }

  function logout() {
    return mutate("Could not log out.", async (signal) => {
      await post(
        "/auth/logout",
        LogoutResponseSchema,
        { providerId: props.provider.providerId },
        signal,
      );
      if (!signal.aborted) {
        setSession(undefined);
        await props.refresh();
      }
    });
  }

  const hasLogin = () => props.provider.methods.some(({ login }) => login);
  const controlsDisabled = () => busy() || pendingId() !== undefined;
  return (
    <section aria-label={props.provider.name}>
      <h4>{props.provider.name}</h4>
      <p>
        {props.provider.configured ? "Configured" : "Not configured"}
        <Show when={props.provider.source}>{(source) => <> — {source()}</>}</Show>
        <Show when={props.provider.stored}>
          {(stored) => <> · Saved {authTypeLabel[stored().type]}</>}
        </Show>
      </p>
      <div class="actions">
        <For each={props.provider.methods.filter(({ login }) => login)} keyed>
          {(method) => (
            <button
              type="button"
              disabled={controlsDisabled()}
              onClick={() => void start(method.type)}
            >
              Set up {method.name}
            </button>
          )}
        </For>
        <Show when={props.provider.stored}>
          <button type="button" disabled={controlsDisabled()} onClick={() => void logout()}>
            Log out
          </button>
        </Show>
      </div>
      <Show when={!hasLogin()}>
        <p>No interactive login available.</p>
      </Show>
      <Show
        when={pendingId()}
        fallback={
          <Show when={session()}>
            {(current) => <p role="status">{sessionStatus[current().status]}</p>}
          </Show>
        }
      >
        {(id) => (
          <>
            <p role="status">{sessionStatus.pending}</p>
            <For
              each={session()?.status === "pending" ? session()?.events : undefined}
              keyed={false}
            >
              {(event) => <LoginNotification event={event()} />}
            </For>
            <Show when={prompt()} keyed>
              {({ sessionId, prompt }) => (
                <LoginResponseForm
                  prompt={prompt}
                  busy={busy()}
                  respond={(value) =>
                    void changeSession(
                      "Could not submit login response.",
                      `${sessionPath(sessionId)}/respond`,
                      { promptId: prompt.id, value },
                    )
                  }
                />
              )}
            </Show>
            <button
              type="button"
              disabled={busy()}
              onClick={() =>
                void changeSession("Could not cancel login.", `${sessionPath(id())}/cancel`)
              }
            >
              Cancel login
            </button>
          </>
        )}
      </Show>
      <Show when={pollError()}>{(message) => <p role="status">{message()}</p>}</Show>
      <Show when={actionError()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </section>
  );
}
