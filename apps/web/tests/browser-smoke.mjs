import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite-plus";

const ui = "http://127.0.0.1:5179";
const cursor = (seq) => ({ logId: "07337000-0000-0000-0000-000000000000", seq });
const id = (seq) => `${cursor(seq).logId}:${seq}`;
const ledger = { version: 1, assignments: {}, approvals: {}, surfaces: {} };
const principal = { kind: "system", id: "fixture" };
const day = "2026-12-28T00:00:00.000Z";
const artifact = {
  id: "surface",
  format: "openui",
  version: "prototype-1",
  title: "Fixture surface",
  createdBy: principal,
  createdAt: day,
  revision: 0,
  capabilities: [
    { name: "read", capability: "fixture.read", effect: "query", approval: "never" },
    { name: "change", capability: "fixture.change", effect: "mutation", approval: "required" },
  ],
  payload: {
    program: [
      '$probe = "read"',
      "data = Query($probe, {})",
      'check = Query("read", {probe: $probe})',
      'change = Mutation("change", {text: $probe})',
      'root = Stack([Text(data.message), Text(check.message), TextField("probe", "Probe", $probe), Button("Request change", Action([@Run(change)]))])',
    ].join("\n"),
  },
};
const future = {
  ...artifact,
  id: "future",
  version: "future",
  title: "Future surface",
  payload: { program: 'root = Stack([Text("Not rendered")])' },
};
const layout = {
  ...artifact,
  id: "layout",
  title: "Layout fixture",
  capabilities: [],
  payload: { program: 'root = Stack([Stack([Text("Nested content")])])' },
};
const textRoot = {
  ...layout,
  id: "text-root",
  title: "Text root fixture",
  payload: { program: 'root = Text("Text root content")' },
};
const assignment = {
  assignment: {
    id: "worker",
    objective: "Worker objective",
    context: "",
    acceptanceCriteria: [],
    capabilities: [],
    cwd: "/tmp",
    maxTurns: 1,
    model: { provider: "fixture", modelId: "fixture" },
    createdAt: day,
  },
  status: "running",
  parentConversationId: "1",
  workerConversationId: "2",
  updatedAt: day,
};
const pending = {
  id: "approval",
  status: "pending",
  reason: "Required",
  createdAt: day,
  invocation: {
    id: "change",
    principal,
    capability: "fixture.change",
    arguments: {},
    surfaceId: artifact.id,
    requestedAt: day,
  },
};
const rejected = { ...pending, status: "rejected", decidedAt: day };
const unimplemented = {
  ...pending,
  id: "unimplemented",
  status: "approved",
  decidedAt: day,
  result: { status: "not_implemented", invocationId: "change", message: "No executor yet" },
};
const durable = (seq, item) => ({ cursor: cursor(seq), item });
const surface = (value) => ({ type: "surface", itemId: value.id, artifact: value });
const snapshot = {
  cursor: cursor(2),
  reset: false,
  partial: null,
  ledger,
  timeline: {
    events: [durable(1, surface(artifact)), durable(2, surface(future))],
    nextBefore: null,
    hasMore: false,
  },
};
const resolveApproval = durable(9, { type: "approval", itemId: pending.id, record: rejected });
const connections = [];
const queries = [];
const mutations = [];
const runs = [];
const errors = [];
const sockets = new Set();
let stream;
let sendResponse;
let invokeResponse;
let aborts = 0;
let workerConnections = 0;

