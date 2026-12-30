import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import type { AcpMcpServer } from "./code-mode-config.js";
import { armTimer, clearTimers, createNdjsonLineParser } from "./mcp-http.js";
import { SECRET_ENV_KEY_RE, scrubDeepValue } from "./security.mjs";
import { PLUGIN_VERSION } from "./prompt-guard.js";
import {
  AgyNotFoundError,
  MIN_AGY_ACP_VERSION,
  buildAgySpawnEnv,
  collectEnvApiKeySecrets,
  hasEnvGeminiApiKey,
  isVersionAtLeast,
  parseSemver,
  resolveAgyBinary,
  resolveExplicitAcpAuthMethod,
  scrubSecrets,
  terminateProcessTree,
} from "./binary.js";

export class AcpRpcError extends Error {
  readonly acpCode: unknown;
  readonly acpData: unknown;

  constructor(message: string, acpCode?: unknown, acpData?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.acpCode = acpCode;
    this.acpData = acpData;
  }
}

export class AcpTimeoutError extends Error {
  readonly acpTimeout = true as const;
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request ${method} timed out after ${timeoutMs}ms`);
    this.name = "AcpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

function getAcpErrorCode(err: unknown): unknown {
  if (err instanceof AcpRpcError) return err.acpCode;
  if (typeof err === "object" && err !== null && "acpCode" in err) return err.acpCode;
  return undefined;
}

interface AcpModelVariant { readonly id: string; readonly acpModelId: string; readonly thoughtLevel?: string; }
export interface AcpDiscoveredModel {
  readonly id: string; readonly name: string; readonly family?: string;
  readonly variants: readonly AcpModelVariant[]; readonly defaultAcpModelId: string;
  readonly contextLimit?: number; readonly deprecated?: boolean;
}
interface AcpPermissionOption { readonly optionId: string; readonly name?: string; readonly kind?: string; readonly _meta?: Record<string, unknown>; }
export interface AcpPermissionRequestParams {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string; readonly title?: string; readonly name?: string; readonly kind?: string;
    readonly rawInput?: unknown; readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>;
    readonly content?: ReadonlyArray<unknown>;
  };
  readonly options?: ReadonlyArray<AcpPermissionOption>;
}
export type AcpPermissionOutcome = { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" };
export interface AcpElicitationRequestParams {
  readonly sessionId?: string; readonly toolCallId?: string; readonly mode?: string; readonly message?: string;
  readonly requestedSchema?: Record<string, unknown>; readonly url?: string;
}
export type AcpElicitationOutcome = { readonly action: "accept"; readonly content: Record<string, unknown> } | { readonly action: "decline" | "cancel" };
export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly blob?: string } }
  | { readonly type: "resource_link"; readonly uri: string; readonly name?: string; readonly mimeType?: string };
export interface AcpSessionUpdate {
  readonly sessionUpdate: string;
  readonly content?: { readonly type?: string; readonly text?: string } | ReadonlyArray<unknown>;
  readonly toolCallId?: string; readonly name?: string; readonly title?: string; readonly kind?: string; readonly status?: string;
  readonly args?: unknown; readonly rawInput?: unknown; readonly rawOutput?: unknown; readonly locations?: unknown;
  readonly used?: number; readonly size?: number; readonly entries?: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
}
export interface AcpPromptResult { readonly stopReason?: string; readonly usage?: Record<string, unknown>; }

export interface AcpProcessOptions {
  readonly spawnCwd?: string; readonly binaryPath?: string; readonly authMethod?: string; readonly apiKey?: string;
  readonly command?: string; readonly args?: readonly string[]; readonly env?: NodeJS.ProcessEnv;
  readonly mcpServers?: readonly AcpMcpServer[];
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  readonly onPermissionRequest?: (params: AcpPermissionRequestParams) => Promise<AcpPermissionOutcome>;
  readonly onElicitationRequest?: (params: AcpElicitationRequestParams) => Promise<AcpElicitationOutcome>;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void;
  readonly exitCloseGraceMs?: number;
}

const cleanDisplayName = (raw: string | undefined, fallback: string) => (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback;
const DEFAULT_THOUGHT_ORDER: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const posInt = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && Math.trunc(n) > 0 ? Math.trunc(n) : undefined);
const contextLimitFor = (contextLimitsByModel: ReadonlyMap<string, number> | undefined, id: string, defId: string): number | undefined => posInt(contextLimitsByModel?.get(id)) ?? posInt(contextLimitsByModel?.get(defId));

/** Builds the normalized OpenCode model catalog from an ACP `session/new` response. */
export function buildModelCatalog(
  sessionResult: any,
  thoughtLevelsByModel?: ReadonlyMap<string, readonly string[]>,
  contextLimitsByModel?: ReadonlyMap<string, number>,
  probedDefaultThoughtLevels?: ReadonlyMap<string, string>,
): readonly AcpDiscoveredModel[] {
  const available: Array<{ modelId: string; name?: string }> = sessionResult?.models?.availableModels ?? [];
  const configOpts: Array<any> = sessionResult?.configOptions ?? [];
  const modelOpt = configOpts.find((c) => c?.id === "model"), thoughtOpt = configOpts.find((c) => c?.id === "thought_level");
  const currentModelId: string | undefined = typeof sessionResult?.models?.currentModelId === "string" ? sessionResult.models.currentModelId.trim() : undefined;
  const activeConfigModel: string | undefined = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue.trim() : undefined;
  const activeThoughtLevel: string | undefined = typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue.trim().toLowerCase() : undefined;
  const thoughtOrder: readonly string[] = Array.isArray(thoughtOpt?.options) ? thoughtOpt.options.map((o: any) => String(o.value)) : DEFAULT_THOUGHT_ORDER;
  const knownLevels = new Set(thoughtOrder);
  const baseList: Array<{ value: string; name: string }> = Array.isArray(modelOpt?.options) ? modelOpt.options.map((o: any) => ({ value: String(o.value), name: String(o.name ?? o.value) })) : [];

  const makeEntry = (id: string, name: string | undefined, variants: readonly AcpModelVariant[], defaultAcpModelId: string): AcpDiscoveredModel => {
    const contextLimit = contextLimitFor(contextLimitsByModel, id, defaultAcpModelId);
    return { id, name: cleanDisplayName(name, id), family: id, variants, defaultAcpModelId, ...(contextLimit ? { contextLimit } : {}) };
  };

  if (baseList.length === 0 && available.length === 0) return [];
  if (baseList.length === 0) return available.map((m) => makeEntry(m.modelId, m.name, [], m.modelId));

  const availIds = new Set(available.map((m) => m.modelId)), baseIds = new Set(baseList.map((b) => b.value)), matched = new Set<string>();
  const availableByBase = new Map<string, Array<{ modelId: string; name?: string }>>();
  for (const m of available) {
    if (baseIds.has(m.modelId)) continue;
    for (let i = m.modelId.indexOf("-"); i !== -1; i = m.modelId.indexOf("-", i + 1)) {
      const baseId = m.modelId.slice(0, i);
      if (!baseIds.has(baseId)) continue;
      let list = availableByBase.get(baseId);
      if (!list) availableByBase.set(baseId, list = []);
      list.push(m);
    }
  }
  const catalog = baseList.map((base) => {
    const variants: AcpModelVariant[] = [], seen = new Set<string>();
    if (availIds.has(base.value)) matched.add(base.value);
    const probed = thoughtLevelsByModel?.get(base.value);
    for (const level of probed ?? thoughtOrder) {
      knownLevels.add(level);
      const candidate = `${base.value}-${level}`;
      if (availIds.has(candidate) && !baseIds.has(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level });
        seen.add(level);
        matched.add(candidate);
      } else if (probed) {
        variants.push({ id: level, acpModelId: base.value, thoughtLevel: level });
        seen.add(level);
      }
    }
    const prefix = `${base.value}-`;
    for (const m of availableByBase.get(base.value) ?? []) {
      if (matched.has(m.modelId)) continue;
      const suffix = m.modelId.slice(prefix.length);
      if (!suffix || seen.has(suffix)) continue;
      variants.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: knownLevels.has(suffix) ? suffix : undefined });
      seen.add(suffix);
      matched.add(m.modelId);
    }
    let defId: string;
    if (availIds.has(base.value)) {
      defId = base.value;
    } else {
      const byAcpId = new Map<string, AcpModelVariant>(), byId = new Map<string, AcpModelVariant>();
      for (const v of variants) {
        if (!byAcpId.has(v.acpModelId)) byAcpId.set(v.acpModelId, v);
        if (!byId.has(v.id)) byId.set(v.id, v);
      }
      const probedDefault = probedDefaultThoughtLevels?.get(base.value)?.toLowerCase();
      const reported = (currentModelId ? byAcpId.get(currentModelId) : undefined)
        ?? (activeConfigModel === base.value && activeThoughtLevel ? byId.get(activeThoughtLevel) : undefined)
        ?? (probedDefault ? byId.get(probedDefault) : undefined);
      defId = reported?.acpModelId ?? byId.get("medium")?.acpModelId ?? byId.get("high")?.acpModelId ?? variants[0]?.acpModelId ?? base.value;
    }
    return makeEntry(base.value, base.name, variants, defId);
  });
  for (const m of available) if (!matched.has(m.modelId) && !baseIds.has(m.modelId)) catalog.push(makeEntry(m.modelId, m.name, [], m.modelId));
  return catalog;
}

/** Resolves a base model ID and optional effort variant into an ACP target model ID. */
export function resolveAcpModelTarget(models: readonly AcpDiscoveredModel[], baseModelId: string, variant?: string): { acpModelId: string; baseModelId: string; thoughtLevel?: string } {
  const trimmed = variant?.trim(), normalized = trimmed && trimmed.toLowerCase() !== "default" ? trimmed : undefined;
  const found = models.find((m) => m.id === baseModelId);
  if (!found) return { baseModelId, acpModelId: normalized ? `${baseModelId}-${normalized}` : baseModelId, thoughtLevel: normalized };
  const matched = normalized ? found.variants.find((v) => v.id === normalized) : undefined;
  if (matched) return { baseModelId: found.id, acpModelId: matched.acpModelId, thoughtLevel: matched.thoughtLevel };
  return { baseModelId: found.id, acpModelId: found.defaultAcpModelId, thoughtLevel: undefined };
}

interface PendingRpc { readonly resolve: (v: any) => void; readonly reject: (r?: any) => void; readonly timer?: ReturnType<typeof setTimeout>; readonly signal?: AbortSignal; readonly onAbort?: () => void; }

const DEFAULT_ACP_ARGS = ["acp", "--stdio"] as const;
const DEFAULT_EXIT_CLOSE_GRACE_MS = 750;
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024, MAX_STDERR_LINES = 200, MAX_STDERR_BUFFER_CHARS = 64 * 1024, MAX_STDERR_TOTAL_CHARS = 256 * 1024;

const SENSITIVE_HTTP_HEADER_RE = /authorization|cookie|token|secret|key|auth/i;

function collectMcpEnvSecrets(servers?: readonly AcpMcpServer[]): readonly string[] {
  const values = new Set<string>();
  for (const s of servers ?? []) {
    if (s.type === "http") {
      for (const h of s.headers ?? []) {
        if (!h.value || h.value.length < 6) continue;
        const isBearer = h.value.startsWith("Bearer "), bearer = isBearer ? h.value.slice(7) : "";
        if (SENSITIVE_HTTP_HEADER_RE.test(h.name) || isBearer) {
          values.add(h.value);
          if (bearer.length >= 6) values.add(bearer);
        }
      }
    } else {
      for (const e of s.env ?? []) if (e.value && e.value.length >= 6 && SECRET_ENV_KEY_RE.test(e.name)) values.add(e.value);
    }
  }
  return [...values];
}

/** Manages a single unmodified `agy acp --stdio` child process over NDJSON JSON-RPC. */
export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutParser: ReturnType<typeof createNdjsonLineParser>;
  private stderrParser: ReturnType<typeof createNdjsonLineParser>;
  private stderrLines: string[] = [];
  private stderrTotalChars = 0;
  private closed = false;
  private exitNotified = false;
  private exitCloseTimer?: ReturnType<typeof setTimeout>;
  private stdinErrorTimer?: ReturnType<typeof setTimeout>;
  private exitFinalized = false;
  private disposePromise?: Promise<void>;
  private disposeImmediate = false;
  private binary: string;
  private stderrSecrets: readonly string[];
  private readonly processEnvSecrets: readonly string[];
  private readonly mergedEnv: NodeJS.ProcessEnv;
  private lastMcpServers?: readonly AcpMcpServer[];
  private _agentVersion?: string;
  private _agentCapabilities?: Record<string, any>;
  private _protocolVersion?: number;
  private _authMethods?: ReadonlyArray<{ readonly id: string }>;

  constructor(private options: AcpProcessOptions) {
    const envOverrides = options.env;
    this.mergedEnv = envOverrides ? { ...process.env, ...envOverrides } : process.env;
    const resolveEnv = envOverrides && (envOverrides.AGY_BIN !== undefined || envOverrides.PATH !== undefined || envOverrides.Path !== undefined) ? envOverrides : process.env;
    this.binary = options.command ?? options.binaryPath ?? resolveAgyBinary(resolveEnv);
    const spawnEnv = buildAgySpawnEnv(process.env, process.platform, options.authMethod, options.apiKey, envOverrides);
    this.processEnvSecrets = collectEnvApiKeySecrets(options.apiKey, spawnEnv);
    this.lastMcpServers = options.mcpServers;
    this.stderrSecrets = [...new Set([...this.processEnvSecrets, ...collectMcpEnvSecrets(options.mcpServers)])];
    this.stdoutParser = createNdjsonLineParser((line) => this.handleLine(line), {
      maxBytes: MAX_STDOUT_BUFFER_BYTES,
      onOverflow: () => {
        this.failAllPending(new Error(`Antigravity output exceeded the ${MAX_STDOUT_BUFFER_BYTES}-byte buffer limit; stopping process.`));
        void this.dispose(0);
      },
    });
    this.stderrParser = createNdjsonLineParser((line) => this.pushStderrLine(line), { raw: true, maxLineChars: MAX_STDERR_BUFFER_CHARS });
    this.proc = spawn(this.binary, options.args ? [...options.args] : [...DEFAULT_ACP_ARGS], {
      cwd: typeof options.spawnCwd === "string" && options.spawnCwd.trim() ? options.spawnCwd : os.tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    this.proc.stdin.on("error", (err) => {
      this.closed = true;
      if (this.exitFinalized || this.disposePromise || this.proc.exitCode !== null || this.proc.signalCode !== null) return;
      this.stdinErrorTimer = armTimer(this.stdinErrorTimer, () => {
        this.stdinErrorTimer = undefined;
        if (this.exitFinalized || this.disposePromise) return;
        this.failAllPending(err);
        void this.dispose(0);
      }, this.resolveExitCloseGraceMs());
    });
    this.proc.stdout.on("error", () => {});
    this.proc.stderr.on("error", () => {});
    this.proc.stdout.on("data", (chunk: Buffer) => this.stdoutParser.push(chunk));
    this.proc.stderr.on("data", (chunk: Buffer) => this.stderrParser.push(chunk));
    this.proc.on("error", (err) => {
      this.closed = true;
      this.failAllPending((err as NodeJS.ErrnoException)?.code === "ENOENT" ? new AgyNotFoundError(this.binary) : err);
    });
    this.proc.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.stdinErrorTimer = clearTimers(this.stdinErrorTimer);
      this.closed = true;
      if (!this.exitFinalized) this.exitCloseTimer = armTimer(this.exitCloseTimer, () => this.finalizeExit(code, signal, true), this.resolveExitCloseGraceMs());
    });
    this.proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      this.finalizeExit(code, signal, false);
    });
  }

  private resolveExitCloseGraceMs(): number {
    return typeof this.options.exitCloseGraceMs === "number" && Number.isFinite(this.options.exitCloseGraceMs) && this.options.exitCloseGraceMs >= 0
      ? this.options.exitCloseGraceMs
      : DEFAULT_EXIT_CLOSE_GRACE_MS;
  }

  private finalizeExit(code: number | null, signal: NodeJS.Signals | null, fromExitTimer: boolean): void {
    this.stdinErrorTimer = this.exitCloseTimer = clearTimers(this.stdinErrorTimer, this.exitCloseTimer);
    this.closed = true;
    if (this.exitFinalized) return;
    this.exitFinalized = true;
    this.stderrParser.flush();
    const tail = this.stderrLines.join("\n");
    this.failAllPending(new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`));
    if (!this.exitNotified) {
      this.exitNotified = true;
      this.options.onExit?.(code, signal, tail);
    }
    if (fromExitTimer) {
      void terminateProcessTree(this.proc, 0).catch(() => {});
      this.destroyStreams();
    }
  }

  get isClosed(): boolean { return this.closed; }
  get agentVersion(): string | undefined { return this._agentVersion; }
  get protocolVersion(): number | undefined { return this._protocolVersion; }
  get authMethods(): ReadonlyArray<{ readonly id: string }> | undefined { return this._authMethods; }

  rebindHandlers(handlers: Pick<AcpProcessOptions, "onUpdate" | "onPermissionRequest" | "onElicitationRequest" | "onExit">): void {
    this.options = { ...this.options, ...handlers };
  }

  setMcpServers(servers: readonly AcpMcpServer[]): void {
    this.options = { ...this.options, mcpServers: servers };
    if (servers === this.lastMcpServers) return;
    this.lastMcpServers = servers; this.stderrSecrets = [...new Set([...this.processEnvSecrets, ...collectMcpEnvSecrets(servers)])];
  }

  private sessionCap = (key: "resume" | "fork" | "close") => {
    const sc = this._agentCapabilities?.sessionCapabilities;
    return sc && typeof sc === "object" ? Boolean(sc[key]) : true;
  };
  supportsResumeSession = () => this.sessionCap("resume");
  supportsForkSession = () => this.sessionCap("fork");
  supportsCloseSession = () => this.sessionCap("close");
  supportsImage = () => { const pc = this._agentCapabilities?.promptCapabilities; return pc && typeof pc === "object" ? Boolean(pc.image) : true; };
  supportsAudio = () => Boolean(this._agentCapabilities?.promptCapabilities?.audio);
  supportsEmbeddedContext = () => Boolean(this._agentCapabilities?.promptCapabilities?.embeddedContext);
  supportsSystemPromptAppend = () => Boolean((this._agentCapabilities as any)?._meta?.antigravity?.systemPrompt?.append);

  private pushStderrLine(rawLine: string): void {
    const scrubbed = scrubSecrets(rawLine, this.stderrSecrets);
    this.stderrLines.push(scrubbed);
    this.stderrTotalChars += scrubbed.length;
    while (
      this.stderrLines.length > 0
      && (this.stderrLines.length > MAX_STDERR_LINES || (this.stderrLines.length > 1 && this.stderrTotalChars > MAX_STDERR_TOTAL_CHARS))
    ) {
      this.stderrTotalChars -= this.stderrLines.shift()!.length;
    }
    if (this.stderrLines.length === 1 && this.stderrTotalChars > MAX_STDERR_TOTAL_CHARS) {
      const trimmed = this.stderrLines[0]!.slice(-MAX_STDERR_TOTAL_CHARS);
      this.stderrLines[0] = trimmed;
      this.stderrTotalChars = trimmed.length;
    }
  }

  private destroyStreams(): void {
    try { this.proc.stdin.end?.(); } catch {}
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) { try { (s as { destroy?: () => void }).destroy?.(); } catch {} }
  }

  private settlePending(id: number): PendingRpc | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    clearTimers(entry.timer);
    if (entry.signal && entry.onAbort) { try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {} }
    this.pending.delete(id);
    return entry;
  }

  private failAllPending = (err: Error) => { for (const id of [...this.pending.keys()]) this.settlePending(id)?.reject(err); };

  private parseRpcError(errObj: unknown): AcpRpcError {
    const rec = typeof errObj === "object" && errObj !== null
      ? (errObj as { code?: unknown; message?: unknown; data?: unknown })
      : undefined;
    const code = rec?.code;
    const rawMessage = rec?.message;
    const rawData = rec?.data;
    const msg = typeof rawMessage === "string"
      ? `${rawMessage}${code !== undefined ? ` (ACP code ${String(code)})` : ""}`
      : (JSON.stringify(errObj) ?? String(errObj));
    let scrubbedData: unknown;
    if (rawData === undefined || typeof rawData === "string") {
      scrubbedData = typeof rawData === "string" ? scrubSecrets(rawData, this.stderrSecrets) : rawData;
    } else {
      scrubbedData = scrubDeepValue(rawData, this.stderrSecrets);
    }
    return new AcpRpcError(scrubSecrets(msg, this.stderrSecrets), code, scrubbedData);
  }

  private handleLine(line: string): void {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const entry = this.settlePending(Number(msg.id));
      if (entry) if (msg.error) entry.reject(this.parseRpcError(msg.error)); else entry.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
      const replyAsync = <T>(fn: () => Promise<T>, mapOk: (r: T) => unknown, fallback: unknown) =>
        void Promise.resolve().then(fn).then(
          (r) => this.write({ jsonrpc: "2.0", id: msg.id, result: mapOk(r) }),
          () => this.write({ jsonrpc: "2.0", id: msg.id, result: fallback }),
        );
      if (msg.method === "session/request_permission") {
        const handler = this.options.onPermissionRequest;
        const reqOpts = Array.isArray(msg.params?.options) ? msg.params.options : [];
        if (handler) {
          replyAsync(
            () => handler(msg.params as AcpPermissionRequestParams),
            (outcome) => ({
              outcome: outcome?.outcome === "selected" && (typeof outcome.optionId !== "string" || !reqOpts.some((o: any) => o?.optionId === outcome.optionId))
                ? { outcome: "cancelled" }
                : outcome,
            }),
            { outcome: { outcome: "cancelled" } },
          );
        } else {
          const rej = reqOpts.find((o: any) => o?.kind === "reject_once")
            ?? reqOpts.find((o: any) => !o?.kind && typeof o?.optionId === "string" && /reject|deny/i.test(o.optionId) && !/always/i.test(o.optionId));
          this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome: typeof rej?.optionId === "string" ? { outcome: "selected", optionId: rej.optionId } : { outcome: "cancelled" } } });
        }
      } else if (msg.method === "elicitation/create") {
        const handler = this.options.onElicitationRequest;
        if (handler) replyAsync(() => handler(msg.params as AcpElicitationRequestParams), (r) => r, { action: "cancel" });
        else this.write({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } });
      } else {
        this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.update && typeof msg.params.update === "object") {
      try { this.options.onUpdate?.(String(msg.params.sessionId ?? ""), msg.params.update as AcpSessionUpdate); }
      catch (err) {
        this.failAllPending(err instanceof Error ? err : new Error(`onUpdate handler failed: ${String(err)}`));
        void this.dispose(0);
      }
    }
  }

  private write(payload: unknown): boolean {
    if (this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null || !this.proc.stdin.writable) return false;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch { return false; }
  }

  request<T = any>(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`));
    if (signal?.aborted) return Promise.reject((signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => this.settlePending(id)?.reject((signal?.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`));
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => { this.settlePending(id)?.reject(new AcpTimeoutError(method, timeoutMs)); }, timeoutMs)
        : undefined;
      this.pending.set(id, { resolve, reject, timer, signal, onAbort });
      try { signal?.addEventListener("abort", onAbort, { once: true }); } catch {}
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.settlePending(id);
        reject(this.proc.pid === undefined ? new AgyNotFoundError(this.binary) : new Error(`Cannot write ${method}: agy acp pipe is closed`));
      }
    });
  }

  notify = (method: string, params: unknown): void => { this.write({ jsonrpc: "2.0", method, params }); };

  async initialize(): Promise<any> {
    const res = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: this.options.onElicitationRequest ? { elicitation: { form: {} } } : {},
      clientInfo: { name: "opencode-agy-client", version: PLUGIN_VERSION },
    }, 15_000);
    this._protocolVersion = typeof res?.protocolVersion === "number" ? res.protocolVersion : undefined;
    this._authMethods = Array.isArray(res?.authMethods)
      ? res.authMethods.filter((m: any) => m && typeof m.id === "string").map((m: any) => ({ id: m.id }))
      : undefined;
    if (res?.agentCapabilities && typeof res.agentCapabilities === "object") this._agentCapabilities = res.agentCapabilities;
    const ver = typeof res?.agentInfo?.version === "string" ? res.agentInfo.version.trim() : undefined;
    if (ver) {
      this._agentVersion = ver;
      if (parseSemver(ver) && !isVersionAtLeast(ver, MIN_AGY_ACP_VERSION)) throw new Error(`Antigravity CLI v${ver} is unsupported (requires >= ${MIN_AGY_ACP_VERSION.join(".")}). Update "agy" and run /agy-refresh.`);
    }
    return res;
  }

  private sessionRpc(method: string, base: Record<string, unknown>, cwd: string, meta: Record<string, unknown> | undefined, timeoutMs: number, signal?: AbortSignal) {
    return this.request(method, { ...base, cwd, mcpServers: this.options.mcpServers ?? [], ...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}) }, timeoutMs, signal);
  }
  newSession = (cwd: string, meta?: Record<string, unknown>, signal?: AbortSignal) => this.sessionRpc("session/new", {}, cwd, meta, 30_000, signal);
  resumeSession = (sessionId: string, cwd: string, meta?: Record<string, unknown>, signal?: AbortSignal) => this.sessionRpc("session/resume", { sessionId }, cwd, meta, 20_000, signal);
  forkSession = (sessionId: string, cwd: string, meta?: Record<string, unknown>, signal?: AbortSignal) => this.sessionRpc("session/fork", { sessionId }, cwd, meta, 20_000, signal);
  setModel = (sessionId: string, modelId: string, signal?: AbortSignal) => this.request("session/set_model", { sessionId, modelId }, 10_000, signal);
  setConfigOption = (sessionId: string, configId: string, value: string, signal?: AbortSignal) => this.request("session/set_config_option", { sessionId, configId, value }, 10_000, signal);
  prompt = (sessionId: string, prompt: readonly AcpContentBlock[], options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<AcpPromptResult> =>
    this.request("session/prompt", { sessionId, prompt }, options?.timeoutMs ?? 0, options?.signal);
  notifyCancel = (sessionId: string): void => this.notify("session/cancel", { sessionId });
  closeSession = (sessionId: string, timeoutMs = 5_000) => this.request("session/close", { sessionId }, timeoutMs).catch(() => false);

  private effectiveEnv() {
    return this.mergedEnv;
  }

  async authenticateIfConfigured(authMethod?: string): Promise<boolean> {
    const env = this.effectiveEnv();
    const methodId = resolveExplicitAcpAuthMethod(env, authMethod ?? this.options.authMethod);
    if (!methodId) return false;
    await this.authenticate(methodId);
    return true;
  }

  async withAuthRetry<T>(fn: () => Promise<T>, alreadyAuthenticated: boolean): Promise<T> {
    try { return await fn(); }
    catch (err) {
      if (!alreadyAuthenticated && getAcpErrorCode(err) === -32000) { await this.authenticate(); return await fn(); }
      throw err;
    }
  }

  async authenticate(explicitMethodId?: string): Promise<any | undefined> {
    const env = this.effectiveEnv();
    const methodId = explicitMethodId ?? resolveExplicitAcpAuthMethod(env, this.options.authMethod) ?? "oauth-personal";
    if (this._authMethods && this._authMethods.length > 0 && !this._authMethods.some((m) => m.id === methodId)) {
      throw new Error(`Sign-in method "${methodId}" is unavailable (available: ${this._authMethods.map((m) => m.id).join(", ")}). Run /connect to choose a supported method.`);
    }
    const hasKey = Boolean(typeof this.options.apiKey === "string" && this.options.apiKey.trim()) || hasEnvGeminiApiKey(env);
    if (methodId === "gemini-api-key" && !hasKey) throw new Error('Sign-in method "gemini-api-key" requires a Gemini API key (via /connect or GEMINI_API_KEY).');
    try { return await this.request("authenticate", { methodId }, 10_000); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Method not found|Unsupported client method|-32601|already (?:authenticated|logged in|signed in)/i.test(msg)) return undefined;
      throw err;
    }
  }

  dispose(graceMs = 1500): Promise<void> {
    if (this.disposePromise) {
      if (graceMs <= 0 && !this.disposeImmediate) {
        this.disposeImmediate = true;
        return terminateProcessTree(this.proc, 0).catch(() => {}).then(() => this.disposePromise!);
      }
      return this.disposePromise;
    }
    this.stdinErrorTimer = this.exitCloseTimer = clearTimers(this.stdinErrorTimer, this.exitCloseTimer);
    const immediate = this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null || graceMs <= 0;
    this.disposeImmediate = immediate;
    this.closed = true;
    this.failAllPending(new Error(graceMs <= 0 ? "Antigravity process halted immediately" : "Antigravity process closed"));
    this.disposePromise = (async () => {
      if (!immediate) { try { this.proc.stdin.end(); } catch {} }
      await terminateProcessTree(this.proc, immediate ? 0 : graceMs);
      this.destroyStreams();
    })();
    return this.disposePromise;
  }
}
