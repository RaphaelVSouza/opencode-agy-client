import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpBridgeHost, canonicalizePathAsync, dispatchMcpRpc, isPlainRecord, mcpErrorResult, mcpJsonResult,
  mcpObjectSchema, mcpToolAnnotations, nonEmpty, normalizePathKey, parseToolArgs, readToolArguments, singleFlight,
  validateMcpStringArg, validateOptionalBooleanArg, type McpSessionCapability, type McpTextToolResult,
} from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";

export const WORKTREE_TOOL_LIST = "worktree_list";
export const WORKTREE_TOOL_CREATE = "worktree_create";
export const WORKTREE_TOOL_REMOVE = "worktree_remove";
export const WORKTREE_TOOL_SESSION_MOVE = "session_move";

const WORKTREE_MCP_SERVER_NAME = "opencode-worktree";
const FORCE_REQUIRED_MESSAGE_RE = /uncommitted|untracked|modified|dirty|contains modified|working tree/i;
const SESSION_MOVE_NOTE = "Session move is queued and takes effect after this turn completes. End this turn without running destination-dependent edits or commands so the next turn starts in the destination directory.";

export const isOpenCodeWorktreeToolName = (name: string): boolean =>
  /^(?:mcp_)?opencode[-_]worktree(?:_[0-9a-f]{8})?(?:_(?:(?:worktree_)?(?:list|create|remove)|session_move))?$/i.test(name.trim());

export type OpenCodeWorktreeHostContext = Partial<Pick<Plugin.Context, "worktree" | "session" | "permission">> & {
  readonly projectID?: string;
};

interface RecordedWorktree { readonly name?: string; readonly directory: string; readonly branch?: string; readonly strategy?: string; }

interface WorktreeSessionCapability extends McpSessionCapability { cwd: string; }
interface ActiveCall { run<T>(start: () => Promise<T> | T): Promise<T>; check(): void; }
type ValidatePathOptions = { readonly canonicalize?: (value: string) => Promise<string>; readonly destination?: boolean; readonly resolved?: string };

export function buildOpenCodeWorktreeInstructionBlock(toolNames: readonly string[]): string | undefined {
  const available = toolNames.filter((name) => name.trim().length > 0);
  if (available.length === 0) return undefined;
  const lines = [
    "[OpenCode worktrees]",
    `Use the ${WORKTREE_MCP_SERVER_NAME} MCP server tools for OpenCode worktree management and for moving this session to another directory. Available tools: ${available.join(", ")}.`,
    ...(available.includes(WORKTREE_TOOL_SESSION_MOVE)
      ? [`\`${WORKTREE_TOOL_SESSION_MOVE}\` is queued and takes effect after the current turn completes. End the turn after calling it without running destination-dependent edits or commands so the next turn starts in the destination directory.`]
      : []),
    ...(available.includes(WORKTREE_TOOL_CREATE)
      ? [`Omit \`directory\` in \`${WORKTREE_TOOL_CREATE}\` so OpenCode's configured \`worktree.directory\` applies as the parent directory. Pass \`name\` for the leaf folder and \`branch\` only for an existing starting ref.`]
      : []),
  ];
  return lines.join("\n");
}

export function normalizeRecordedWorktrees(raw: unknown): RecordedWorktree[] {
  if (!Array.isArray(raw)) return [];
  const out: RecordedWorktree[] = [];
  for (const item of raw) {
    const directory = isPlainRecord(item) ? nonEmpty(item.directory) : undefined;
    if (!directory) continue;
    const name = nonEmpty(item.name), branch = nonEmpty(item.branch), strategy = nonEmpty(item.strategy);
    out.push({ ...(name ? { name } : {}), directory, ...(branch ? { branch } : {}), ...(strategy ? { strategy } : {}) });
  }
  return out;
}