function frame(name, data, seq, response = stream) {
  response.write(
    `${seq === undefined ? "" : `id: ${id(seq)}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}
function event(seq, item) {
  frame("timeline", durable(seq, item), seq);
}
function activity(active) {
  frame("run.state", { active, queued: 0 });
}
function json(response, data, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

const fixture = createServer((request, response) => void serve(request, response));
async function serve(request, response) {
  try {
    await route(request, response);
  } catch (error) {
    errors.push(error);
    response.destroy();
  }
}
fixture.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});
async function route(request, response) {
  const url = new URL(request.url, ui);
  if (request.headers.origin === "http://localhost:4189") {
    assert.ok(["/snapshot", "/events"].includes(url.pathname));
    if (url.pathname === "/events") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      frame("snapshot", snapshot, 2, response);
      return response.end();
    }
    return json(response, snapshot);
  }
  if (url.pathname === "/assignments/worker/events") {
    workerConnections++;
    response.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
    frame(
      "snapshot",
      {
        assignmentId: "worker",
        cursor: cursor(1),
        reset: false,
        partial: { itemId: "partial", text: "Worker streaming" },
        timeline: { events: [], nextBefore: null, hasMore: false },
      },
      1,
      response,
    );
    frame("ready", cursor(1), undefined, response);
    return;
  }
  if (url.pathname === "/events") {
    const since = url.searchParams.get("since");
    connections.push({ since, lastId: request.headers["last-event-id"] });
    stream = response;
    response
      .writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
      .flushHeaders();
    if (connections.length === 1) {
      frame("snapshot", { cursor: null }, 2);
    } else if (connections.length === 2) {
      frame("snapshot", snapshot, 2);
      activity(false);
      frame("ready", cursor(2));
    } else if (connections.length === 3) {
      assert.equal(since, id(8));
      frame("timeline", resolveApproval, 9);
      activity(false);
      frame("ready", cursor(9));
    } else {
      assert.equal(since, id(13));
      frame(
        "snapshot",
        {
          ...snapshot,
          reset: true,
          cursor: cursor(14),
          ledger: { ...ledger, assignments: { worker: assignment }, approvals: { unimplemented } },
          timeline: {
            ...snapshot.timeline,
            events: [
              durable(14, { type: "approval", itemId: unimplemented.id, record: unimplemented }),
            ],
          },
        },
        14,
      );
      activity(true);
      frame("ready", cursor(14));
    }
    return;
  }
  assert.equal(request.method, "POST");
  assert.equal(request.headers.origin, ui);
  assert.equal(request.headers.host, new URL(ui).host);
  let body = "";
  for await (const chunk of request) {
    body += chunk;
  }
  const input = body ? JSON.parse(body) : null;
  switch (url.pathname) {
    case "/run":
      runs.push(input);
      if (runs.length === 1) {
        sendResponse = response;
        event(3, { type: "user.prompt", itemId: "prompt", text: input.prompt });
        activity(true);
        event(4, { type: "coordinator.message", itemId: "step", text: "Intermediate output" });
      } else {
        json(response, { status: "unanswered", answer: "", reason: "aborted", ledger });
      }
      break;
    case "/abort":
      aborts++;
      event(aborts === 1 ? 5 : 15, { type: "run.aborted", itemId: "aborted" });
      activity(false);
      if (aborts === 1) {
        sendResponse.destroy(); // Work was admitted even though its response never arrived.
      }
      json(response, { status: "aborted" });
      break;
    case "/invoke":
      if (input.tool === "read") {
        queries.push(input);
        json(response, {
          status: "completed",
          invocationId: "query",
          value: { message: "Query loaded" },
        });
      } else {
        mutations.push(input);
        if (mutations.length === 1) {
          invokeResponse = response;
        } else if (mutations.length === 2) {
          json(response, { status: "denied", invocationId: "denied", message: "Action denied" });
        } else {
          json(response, { error: "Mutation transport failed" }, 502);
        }
      }
      break;
    case "/approvals/approval/reject":
      frame("timeline", { ...resolveApproval, item: { ...resolveApproval.item, record: null } }, 9);
      event(10, { type: "coordinator.message", itemId: "skip", text: "Must not skip rejection" });
      json(response, rejected);
      break;
    default:
      throw new Error(`Unexpected request: ${url.pathname}`);
  }
}

async function until(check, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (errors.length) {
      throw errors[0];
    }
    const value = await check();
    if (value) {
      return value;
    }
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}

