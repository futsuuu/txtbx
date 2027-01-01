import { randomUUID } from "node:crypto";
import type { AuthPrompt, CredentialStore, Models } from "@earendil-works/pi-ai";
import { LoginEventSchema, LoginPromptSchema, parseWire, safeParseWire } from "@txtbx/protocol";
import type {
  AuthStatusResponse,
  LoginEvent,
  LoginPrompt,
  LoginSession,
  LogoutResponse,
  ProviderAuthStatus,
  RespondLoginRequest,
  StartLoginRequest,
} from "@txtbx/protocol";

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const FINISHED_RETENTION_MS = 5 * 60_000;
// Allow local disk writes to finish without letting a stuck provider hold shutdown.
const CLOSE_TIMEOUT_MS = 2000;
const MAX_LOGIN_EVENTS = 20;

type FinishedStatus = Exclude<LoginSession["status"], "pending">;
type PendingPrompt = { view: LoginPrompt; resolve: (value: string) => void; reject: () => void };
type Session = {
  id: string;
  providerId: string;
  type: LoginSession["type"];
  status: LoginSession["status"];
  createdAt: string;
  expiresAt: string;
  controller: AbortController;
  events: Array<LoginEvent>;
  prompt?: PendingPrompt;
  promptSequence: number;
  timer?: ReturnType<typeof setTimeout>;
};

// Only fixed, public messages are passed to the daemon's auth error handler.
export class AuthServiceError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class AuthService {
  readonly #sessions = new Map<string, Session>();
  readonly #pending = new Map<string, string>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #models: Models;
  readonly #credentials: CredentialStore;
  readonly #installationId: string;
  readonly #timeoutMs: number;
  readonly #retentionMs: number;
  readonly #closeTimeoutMs: number;
  #closed = false;
  #closing?: Promise<void>;

  constructor(
    models: Models,
    credentials: CredentialStore,
    installationId: string,
    {
      timeoutMs = LOGIN_TIMEOUT_MS,
      retentionMs = FINISHED_RETENTION_MS,
      closeTimeoutMs = CLOSE_TIMEOUT_MS,
    } = {},
  ) {
    this.#models = models;
    this.#credentials = credentials;
    this.#installationId = installationId;
    this.#timeoutMs = timeoutMs;
    this.#retentionMs = retentionMs;
    this.#closeTimeoutMs = closeTimeoutMs;
  }