function extractWorktreeError(error: unknown, seen = new Set<unknown>()): { readonly message: string; readonly forceRequired: boolean } | undefined {
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const rec = error as Record<string, unknown>;
  const data = isPlainRecord(rec.data) ? rec.data : undefined;
  const tag = `${typeof rec._tag === "string" ? rec._tag : ""} ${typeof rec.name === "string" ? rec.name : ""}`;
  const isWt = /worktree/i.test(tag);
  const ownMsg = nonEmpty(rec.message);
  if (data && (isWt || typeof data.forceRequired === "boolean")) {
    const msg = nonEmpty(data.message) || ownMsg;
    return { message: msg || "Worktree operation failed.", forceRequired: data.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(msg) };
  }
  if (typeof rec.forceRequired === "boolean" || isWt) return { message: ownMsg || "Worktree operation failed.", forceRequired: rec.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(ownMsg) };
  const nested: unknown[] = [...["cause", "error", "failure", "reason"].map((k) => rec[k]), ...(Array.isArray(rec.reasons) ? rec.reasons : []), ...Object.getOwnPropertySymbols(error).map((s) => (rec as Record<symbol, unknown>)[s])];
  for (const cand of nested) { const found = extractWorktreeError(cand, seen); if (found) return found; }
  return ownMsg && FORCE_REQUIRED_MESSAGE_RE.test(ownMsg) ? { message: ownMsg, forceRequired: true } : undefined;
}

const WORKTREE_REMOVE_FAILURE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/does not exist|no such|not found|enoent|missing/, "the worktree directory no longer exists. Call worktree_list to list recorded worktrees"],
  [/not a recorded|not registered|not.*recorded|unknown worktree/, "it is not a recorded OpenCode worktree for this project. Call worktree_list to list recorded worktrees"],
  [/strategy/, "the worktree removal strategy is unavailable. Call worktree_list to list recorded worktrees"],
  [/modified|untracked|uncommitted|dirty|working tree/, "the worktree has modified or untracked files. Ask the user before retrying worktree_remove with force: true"],
];
function describeWorktreeRemoveFailure(message: string): string {
  const lower = message.toLowerCase();
  return WORKTREE_REMOVE_FAILURE_HINTS.find(([pattern]) => pattern.test(lower))?.[1]
    ?? "removal failed. Call worktree_list to list recorded worktrees and verify the directory before retrying";
}

const fail = (error: string): McpTextToolResult => mcpErrorResult(error);
const ok = (value: unknown): McpTextToolResult => mcpJsonResult(value);
const createCanonicalizeCache = (): ((value: string) => Promise<string>) => {
  const cache = new Map<string, Promise<string>>();
  return (value) => {
    const key = normalizePathKey(value);
    let pending = cache.get(key);
    if (!pending) { pending = canonicalizePathAsync(value); cache.set(key, pending); }
    return pending;
  };
};
async function findLexicalFirst<T extends RecordedWorktree>(entries: readonly T[], isLexical: (entry: T) => boolean, isCanonical: (entry: T) => Promise<boolean>): Promise<T | undefined> {
  const lexical = entries.filter(isLexical), lexicalCanonical = await Promise.all(lexical.map(isCanonical));
  const match = lexical.find((_, i) => lexicalCanonical[i]);
  if (match) return match;
  const rest = entries.filter((entry) => !isLexical(entry)), restCanonical = await Promise.all(rest.map(isCanonical));
  return rest.find((_, i) => restCanonical[i]);
}
const expandDir = (raw: string, cwd: string) => raw === "~" ? os.homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(os.homedir(), raw.slice(2)) : path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);