const button = (label) =>
  `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;

const chromeBin = process.env.CHROME_BIN ?? "chromium";
const profile = await mkdtemp(join(tmpdir(), "txtbx-browser-"));
let chrome;
let vite;
let socket;
let evaluate;
try {
  await once(fixture.listen(7337, "127.0.0.1"), "listening");
  vite = await createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    logLevel: "silent",
    server: { port: 5179, strictPort: true },
  });
  await vite.listen();
  for (const path of ["snapshot", "events"]) {
    const response = await fetch(`${ui}/api/${path}`, {
      headers: { Origin: "http://localhost:4189" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    await response.body.cancel();
  }
  chrome = spawn(
    chromeBin,
    [
      "--headless",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  chrome.on("error", (error) => errors.push(error));
  const port = await until(
    async () =>
      (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0],
    "Chromium CDP",
  );
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(({ type }) => type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let requestId = 0;
  const requests = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      requests.get(message.id)?.(message);
      requests.delete(message.id);
    } else if (message.method === "Runtime.exceptionThrown") {
      errors.push(new Error(JSON.stringify(message.params)));
    }
  };
  const cdp = (method, params) =>
    new Promise((resolve, reject) => {
      const commandId = ++requestId;
      requests.set(commandId, (message) =>
        message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result),
      );
      socket.send(JSON.stringify({ id: commandId, method, params }));
    });
  evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
    return result.value;
  };
  const click = (label) => evaluate(`${button(label)}.click()`);
  const enabled = (label) => evaluate(`!!${button(label)} && !${button(label)}.disabled`);
  const text = (value) => evaluate(`document.body?.innerText.includes(${JSON.stringify(value)})`);
  const input = (selector, value) =>
    evaluate(
      `{ const field = document.querySelector(${JSON.stringify(selector)}); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true })); }`,
    );

  await cdp("Runtime.enable");

  await cdp("Page.navigate", { url: ui });
  await until(() => text("Incompatible timeline data"), "visible snapshot incompatibility");
  await until(() => text("Query loaded"), "snapshot recovered and query displayed");
  assert.ok(!(await text("Incompatible timeline data")));
  assert.deepEqual(connections.slice(0, 2), [
    { since: null, lastId: undefined },
    { since: null, lastId: undefined },
  ]);
  assert.ok(await text("Unsupported OpenUI version"));
  assert.ok(!(await text("Not rendered")));
  assert.ok(queries.every(({ effect, passive }) => effect === "query" && passive === true));

  await input("textarea", "Send once");
  await until(() => enabled("Send"), "composer ready");
  await click("Send");
  await until(() => text("Intermediate output"), "intermediate output");
  assert.ok(await enabled("Abort"));
  await click("Abort");
  await until(() => enabled("Retry send"), "lost run response");
  assert.equal(aborts, 1);
  assert.ok(!(await enabled("Abort")));
  await click("Retry send");
  await until(() => runs.length === 2, "run retry");
  assert.ok(runs[0].requestId);
  assert.deepEqual(runs[0], runs[1]);

  // A different client started this turn: no local send can mask the Abort state.
  event(6, { type: "user.prompt", itemId: "external", text: "External run" });
  activity(true);
  event(7, { type: "coordinator.message", itemId: "external-step", text: "Still working" });
  await until(() => text("Still working"), "external run intermediate message");
  assert.ok(await enabled("Abort"));
  activity(false); // Fake failure without a terminal answer or an abort row.
  await until(async () => !(await enabled("Abort")), "external failed run becomes idle");

  await evaluate(`{ const action = ${button("Request change")}; action.click(); action.click(); }`);
  await until(() => invokeResponse, "selected mutation in flight");
  await evaluate(`{
    globalThis.blockedQuery = false;
    const report = console.error;
    console.error = (...args) => {
      if (args[0] === '[txtbx] Surface diagnostics' && args[1].some(d => d.source === 'query' && d.toolName === 'change' && d.message.includes('Unknown surface query'))) {
        globalThis.blockedQuery = true;
      }
      report(...args);
    };
  }`);
  await input(".surface input", "change");
  await until(
    async () =>
      queries.some(({ args }) => args.probe === "change") &&
      (await evaluate("globalThis.blockedQuery")),
    "query refresh during mutation",
  );
  assert.deepEqual(mutations, [
    { surfaceId: "surface", tool: "change", args: { text: "read" }, effect: "mutation" },
  ]);
  event(8, { type: "approval", itemId: pending.id, record: pending });
  json(invokeResponse, {
    status: "approval_required",
    invocationId: "change",
    approvalId: pending.id,
    message: "Required",
  });
  await until(() => text("Awaiting approval"), "surface pending approval");
  assert.ok(!(await enabled("Request change")));
  await click("Request change");
  assert.equal(mutations.length, 1);
  await click("Reject");
  await until(() => text("Approval rejected"), "replayed resolution and visible denial");
  assert.deepEqual(connections[2], { since: id(8), lastId: undefined });
  assert.ok(!(await text("Must not skip rejection")));
  assert.ok(await enabled("Request change"));
  await click("Request change");
  await until(() => text("Action denied"), "visible policy denial");
  assert.ok(await enabled("Request change"));
  await click("Request change");
  await until(() => text("Mutation transport failed"), "visible transport error");
  assert.ok(await enabled("Request change"));
  assert.equal(mutations.length, 3);

  event(11, surface(layout));
  event(12, surface(textRoot));
  await until(() => text("Nested content"), "nested Stack renders");
  await until(() => text("Text root content"), "Text can be the root");
  event(13, { type: "assignment", itemId: "worker", record: assignment });
  activity(true);
  await until(() => enabled("Worker objective"), "worker listed");
  await click("Worker objective");
  await until(() => text("Worker streaming"), "worker timeline opened");
  assert.ok(await text("Abort"));
  assert.ok(!(await text("Prompt")));
  stream.destroy();
  await until(() => connections.length === 4, "root resets while worker is open");
  await until(() => enabled("Abort"), "abort restored after root reset");
  assert.ok(await text("Worker streaming"));
  assert.equal(workerConnections, 1);
  await click("Abort");
  await until(() => aborts === 2, "abort from worker panel");
  await click("Back to coordinator");
  await until(
    () => text("not_implemented: No executor yet"),
    "resolved approval explains failure after remount",
  );
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Browser smoke passed: proxy CORS, SSE recovery, run controls, surfaces, approvals, and worker drill-down\n",
  );
} catch (error) {
  if (evaluate) {
    console.error("Browser DOM:", await evaluate("document.body?.innerText").catch(String));
    console.error(
      "Fixture requests:",
      JSON.stringify({ queries, mutations, runs, aborts, connections }),
    );
    console.error(
      "Blocked query diagnostic:",
      await evaluate("globalThis.blockedQuery").catch(String),
    );
  }
  throw error;
} finally {
  socket?.close();
  const exited =
    chrome &&
    new Promise((resolve) => {
      if (chrome.exitCode !== null || chrome.pid === undefined) {
        resolve();
      } else {
        chrome.once("exit", resolve);
      }
    });
  chrome?.kill();
  for (const connection of sockets) {
    connection.destroy();
  }
  fixture.close();
  await vite?.close();
  await exited;
  await rm(profile, { recursive: true, force: true });
}