  async status(): Promise<AuthStatusResponse> {
    const stored = new Map(
      (await this.#credentials.list()).map(({ providerId, type }) => [providerId, type]),
    );
    const providers = await Promise.all(
      this.#models
        .getProviders()
        .map(async ({ id: providerId, name, auth }): Promise<ProviderAuthStatus> => {
          const methods: Array<ProviderAuthStatus["methods"][number]> = [];
          if (auth.apiKey !== undefined) {
            methods.push({
              type: "api_key",
              name: auth.apiKey.name,
              login: typeof auth.apiKey.login === "function",
            });
          }
          if (auth.oauth !== undefined) {
            methods.push({
              type: "oauth",
              name: auth.oauth.name,
              login: typeof auth.oauth.login === "function",
            });
          }
          const checked = await this.#models.checkAuth(providerId).catch(() => undefined);
          const type = stored.get(providerId);
          const loginSessionId = this.#pending.get(providerId);
          return {
            providerId,
            name,
            methods,
            configured: checked !== undefined,
            ...(type === undefined ? {} : { stored: { type } }),
            ...(checked?.source === undefined ? {} : { source: checked.source }),
            ...(loginSessionId === undefined ? {} : { loginSessionId }),
          };
        }),
    );
    return { providers };
  }

  start({ providerId, type }: StartLoginRequest): LoginSession {
    this.#requireOpen();
    const provider = this.#models.getProvider(providerId);
    if (provider === undefined) {
      throw new AuthServiceError(404, "unknown provider");
    }
    const method = type === "api_key" ? provider.auth.apiKey : provider.auth.oauth;
    if (typeof method?.login !== "function") {
      throw new AuthServiceError(400, "provider does not support this login type");
    }
    this.#requireNoPendingLogin(providerId);
    const now = Date.now();
    const session: Session = {
      id: randomUUID(),
      providerId,
      type,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.#timeoutMs).toISOString(),
      controller: new AbortController(),
      events: [],
      promptSequence: 0,
    };
    this.#sessions.set(session.id, session);
    this.#pending.set(providerId, session.id);
    session.timer = setTimeout(() => this.#finish(session, "expired"), this.#timeoutMs).unref();
    void this.#track(this.#login(session));
    return view(session);
  }

  get(id: string): LoginSession {
    return view(this.#requireSession(id));
  }

  respond(id: string, { promptId, value }: RespondLoginRequest): LoginSession {
    const session = this.#requireSession(id);
    const prompt = session.prompt;
    if (session.status !== "pending" || prompt === undefined || promptId !== prompt.view.id) {
      throw new AuthServiceError(409, "prompt is not outstanding");
    }
    if (
      prompt.view.type === "select" &&
      !prompt.view.options.some((option) => option.id === value)
    ) {
      throw new AuthServiceError(400, "value must be a select option id");
    }
    if (prompt.view.type === "secret" || prompt.view.type === "manual_code") {
      value = value.trim();
      // oxlint-disable-next-line no-control-regex
      if (value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new AuthServiceError(
          400,
          "login response must be nonempty and contain no control characters",
        );
      }
    }
    prompt.resolve(value);
    return view(session);
  }

  cancel(id: string): LoginSession {
    const session = this.#requireSession(id);
    this.#finish(session, "cancelled");
    return view(session);
  }

  async logout(providerId: string): Promise<LogoutResponse> {
    this.#requireOpen();
    this.#requireNoPendingLogin(providerId);
    return this.#track(this.#logout(providerId));
  }

  async #logout(providerId: string): Promise<LogoutResponse> {
    if (
      this.#models.getProvider(providerId) === undefined &&
      !(await this.#credentials.list()).some((credential) => credential.providerId === providerId)
    ) {
      throw new AuthServiceError(404, "unknown provider");
    }
    await this.#models.logout(providerId);
    return { providerId, stored: false };
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    this.#closed = true;
    for (const session of this.#sessions.values()) {
      this.#finish(session, "cancelled");
      clearTimeout(session.timer);
    }
    this.#sessions.clear();
    if (this.#operations.size === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#closeTimeoutMs);
    });
    try {
      await Promise.race([Promise.allSettled(this.#operations), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    this.#operations.add(operation);
    const settled = () => this.#operations.delete(operation);
    void operation.then(settled, settled);
    return operation;
  }

  #requireOpen(): void {
    if (this.#closed) {
      throw new AuthServiceError(503, "daemon is shutting down");
    }
  }

  #requireSession(id: string): Session {
    const session = this.#sessions.get(id);
    if (session === undefined) {
      throw new AuthServiceError(404, "unknown login session");
    }
    return session;
  }

  #requireNoPendingLogin(providerId: string): void {
    if (this.#pending.has(providerId)) {
      throw new AuthServiceError(409, "provider already has a pending login");
    }
  }

  async #login(session: Session): Promise<void> {
    try {
      // Models persists the result; the credential never enters the session view.
      await this.#models.login(
        session.providerId,
        session.type,
        {
          signal: session.controller.signal,
          prompt: (prompt) => this.#prompt(session, prompt),
          notify: (event) => {
            if (session.status !== "pending") {
              return;
            }
            // Keep only the provider's wire display fields, not arbitrary attached data.
            const parsed = safeParseWire(LoginEventSchema, event);
            if (parsed.success) {
              session.events.push(parsed.data);
              if (session.events.length > MAX_LOGIN_EVENTS) {
                session.events.shift();
              }
            }
          },
        },
        { agentName: "txtbx", getDeviceId: () => this.#installationId },
      );
      this.#finish(session, "completed");
    } catch {
      this.#finish(session, "failed");
    }
  }

  #prompt(session: Session, prompt: AuthPrompt): Promise<string> {
    if (session.status !== "pending" || prompt.signal?.aborted) {
      return Promise.reject(new Error("prompt aborted"));
    }
    if (session.prompt !== undefined) {
      return Promise.reject(new Error("another prompt is outstanding"));
    }
    const promptView = parseWire(LoginPromptSchema, {
      ...prompt,
      id: String(++session.promptSequence),
    });
    return new Promise((resolve, reject) => {
      function clearPrompt() {
        prompt.signal?.removeEventListener("abort", abortPrompt);
        delete session.prompt;
      }
      function abortPrompt() {
        clearPrompt();
        reject(new Error("prompt aborted"));
      }
      session.prompt = {
        view: promptView,
        resolve(value) {
          clearPrompt();
          resolve(value);
        },
        reject: abortPrompt,
      };
      prompt.signal?.addEventListener("abort", abortPrompt, { once: true });
    });
  }

  #finish(session: Session, status: FinishedStatus): void {
    if (session.status !== "pending") {
      return;
    }
    clearTimeout(session.timer);
    session.status = status;
    session.events = session.events.filter(
      ({ type }) => type !== "auth_url" && type !== "device_code",
    );
    this.#pending.delete(session.providerId);
    session.prompt?.reject();
    if (status === "cancelled" || status === "expired") {
      session.controller.abort();
    }
    session.expiresAt = new Date(Date.now() + this.#retentionMs).toISOString();
    session.timer = setTimeout(() => this.#sessions.delete(session.id), this.#retentionMs).unref();
  }
}

function view(session: Session): LoginSession {
  return {
    id: session.id,
    providerId: session.providerId,
    type: session.type,
    status: session.status,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    ...(session.prompt === undefined ? {} : { prompt: session.prompt.view }),
    events: [...session.events],
    ...(session.status === "failed" ? { error: "login failed" } : {}),
  };
}