const WORKTREE_TOOL_DEFINITIONS: ReadonlyArray<{ readonly name: string } & Record<string, unknown>> = [
  {
    name: WORKTREE_TOOL_LIST,
    description: "List recorded OpenCode Git worktrees for this project. Set refresh: true after manual git worktree changes.",
    annotations: mcpToolAnnotations({ readOnly: true, idempotent: true }),
    inputSchema: mcpObjectSchema({
      refresh: { type: "boolean", description: "When true, reconcile OpenCode's recorded worktree inventory from Git before listing." },
    }),
  },
  {
    name: WORKTREE_TOOL_CREATE,
    description: "Create an OpenCode Git worktree for this project and return its directory. Leave directory omitted so OpenCode's worktree.directory setting applies.",
    annotations: mcpToolAnnotations(),
    inputSchema: mcpObjectSchema({
      name: { type: "string", description: "Optional leaf directory name created under the worktree parent." },
      branch: { type: "string", description: "Optional existing Git starting ref (branch, tag, or commit). This selects the base commit and does not create a new branch name." },
      from: { type: "string", description: "Optional existing source checkout directory path (must already exist on disk; pass branch for a starting ref)." },
      directory: { type: "string", description: "Optional parent directory override for new worktrees. Omit it to use OpenCode's configured worktree.directory." },
    }),
  },
  {
    name: WORKTREE_TOOL_REMOVE,
    description: "Remove a recorded OpenCode worktree after an edit permission decision. Refuses unrecorded directories and the current session directory.",
    annotations: mcpToolAnnotations({ destructive: true }),
    inputSchema: mcpObjectSchema({
      directory: { type: "string", description: "Directory of a recorded worktree to remove." },
      force: { type: "boolean", description: "Remove even when the worktree has local changes." },
    }, ["directory"]),
  },
  {
    name: WORKTREE_TOOL_SESSION_MOVE,
    description: "Move this session to another directory. The move is queued and takes effect after the current turn completes.",
    annotations: mcpToolAnnotations({ idempotent: true }),
    inputSchema: mcpObjectSchema({
      directory: { type: "string", description: "Destination directory. Relative paths and ~ resolve against the current session directory." },
    }, ["directory"]),
  },
];

