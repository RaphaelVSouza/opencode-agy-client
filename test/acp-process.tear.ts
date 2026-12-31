import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AcpProcess } from "../src/acp-client.js";

const ECHO_TEXT = "hi 🚀 café";

// Offline NDJSON child: one process.execPath -e invocation, no files, no network.
const FAKE_CHILD_SCRIPT = `
const held = [];
const rawWrite = (chunk) => process.stdout.write(chunk);
const outputQueue = [];
let pumpingOutput = false;
function pumpOutput() {
  if (pumpingOutput) return;
  const item = outputQueue.shift();
  if (item === undefined) return;
  pumpingOutput = true;
  if (typeof item === "object" && item !== null && item.split === true) {
    rawWrite(item.first);
    setImmediate(() => {
      rawWrite(item.second);
      pumpingOutput = false;
      pumpOutput();
    });
    return;
  }
  rawWrite(item);
  pumpingOutput = false;
  pumpOutput();
}
const write = (chunk) => {
  outputQueue.push(chunk);
  pumpOutput();
};

function line(value) {
  return JSON.stringify(value) + "\\n";
}

function reply(message, splitUtf8) {
  const bytes = Buffer.from(line(message), "utf8");
  if (splitUtf8 !== true) {
    write(bytes);
    return;
  }
  const rocket = Buffer.from("\\u{1F680}", "utf8");
  const at = bytes.indexOf(rocket);
  const cut = at === -1 ? Math.max(1, Math.floor(bytes.length / 2)) : at + 2;
  outputQueue.push({ split: true, first: bytes.subarray(0, cut), second: bytes.subarray(cut) });
  pumpOutput();
}

const serverReplies = new Map();
let serverRequestSeq = 1000;

function waitForClientReply(id, message) {
  return new Promise((resolve) => {
    serverReplies.set(id, resolve);
    write(line(message));
  });
}

function handle(message) {
  if (!message || typeof message !== "object") return;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (message.method === undefined && message.id !== undefined && serverReplies.has(message.id)) {
    const resolve = serverReplies.get(message.id);
    serverReplies.delete(message.id);
    resolve(message);
    return;
  }
  if (message.method === "test/echo") {
    reply({ jsonrpc: "2.0", id: message.id, result: { echo: params.text } }, params.splitUtf8);
    return;
  }
  if (message.method === "test/hold") {
    held.push(message.id);
    return;
  }
  if (message.method === "test/hang") {
    return;
  }
  if (message.method === "test/flushReverse") {
    const ids = held.splice(0).reverse();
    for (const id of ids) reply({ jsonrpc: "2.0", id: id, result: { flushed: id } });
    if (params.duplicate === true && ids.length > 0) {
      reply({ jsonrpc: "2.0", id: ids[0], result: { flushed: ids[0], duplicate: true } });
    }
    reply({ jsonrpc: "2.0", id: message.id, result: { flushed: ids.length } });
    return;
  }
  if (message.method === "test/emitNoise") {
    if (params.kind === "null") write("null\\n");
    else if (params.kind === "number") write("42\\n");
    else if (params.kind === "array") write("[]\\n");
    else if (params.kind === "badPermOptions") {
      write(line({ jsonrpc: "2.0", id: 999, method: "session/request_permission", params: { options: "not-an-array" } }));
    }
    reply({ jsonrpc: "2.0", id: message.id, result: { emitted: params.kind } });
    return;
  }
  if (message.method === "test/serverRequest") {
    const serverId = "srv-" + (++serverRequestSeq);
    let method = "test/unknownMethod";
    let reqParams = { x: 1 };
    if (params.kind === "permission") {
      method = "session/request_permission";
      reqParams = {
        sessionId: "s1",
        toolCall: { toolCallId: "call_perm", title: "Run command" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" }
        ]
      };
    } else if (params.kind === "elicitation") {
      method = "elicitation/create";
      reqParams = {
        mode: "form",
        sessionId: "s1",
        message: "Pick an option",
        requestedSchema: {
          type: "object",
          properties: { choice: { type: "string", title: "Choice" } }
        }
      };
    }
    waitForClientReply(serverId, { jsonrpc: "2.0", id: serverId, method, params: reqParams }).then((received) => {
      reply({ jsonrpc: "2.0", id: message.id, result: { sentMethod: method, serverId, reply: received } });
    });
    return;
  }
  if (message.method === "test/emitUpdate") {
    write(line({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId || "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: params.text || "" } } } }));
    reply({ jsonrpc: "2.0", id: message.id, result: { sent: true } });
    return;
  }
  if (message.method === "initialize") {
    reply({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentInfo: { version: "1.6.0" }, authMethods: [{ id: "oauth-personal" }, { id: 42 }, { name: "missing" }] } });
    return;
  }
  if (message.method === "authenticate") {
    reply({ jsonrpc: "2.0", id: message.id, result: { methodId: params.methodId } });
    return;
  }
  if (message.method === "test/closeStderr") {
    const b = Buffer.from("acl-line\\nsplit 🚀 done", "utf8");
    const r = Buffer.from("🚀", "utf8");
    const cut = b.indexOf(r) + 2;
    process.stderr.write(b.subarray(0, cut));
    process.stderr.write(b.subarray(cut), () => { setImmediate(() => process.exit(5)); });
    return;
  }
  if (message.method === "test/crashHeldStdio") {
    const child = require("node:child_process").spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000)"],
      { stdio: ["ignore", "inherit", "inherit"], detached: true }
    );
    child.unref();
    process.stderr.write("HELD_STDIO_PID=" + child.pid + "\\n", () => {
      process.exit(7);
    });
    return;
  }
  if (message.method === "test/crash") {
    process.exit(1);
  }
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let newline = buffered.indexOf("\\n");
  while (newline !== -1) {
    const text = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    newline = buffered.indexOf("\\n");
    if (!text.trim()) continue;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      continue;
    }
    handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type NoiseKind = "null" | "number" | "array" | "badPermOptions";

type Action =
  | { readonly op: "echo"; readonly splitUtf8: boolean }
  | { readonly op: "holdAndAbort" }
  | { readonly op: "holdAndTimeout" }
  | { readonly op: "hold" }
  | { readonly op: "flushReverse"; readonly duplicate: boolean }
  | { readonly op: "emitNoise"; readonly kind: NoiseKind }
  | { readonly op: "serverRequestReplies" }
  | { readonly op: "rebindMidFlight" }
  | { readonly op: "crashChild" }
  | { readonly op: "crashWithHeldStdio" }
  | { readonly op: "initializeAuth" }
  | { readonly op: "closeStderrTail" }
  | { readonly op: "disposeNow" };

interface AcpApp {
  readonly proc: AcpProcess;
  disposed: boolean;
  crashed: boolean;
  exitCount: number;
  exitEvents: Array<{ readonly code: number | null; readonly tail: string }>;
  heldChildPids: number[];
  closeStderrChecked: boolean;
  initializeAuthChecked: boolean;
  inFlightRequests: number;
  heldRequests: number;
  doubleSettledCount: number;
  readonly updateCalls: Array<{ readonly handler: string; readonly sessionID: string; readonly text: string }>;
  scenarioQueue: Promise<void>;
}

async function withScenarioLock<T>(app: AcpApp, fn: () => Promise<T>): Promise<T> {
  const previous = app.scenarioQueue;
  let release!: () => void;
  app.scenarioQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

interface AcpSnapshot {
  readonly disposed: boolean;
  readonly crashed: boolean;
  readonly isClosed: boolean;
  readonly exitCount: number;
  readonly pendingSize: number;
  readonly inFlightRequests: number;
  readonly doubleSettledCount: number;
  readonly closeStderrChecked: boolean;
  readonly initializeAuthChecked: boolean;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function track<T>(app: AcpApp, promise: Promise<T>): Promise<T> {
  app.inFlightRequests += 1;
  let settled = 0;
  return promise
    .then(
      (value) => {
        settled += 1;
        if (settled > 1) app.doubleSettledCount += 1;
        return value;
      },
      (error) => {
        settled += 1;
        if (settled > 1) app.doubleSettledCount += 1;
        throw error;
      },
    )
    .finally(() => {
      app.inFlightRequests -= 1;
    });
}

const acpHost = host<AcpApp, Action, void, AcpSnapshot>({
  open() {
    const app: AcpApp = {
      proc: undefined as unknown as AcpProcess,
      disposed: false,
      crashed: false,
      exitCount: 0,
      exitEvents: [],
      heldChildPids: [],
      closeStderrChecked: false,
      initializeAuthChecked: false,
      inFlightRequests: 0,
      heldRequests: 0,
      doubleSettledCount: 0,
      updateCalls: [],
      scenarioQueue: Promise.resolve(),
    };
    app.proc = new AcpProcess({
      command: process.execPath,
      args: ["-e", FAKE_CHILD_SCRIPT],
      exitCloseGraceMs: 80,
      onUpdate: (sessionID, update) => {
        app.updateCalls.push({ handler: "initial", sessionID: String(sessionID ?? ""), text: String((update as any)?.content?.text ?? "") });
      },
      onExit: (code, _sig, tail) => {
        app.exitCount += 1; app.exitEvents.push({ code, tail });
        const m = /HELD_STDIO_PID=(\d+)/.exec(tail);
        if (m) app.heldChildPids.push(Number(m[1]));
      },
    });
    return app;
  },
  async act(app, action) {
    if (action.op === "echo") {
      let result: any;
      try {
        result = await track(app, app.proc.request("test/echo", { text: ECHO_TEXT, splitUtf8: action.splitUtf8 }, 3000));
      } catch (err) {
        if (app.disposed || app.crashed || app.proc.isClosed) return;
        throw err;
      }
      assert(
        result?.echo === ECHO_TEXT,
        "echo-roundtrip",
        `echo mismatch (splitUtf8=${action.splitUtf8}): ${JSON.stringify(result?.echo)}`,
      );
      return;
    }

    if (action.op === "holdAndAbort") {
      const ac = new AbortController();
      const settled = track(app, app.proc.request("test/hang", {}, 3000, ac.signal)).then(
        () => "resolved" as const,
        () => "rejected" as const,
      );
      await yieldTick();
      ac.abort(new Error("model-test abort"));
      const outcome = await settled;
      assert(outcome === "rejected", "abort-rejects", "aborted test/hang request resolved");
      return;
    }

    if (action.op === "holdAndTimeout") {
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await track(app, app.proc.request("test/hang", {}, 25));
      } catch {
        outcome = "rejected";
      }
      assert(outcome === "rejected", "timeout-rejects", "test/hang request without a reply resolved");
      return;
    }

    if (action.op === "hold") {
      await withScenarioLock(app, async () => {
        let result: any;
        try {
          result = await track(app, app.proc.request("test/hold", {}, 150));
        } catch (err) {
          if ((err as any)?.acpTimeout === true && !app.disposed && !app.crashed && !app.proc.isClosed) {
            app.heldRequests += 1;
            return;
          }
          if (app.disposed || app.crashed || app.proc.isClosed) return;
          throw err;
        }
        assert(result?.flushed !== undefined, "hold-flush-result", `test/hold resolved without a flush payload: ${JSON.stringify(result)}`);
      });
      return;
    }

    if (action.op === "flushReverse") {
      await withScenarioLock(app, async () => {
        let result: any;
        try {
          result = await track(app, app.proc.request("test/flushReverse", { duplicate: action.duplicate }, 3000));
        } catch (err) {
          if (app.disposed || app.crashed || app.proc.isClosed) return;
          throw err;
        }
        assert(
          result?.flushed === app.heldRequests,
          "flush-reverse-ack",
          `test/flushReverse flushed ${String(result?.flushed)}, expected ${app.heldRequests} held request(s): ${JSON.stringify(result)}`,
        );
        app.heldRequests = 0;
      });
      return;
    }

    if (action.op === "emitNoise") {
      try {
        await track(app, app.proc.request("test/emitNoise", { kind: action.kind }, 3000));
      } catch (err) {
        if (app.disposed || app.crashed || app.proc.isClosed) return;
        throw err;
      }
      return;
    }

    if (action.op === "serverRequestReplies") {
      await withScenarioLock(app, async () => {
      if (app.disposed || app.proc.isClosed) return;
      const rebind = (label: string, permission?: (params: any) => Promise<any>, elicitation?: (params: any) => Promise<any>) => {
        app.proc.rebindHandlers({
          onUpdate: (sessionID, update) => {
            app.updateCalls.push({ handler: label, sessionID: String(sessionID ?? ""), text: String((update as any)?.content?.text ?? "") });
          },
          onPermissionRequest: permission,
          onElicitationRequest: elicitation,
          onExit: (code, _sig, tail) => {
            app.exitCount += 1; app.exitEvents.push({ code, tail });
          },
        } as any);
      };
      const sendServerRequest = async (kind: string): Promise<{ readonly sentMethod?: string; readonly serverId?: string; readonly reply?: any }> => {
        return await track(app, app.proc.request("test/serverRequest", { kind }, 3000));
      };
      const sameJson = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected);
      const assertUnsupportedReply = (res: Awaited<ReturnType<typeof sendServerRequest>>, label: string) => {
        assert(
          sameJson(res?.reply, {
            jsonrpc: "2.0",
            id: res?.serverId,
            error: { code: -32601, message: "Unsupported client method: test/unknownMethod" },
          }),
          label,
          `unexpected unsupported reply: ${JSON.stringify(res?.reply)}`,
        );
      };
      try {
        rebind("fallback", undefined, undefined);
        const permFallback = await sendServerRequest("permission");
        assert(
          sameJson(permFallback?.reply, {
            jsonrpc: "2.0",
            id: permFallback?.serverId,
            result: { outcome: { outcome: "selected", optionId: "reject" } },
          }),
          "permission-fallback-reply-exact",
          `unexpected permission fallback reply: ${JSON.stringify(permFallback?.reply)}`,
        );
        const elicFallback = await sendServerRequest("elicitation");
        assert(
          sameJson(elicFallback?.reply, { jsonrpc: "2.0", id: elicFallback?.serverId, result: { action: "cancel" } }),
          "elicitation-fallback-reply-exact",
          `unexpected elicitation fallback reply: ${JSON.stringify(elicFallback?.reply)}`,
        );
        const unsupportedFallback = await sendServerRequest("unsupported");
        assertUnsupportedReply(unsupportedFallback, "unsupported-method-reply-exact");

        rebind(
          "server-requests",
          async () => ({ outcome: "selected", optionId: "allow" }),
          async () => ({ action: "accept", content: { choice: "A" } }),
        );
        const permCallback = await sendServerRequest("permission");
        assert(
          sameJson(permCallback?.reply, {
            jsonrpc: "2.0",
            id: permCallback?.serverId,
            result: { outcome: { outcome: "selected", optionId: "allow" } },
          }),
          "permission-callback-reply-exact",
          `unexpected permission callback reply: ${JSON.stringify(permCallback?.reply)}`,
        );
        const elicCallback = await sendServerRequest("elicitation");
        assert(
          sameJson(elicCallback?.reply, {
            jsonrpc: "2.0",
            id: elicCallback?.serverId,
            result: { action: "accept", content: { choice: "A" } },
          }),
          "elicitation-callback-reply-exact",
          `unexpected elicitation callback reply: ${JSON.stringify(elicCallback?.reply)}`,
        );
        const unsupportedCallback = await sendServerRequest("unsupported");
        assertUnsupportedReply(unsupportedCallback, "unsupported-method-reply-exact-with-callbacks");
      } catch (err) {
        if (app.disposed || app.proc.isClosed) return;
        throw err;
      }
      });
      return;
    }

    if (action.op === "rebindMidFlight") {
      await withScenarioLock(app, async () => {
      if (app.disposed || app.proc.isClosed) return;
      try {
        const held = track(app, app.proc.request("test/hold", {}, 3000));
        void held.catch(() => undefined);
        await yieldTick();
        const beforeCount = app.updateCalls.length;
        app.proc.rebindHandlers({
          onUpdate: (sessionID, update) => {
            app.updateCalls.push({ handler: "rebound", sessionID: String(sessionID ?? ""), text: String((update as any)?.content?.text ?? "") });
          },
          onPermissionRequest: async () => ({ outcome: "selected", optionId: "allow" }),
          onElicitationRequest: async () => ({ action: "accept", content: { choice: "A" } }),
          onExit: (code, _sig, tail) => {
            app.exitCount += 1; app.exitEvents.push({ code, tail });
          },
        } as any);
        const emitted = await track(app, app.proc.request("test/emitUpdate", { text: "rebound-note", sessionId: "s1" }, 3000));
        assert(emitted?.sent === true, "rebind-update-emitted", `test/emitUpdate resolved unexpectedly: ${JSON.stringify(emitted)}`);
        const addedUpdates = app.updateCalls.slice(beforeCount);
        assert(
          addedUpdates.some((entry) => entry.handler === "rebound" && entry.sessionID === "s1" && entry.text === "rebound-note"),
          "rebind-routes-updates-to-new-handler",
          `rebound onUpdate did not receive notification: ${JSON.stringify(addedUpdates)}`,
        );
        assert(
          !addedUpdates.some((entry) => entry.handler === "initial" && entry.text === "rebound-note"),
          "rebind-stops-old-update-handler",
          `old onUpdate still received notification: ${JSON.stringify(addedUpdates)}`,
        );
        const requestResult = await track(app, app.proc.request("test/serverRequest", { kind: "permission" }, 3000));
        assert(
          JSON.stringify(requestResult?.reply) ===
            JSON.stringify({
              jsonrpc: "2.0",
              id: requestResult?.serverId,
              result: { outcome: { outcome: "selected", optionId: "allow" } },
            }),
          "rebind-routes-server-request-to-new-handler",
          `unexpected server request reply after rebind: ${JSON.stringify(requestResult?.reply)}`,
        );
        const flushed = await track(app, app.proc.request("test/flushReverse", { duplicate: false }, 3000));
        const expectedFlushed = app.heldRequests + 1;
        assert(flushed?.flushed === expectedFlushed, "rebind-flush-ack", `flushReverse flushed ${String(flushed?.flushed)}, expected ${expectedFlushed} held request(s): ${JSON.stringify(flushed)}`);
        app.heldRequests = 0;
        const heldResult = await held;
        assert(heldResult?.flushed !== undefined, "rebind-preserves-in-flight-request", `held request lost after rebind: ${JSON.stringify(heldResult)}`);
      } catch (err) {
        if (app.disposed || app.proc.isClosed) return;
        throw err;
      }
      });
      return;
    }

    if (action.op === "initializeAuth") {
      try {
        await track(app, app.proc.initialize());
        assert(app.proc.protocolVersion === 1, "initialize-protocol-version-1", `protocolVersion=${String(app.proc.protocolVersion)}`);
        assert(JSON.stringify(app.proc.authMethods) === JSON.stringify([{ id: "oauth-personal" }]), "initialize-auth-methods-filtered", JSON.stringify(app.proc.authMethods));
        let unavailable = false;
        try { await track(app, app.proc.authenticate("oauth-business")); }
        catch (err) { unavailable = /Sign-in method "oauth-business" is unavailable/.test(err instanceof Error ? err.message : String(err)); }
        assert(unavailable, "authenticate-unlisted-method-rejected", "unlisted auth method was not rejected before wire call");
        if (app.disposed || app.proc.isClosed) return;
        const ok = await track(app, app.proc.authenticate("oauth-personal"));
        assert(ok?.methodId === "oauth-personal", "authenticate-listed-method-allowed", JSON.stringify(ok));
        app.initializeAuthChecked = true;
      } catch (err) {
        if (app.disposed || app.proc.isClosed) return;
        throw err;
      }
      return;
    }

    if (action.op === "closeStderrTail") {
      if (app.disposed || app.proc.isClosed || app.crashed) return;
      app.crashed = true;
      let outcome: "resolved" | "rejected" = "resolved";
      try { await track(app, app.proc.request("test/closeStderr", {}, 3000)); } catch { outcome = "rejected"; }
      assert(outcome === "rejected", "close-stderr-pending-rejected", "test/closeStderr request unexpectedly resolved");
      const rec = app.exitEvents.at(-1);
      if (rec?.code === 5) {
        assert(rec.tail === "acl-line\nsplit 🚀 done", "close-stderr-tail-exact", `unexpected close stderr tail: ${JSON.stringify(rec.tail)}`);
        assert(app.exitCount === 1, "close-stderr-single-exit-callback", `exitCount=${app.exitCount}`);
        app.closeStderrChecked = true;
      }
      return;
    }

    if (action.op === "crashWithHeldStdio") {
      app.crashed = true;
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await track(app, app.proc.request("test/crashHeldStdio", {}, 3000));
      } catch {
        outcome = "rejected";
      }
      assert(outcome === "rejected", "crash-held-stdio-rejects-pending", "test/crashHeldStdio request unexpectedly resolved");
      return;
    }

    if (action.op === "crashChild") {
      app.crashed = true;
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await track(app, app.proc.request("test/crash", {}, 3000));
      } catch {
        outcome = "rejected";
      }
      assert(outcome === "rejected", "crash-rejects-pending", "test/crash request unexpectedly resolved");
      return;
    }

    app.disposed = true;
    await app.proc.dispose(0);
  },
  observe(app): AcpSnapshot {
    return {
      disposed: app.disposed,
      crashed: app.crashed,
      isClosed: app.proc.isClosed,
      exitCount: app.exitCount,
      pendingSize: (app.proc as any).pending.size,
      inFlightRequests: app.inFlightRequests,
      doubleSettledCount: app.doubleSettledCount,
      closeStderrChecked: app.closeStderrChecked,
      initializeAuthChecked: app.initializeAuthChecked,
    };
  },
  async close(app) {
    for (const pid of app.heldChildPids) {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid); } catch {}
      }
    }
    await app.proc.dispose(0);
  },
});

export default test<Action>({
  id: "acp-process",
  maxSteps: 10,
  concurrency: 3,
  cover: {
    "crash-notified-once": 5,
    "disposed-drained": 5,
  },
  hosts: { acp: acpHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.acp;
    if (snap.disposed || snap.crashed) return [];
    return [
      choice({ op: "initializeAuth" }, 2),
      choice({ op: "closeStderrTail" }, 1),
      choice({ op: "echo", splitUtf8: false }, 3),
      choice({ op: "echo", splitUtf8: true }, 4),
      choice({ op: "holdAndAbort" }, 2),
      choice({ op: "holdAndTimeout" }, 2),
      choice({ op: "hold" }, 3),
      choice({ op: "flushReverse", duplicate: false }, 3),
      choice({ op: "flushReverse", duplicate: true }, 2),
      choice({ op: "emitNoise", kind: "null" }, 2),
      choice({ op: "emitNoise", kind: "number" }, 2),
      choice({ op: "emitNoise", kind: "array" }, 2),
      choice({ op: "emitNoise", kind: "badPermOptions" }, 3),
      choice({ op: "serverRequestReplies" }, 3),
      choice({ op: "rebindMidFlight" }, 3),
      choice({ op: "crashChild" }, 1),
      choice({ op: "crashWithHeldStdio" }, 1),
      choice({ op: "disposeNow" }, 1),
    ];
  },
  async act(w, action) {
    w.hosts.acp.send(action);
  },
  check(w) {
    const snap = w.snapshots.acp;
    w.collect(String(snap.exitCount), "exit-count");
    if (snap.closeStderrChecked) w.collect("close-stderr-checked");
    if (snap.initializeAuthChecked) w.collect("initialize-auth-checked");
    if (snap.crashed && snap.isClosed && snap.exitCount === 1) w.collect("crash-notified-once");
    if (snap.crashed && snap.disposed) w.collect("crash-and-disposed");
    if (snap.disposed && snap.isClosed && snap.pendingSize === 0) w.collect("disposed-drained");
    assert(
      snap.inFlightRequests === 0 && snap.pendingSize === 0,
      "no-pending-at-rest",
      `${snap.inFlightRequests} in-flight request(s) and ${snap.pendingSize} pending RPC entr(ies) at quiet`,
    );
    assert(
      snap.doubleSettledCount === 0,
      "no-double-settlement",
      `${snap.doubleSettledCount} RPC request(s) settled more than once`,
    );
    assert(
      snap.exitCount <= 1,
      "exit-notified-at-most-once",
      `onExit fired ${snap.exitCount} times for one AcpProcess`,
    );
    assert(!snap.crashed || snap.isClosed, "closed-after-crash", "AcpProcess reports open after child crash");
    assert(
      !snap.crashed || snap.disposed || snap.exitCount === 1,
      "exit-notified-on-crash",
      `expected 1 onExit callback after child crash, got ${snap.exitCount}`,
    );
    assert(!snap.disposed || snap.isClosed, "closed-after-dispose", "AcpProcess reports open after dispose");
    assert(!snap.disposed || snap.pendingSize === 0, "no-pending-after-dispose", `${snap.pendingSize} pending RPC entr(ies) after dispose`);
  },
});