export class WorktreeBridgeHost extends LoopbackMcpBridgeHost<WorktreeSessionCapability> {
  private readonly activeRemovals = new Set<string>();
  private readonly refreshInFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly openCodeCtx: OpenCodeWorktreeHostContext,
    private readonly getSessionAgent: (sessionID: string) => string | undefined,
    options?: { readonly enabled?: boolean },
  ) {
    super(
      WORKTREE_MCP_SERVER_NAME,
      (cap, message, signal) =>
        dispatchMcpRpc({
          serverName: WORKTREE_MCP_SERVER_NAME,
          message,
          getInstructions: (() => {
            let cachedKey: string | undefined, cached = "";
            return () => {
              const names = this.getAvailableToolNames(), key = names.join("\n");
              if (key !== cachedKey) { cachedKey = key; cached = buildOpenCodeWorktreeInstructionBlock(names)?.replace(`\`${WORKTREE_TOOL_SESSION_MOVE}\``, WORKTREE_TOOL_SESSION_MOVE) ?? "OpenCode worktree control."; }
              return cached;
            };
          })(),
          listTools: () => this.listTools(),
          callTool: async (toolName, rawArgs) => {
            const args = readToolArguments(rawArgs);
            if (!args) return fail("Tool arguments must be a JSON object.");
            this.assertCapabilityActive(cap);
            return this.callTool(cap, toolName, args, signal);
          },
        }),
      options?.enabled !== false,
    );
  }

  private projectID(): string { return typeof this.openCodeCtx.projectID === "string" ? this.openCodeCtx.projectID.trim() : ""; }

  getAvailableToolNames(): string[] {
    const out: string[] = [], wt = this.openCodeCtx.worktree, hasProject = Boolean(this.projectID());
    if (hasProject && typeof wt?.list === "function") out.push(WORKTREE_TOOL_LIST);
    if (hasProject && typeof wt?.create === "function" && typeof this.openCodeCtx.permission?.assert === "function") out.push(WORKTREE_TOOL_CREATE);
    if (hasProject && typeof wt?.list === "function" && typeof wt?.remove === "function" && typeof this.openCodeCtx.permission?.assert === "function") out.push(WORKTREE_TOOL_REMOVE);
    if (typeof this.openCodeCtx.session?.move === "function") out.push(WORKTREE_TOOL_SESSION_MOVE);
    return out;
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    return this.enabled && this.getAvailableToolNames().length > 0 ? this.issueBridgeServer(sessionID, cwd) : undefined;
  }

  getStatusInfo(): { readonly enabled: boolean; readonly tools: readonly string[]; readonly activeSessions: number } {
    return { ...super.getStatusInfo(), tools: this.getAvailableToolNames() };
  }

  private listTools(): ReadonlyArray<Record<string, unknown>> {
    const available = new Set(this.getAvailableToolNames());
    return WORKTREE_TOOL_DEFINITIONS.filter((tool) => available.has(tool.name));
  }

  private checkActive(cap: WorktreeSessionCapability, signal: AbortSignal | undefined, cancelled: string): void {
    this.assertCapabilityActive(cap);
    if (signal?.aborted) throw new Error(cancelled);
  }

  private activeCall(cap: WorktreeSessionCapability, signal: AbortSignal | undefined, cancelled: string): ActiveCall {
    return {
      run: <T>(start: () => Promise<T> | T): Promise<T> => this.awaitActive(cap, signal, cancelled, start),
      check: (): void => this.checkActive(cap, signal, cancelled),
    };
  }

  private async awaitActive<T>(cap: WorktreeSessionCapability, signal: AbortSignal | undefined, cancelled: string, start: () => Promise<T> | T): Promise<T> {
    this.checkActive(cap, signal, cancelled);
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(start());
    } catch (error) {
      this.checkActive(cap, signal, cancelled);
      throw error;
    }
    if (!signal) {
      const value = await pending;
      this.assertCapabilityActive(cap);
      return value;
    }
    try {
      const value = await new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          pending.catch(() => {});
          try { this.checkActive(cap, signal, cancelled); reject(new Error(cancelled)); }
          catch (error) { reject(error); }
        };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        pending.then(
          (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
          (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
        );
      });
      this.checkActive(cap, signal, cancelled);
      return value;
    } catch (error) {
      this.checkActive(cap, signal, cancelled);
      throw error;
    }
  }

  private async callTool(cap: WorktreeSessionCapability, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpTextToolResult> {
    this.checkActive(cap, signal, `${toolName} was cancelled`);
    if (toolName === WORKTREE_TOOL_LIST) return this.callList(cap, args, signal);
    if (toolName === WORKTREE_TOOL_CREATE) return this.callCreate(cap, args, signal);
    if (toolName === WORKTREE_TOOL_REMOVE) return this.callRemove(cap, args, signal);
    if (toolName === WORKTREE_TOOL_SESSION_MOVE) return this.callSessionMove(cap, args, signal);
    return fail(`Unknown tool: ${toolName}. Available tools: ${this.getAvailableToolNames().join(", ") || "none"}.`);
  }

  private async statPathResult(call: ActiveCall, target: string): Promise<{ readonly stat: fs.Stats } | { readonly errorCode: string }> {
    try { return { stat: await call.run(() => fs.promises.stat(target)) }; }
    catch (err) {
      call.check();
      const code = err && typeof err === "object" && typeof (err as NodeJS.ErrnoException).code === "string"
        ? (err as NodeJS.ErrnoException).code!
        : "UNKNOWN";
      return { errorCode: code };
    }
  }

  private async statPath(call: ActiveCall, target: string): Promise<fs.Stats | undefined> {
    const res = await this.statPathResult(call, target);
    return "stat" in res ? res.stat : undefined;
  }

  private async validatePathArg(raw: unknown, field: string, cwd: string, active?: ActiveCall, options?: ValidatePathOptions): Promise<{ readonly resolved: string; readonly canonical: string } | McpTextToolResult> {
    const v = validateMcpStringArg(raw, field);
    if ("error" in v) return fail(v.error);
    const resolved = options?.resolved ?? expandDir(v.value, cwd), canonicalize = options?.canonicalize ?? canonicalizePathAsync;
    if (isSensitiveResource(resolved)) return fail(options?.destination ? `Refused sensitive destination "${resolved}".` : `Refused sensitive path "${field}": "${resolved}".`);
    const canonical = active ? await active.run(() => canonicalize(resolved)) : await canonicalize(resolved);
    if (isSensitiveResource(canonical)) return fail(options?.destination ? `Refused sensitive destination "${resolved}".` : `Refused sensitive path "${field}": "${resolved}".`);
    return { resolved, canonical };
  }

  private refreshWorktrees(projectID: string): Promise<void> {
    return singleFlight(this.refreshInFlight, projectID, () =>
      Promise.resolve(this.openCodeCtx.worktree!.refresh!.call(this.openCodeCtx.worktree, { projectID })).then(() => undefined),
    );
  }

  private async callList(cap: WorktreeSessionCapability, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpTextToolResult> {
    const call = this.activeCall(cap, signal, `${WORKTREE_TOOL_LIST} was cancelled`);
    const parsed = parseToolArgs(args, ["refresh"], { refresh: { validate: validateOptionalBooleanArg } });
    if ("error" in parsed) return fail(parsed.error);
    const refresh = parsed.value.refresh as boolean | undefined;
    const list = this.openCodeCtx.worktree?.list, projectID = this.projectID();
    if (typeof list !== "function") return fail(`${WORKTREE_TOOL_LIST} is unavailable in this OpenCode host.`);
    if (!projectID) return fail(`${WORKTREE_TOOL_LIST} is unavailable because this session has no project ID.`);
    if (refresh === true && typeof this.openCodeCtx.worktree?.refresh === "function") {
      try { await call.run(() => this.refreshWorktrees(projectID)); } catch (error) {
        call.check();
        return fail(`Failed to refresh OpenCode worktrees: ${extractWorktreeError(error)?.message ?? (error instanceof Error ? error.message : String(error))}`);
      }
    }
    const raw = await call.run(() => list.call(this.openCodeCtx.worktree, { projectID }));
    call.check();
    return ok({ worktrees: normalizeRecordedWorktrees(raw) });
  }

  private async callCreate(cap: WorktreeSessionCapability, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpTextToolResult> {
    const call = this.activeCall(cap, signal, `${WORKTREE_TOOL_CREATE} was cancelled`);
    const parsed = parseToolArgs(args, ["name", "branch", "from", "directory"]);
    if ("error" in parsed) return fail(parsed.error);
    const create = this.openCodeCtx.worktree?.create, projectID = this.projectID(), perm = this.openCodeCtx.permission?.assert;
    if (typeof create !== "function") return fail(`${WORKTREE_TOOL_CREATE} is unavailable in this OpenCode host.`);
    if (!projectID) return fail(`${WORKTREE_TOOL_CREATE} is unavailable because this session has no project ID.`);
    if (typeof perm !== "function") return fail(`${WORKTREE_TOOL_CREATE} is unavailable because permission verification is unavailable in this OpenCode host.`);
    const input: { projectID: string; name?: string; branch?: string; from?: string; directory?: string } = { projectID };
    const canonicalizeCached = createCanonicalizeCache();
    let destinationCanonical: string | undefined;
    for (const field of ["name", "branch", "from", "directory"] as const) {
      const raw = parsed.value[field];
      if (raw === undefined) continue;
      if (field === "from" || field === "directory") {
        const checked = await this.validatePathArg(raw, field, cap.cwd, call, { canonicalize: canonicalizeCached });
        if ("content" in checked) return checked;
        if (field === "from") {
          const stat = await this.statPath(call, checked.resolved);
          if (!stat?.isDirectory()) return fail(`Parameter "from" must be an existing source directory ("${checked.resolved}" ${stat ? "is not a directory" : "does not exist"}). Pass "branch" to select a starting ref (branch, tag, or commit).`);
        } else destinationCanonical = checked.canonical;
        input[field] = checked.resolved;
        continue;
      }
      const v = validateMcpStringArg(raw, field);
      if ("error" in v) return fail(v.error);
      if (field === "name" && (v.value === "." || v.value === ".." || /[/\\:]/.test(v.value) || isSensitiveRelativePath(v.value, { blockGitDir: true, blockColonSegments: true }))) return fail('Parameter "name" must be a single non-sensitive leaf folder name.');
      input[field] = v.value;
    }
    call.check();
    const targetResource = destinationCanonical ?? await call.run(() => canonicalizeCached(cap.cwd));
    call.check();
    try {
      const agent = this.getSessionAgent(cap.sessionID);
      await call.run(() => perm.call(this.openCodeCtx.permission, { sessionID: cap.sessionID, ...(agent !== undefined ? { agent } : {}), action: "edit", resources: [targetResource], metadata: { tool: WORKTREE_TOOL_CREATE, directory: targetResource } }));
    } catch (error) {
      call.check();
      return fail(`worktree_create was not approved (${error instanceof Error ? error.message : String(error)}).`);
    }
    call.check();
    const result = await call.run(() => create.call(this.openCodeCtx.worktree, input));
    call.check();
    const directory = result && typeof result === "object" ? (result as { directory?: unknown }).directory : undefined;
    return typeof directory === "string" && directory.trim() ? ok({ directory: directory.trim() }) : fail("worktree_create returned no directory.");
  }

  private async callRemove(cap: WorktreeSessionCapability, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpTextToolResult> {
    const call = this.activeCall(cap, signal, `${WORKTREE_TOOL_REMOVE} was cancelled`);
    const parsed = parseToolArgs(args, ["directory", "force"], {
      directory: { required: true, validate: validateMcpStringArg },
      force: { validate: validateOptionalBooleanArg },
    });
    if ("error" in parsed) return fail(parsed.error);
    const directory = parsed.value.directory as string, force = parsed.value.force === true;
    const projectID = this.projectID(), wt = this.openCodeCtx.worktree, perm = this.openCodeCtx.permission?.assert;
    if (typeof wt?.list !== "function" || typeof wt?.remove !== "function") return fail(`${WORKTREE_TOOL_REMOVE} is unavailable in this OpenCode host.`);
    if (!projectID) return fail(`${WORKTREE_TOOL_REMOVE} is unavailable because this session has no project ID.`);
    if (typeof perm !== "function") return fail(`${WORKTREE_TOOL_REMOVE} is unavailable because permission verification is unavailable in this OpenCode host.`);
    const canonicalizeCached = createCanonicalizeCache();
    const checked = await this.validatePathArg(directory, "directory", cap.cwd, call, { canonicalize: canonicalizeCached });
    if ("content" in checked) return checked;
    const target = checked.canonical, targetKey = normalizePathKey(target);
    const findMatch = (raw: unknown): Promise<RecordedWorktree | undefined> =>
      findLexicalFirst(normalizeRecordedWorktrees(raw), (e) => normalizePathKey(e.directory) === targetKey, async (e) => normalizePathKey(await canonicalizeCached(e.directory)) === targetKey);
    const findRecorded = () => call.run(async () => findMatch(await wt.list.call(wt, { projectID })));
    let match = await findRecorded();
    if (!match && typeof wt.refresh === "function") {
      try { await call.run(() => this.refreshWorktrees(projectID)); match = await findRecorded(); } catch { call.check(); }
    }
    call.check();
    if (!match) return fail(`Refused to remove "${target}": it is not a recorded OpenCode worktree for this project. Call ${WORKTREE_TOOL_LIST} to list recorded worktrees.`);
    const matchedDirectory = match.directory;
    const matchedDir = await call.run(() => canonicalizeCached(matchedDirectory));
    const canonicalCwd = await call.run(() => canonicalizeCached(cap.cwd));
    if (normalizePathKey(matchedDir) === normalizePathKey(canonicalCwd) || isPathInsideRoot(normalizePathKey(matchedDir), normalizePathKey(canonicalCwd))) return fail(`Refused to remove "${matchedDir}" because this session works inside it. Move the session out first with ${WORKTREE_TOOL_SESSION_MOVE}, then remove the worktree in a later turn.`);
    const removalKey = normalizePathKey(matchedDir);
    if (this.activeRemovals.has(removalKey)) return fail(`Worktree "${matchedDir}" is already being removed.`);
    call.check();
    this.activeRemovals.add(removalKey);
    try {
      try {
        const agent = this.getSessionAgent(cap.sessionID);
        await call.run(() => perm.call(this.openCodeCtx.permission, { sessionID: cap.sessionID, ...(agent !== undefined ? { agent } : {}), action: "edit", resources: [matchedDir], metadata: { tool: WORKTREE_TOOL_REMOVE, directory: matchedDir, force } }));
      } catch (error) {
        call.check();
        return fail(`worktree_remove was not approved (${error instanceof Error ? error.message : String(error)}).`);
      }
      call.check();
      const stillRecorded = await findRecorded();
      call.check();
      if (!stillRecorded) return fail(`Refused to remove "${matchedDir}": it is no longer a recorded OpenCode worktree for this project. Call ${WORKTREE_TOOL_LIST} to list recorded worktrees.`);
      call.check();
      try {
        await call.run(() => wt.remove.call(wt, { projectID, directory: stillRecorded.directory, force }));
      } catch (error) {
        call.check();
        const we = extractWorktreeError(error);
        if (!force && we?.forceRequired) {
          const detail = we.message.endsWith(".") ? we.message : `${we.message}.`;
          return fail(`Cannot remove worktree "${matchedDir}" without force (forceRequired: true): ${detail} Ask the user before retrying ${WORKTREE_TOOL_REMOVE} with force: true.`);
        }
        const rawMessage = we?.message ?? (error instanceof Error && error.message.trim() ? error.message.trim() : String(error));
        return fail(`Failed to remove worktree "${matchedDir}": ${describeWorktreeRemoveFailure(rawMessage)}.`);
      }
      call.check();
      return ok({ removed: true, directory: matchedDir, force });
    } finally {
      this.activeRemovals.delete(removalKey);
    }
  }

  private async callSessionMove(cap: WorktreeSessionCapability, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpTextToolResult> {
    const call = this.activeCall(cap, signal, `${WORKTREE_TOOL_SESSION_MOVE} was cancelled`);
    const parsed = parseToolArgs(args, ["directory"], { directory: { required: true, validate: validateMcpStringArg } });
    if ("error" in parsed) return fail(parsed.error);
    const directory = parsed.value.directory as string;
    const move = this.openCodeCtx.session?.move;
    if (typeof move !== "function") return fail("session_move is unavailable in this OpenCode host.");
    const resolved = expandDir(directory, cap.cwd);
    const statResult = await this.statPathResult(call, resolved);
    if (!("stat" in statResult)) {
      return fail(statResult.errorCode === "ENOENT"
        ? `Directory "${resolved}" does not exist.`
        : `Directory "${resolved}" cannot be accessed (${statResult.errorCode}).`);
    }
    if (!statResult.stat.isDirectory()) return fail(`Path "${resolved}" is not a directory.`);
    const canonicalizeCached = createCanonicalizeCache();
    const checked = await this.validatePathArg(directory, "directory", cap.cwd, call, { canonicalize: canonicalizeCached, destination: true, resolved });
    if ("content" in checked) return checked;
    const resolvedDir = checked.canonical;
    const session = await call.run(() => this.openCodeCtx.session?.get?.({ sessionID: cap.sessionID }).catch(() => undefined));
    call.check();
    if (session?.location?.workspaceID !== undefined) return fail("Cannot move a workspace-managed session to another directory.");
    const canonicalCwd = await call.run(() => canonicalizeCached(cap.cwd));
    if (!isPathInsideRoot(canonicalCwd, resolvedDir)) {
      let insideRecordedWorktree = false;
      const wt = this.openCodeCtx.worktree, projectID = this.projectID();
      if (typeof wt?.list === "function" && projectID) {
        const recorded = await call.run(() => wt.list.call(wt, { projectID }).catch(() => undefined));
        call.check();
        const resolvedKey = normalizePathKey(resolvedDir);
        insideRecordedWorktree = Boolean(await call.run(() => findLexicalFirst(normalizeRecordedWorktrees(recorded), (e) => isPathInsideRoot(normalizePathKey(e.directory), resolvedKey), async (e) => isPathInsideRoot(await canonicalizeCached(e.directory), resolvedDir))));
      }
      if (!insideRecordedWorktree) {
        const perm = this.openCodeCtx.permission?.assert;
        if (typeof perm !== "function") return fail("session_move outside the workspace is unavailable in this OpenCode host because permission verification is unavailable.");
        try {
          await call.run(() => perm.call(this.openCodeCtx.permission, { sessionID: cap.sessionID, action: "external_directory", resources: [resolvedDir] }));
        } catch (error) {
          call.check();
          return fail(`session_move to "${resolvedDir}" was not approved (${error instanceof Error ? error.message : String(error)}).`);
        }
        call.check();
      }
    }
    call.check();
    await call.run(() => move.call(this.openCodeCtx.session, { sessionID: cap.sessionID, directory: resolvedDir, delivery: "queue" }));
    call.check();
    return ok({ sessionID: cap.sessionID, directory: resolvedDir, applied: "after_turn", note: SESSION_MOVE_NOTE });
  }
}
