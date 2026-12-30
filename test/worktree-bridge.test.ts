import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AgySessionBridge } from "../src/session-bridge.js";
import { deriveToolTitle, normalizeToolDisplayName } from "../src/session-tools.js";
import { canonicalizePath, canonicalizePathAsync, createNdjsonLineParser, normalizePathKey } from "../src/mcp-http.js";
import { isBlockedSubagentName } from "../src/subagent-broker.js";
import { resolveWorktreeToolKind } from "../src/session-permissions.js";
import {
  WorktreeBridgeHost,
  buildOpenCodeWorktreeInstructionBlock,
  isOpenCodeWorktreeToolName,
  normalizeRecordedWorktrees,
  type OpenCodeWorktreeHostContext,
} from "../src/worktree-bridge.js";
import { callMcpRpc, withTempDir } from "./helpers/mcp-harness.js";

const PACKAGE_VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

type ToolServer = { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] };
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type ActiveServer = NonNullable<Awaited<ReturnType<WorktreeBridgeHost["buildMcpServer"]>>>;
type WorktreeSetup = {
  ctx: OpenCodeWorktreeHostContext;
  agent?: (sessionID: string) => string | undefined;
  cwd?: string | ((root: string) => string);
};
type RemoveErrorCase = { name: string; message: string; contains: readonly string[]; absent: readonly string[] };
type CreateInvalidArgCase = { name: string; args: (root: string) => unknown; contains?: readonly string[]; absent?: readonly string[] };
type PermissionMappingCase = { tool: string; args: (root: string) => unknown; action: string; resources: (root: string) => string[] };
type ForceErrorMode = "forceRequiredDirect" | "forceRequiredWrapped" | "forceRequiredFlat" | "forceRequiredGitMessage" | "genericWorktree";
type BridgeInternals = {
  getOrCreateSession(sessionID: string): { cwd: string };
  sessions: Map<string, { cwd: string }>;
  handlePermissionRequest(session: unknown, request: unknown): Promise<unknown>;
};

const noop = async () => {};

const fullHostContext = (root: string): OpenCodeWorktreeHostContext => ({
  projectID: "proj_1",
  worktree: { list: async () => [], create: async () => ({ directory: root }), remove: noop },
  session: { move: noop },
  permission: { assert: noop },
});

const WORKTREE_REMOVE_ERROR_CASES: readonly RemoveErrorCase[] = [
  { name: "generic", message: "fatal: git prose exploded token=ghp_1234567890abcdef", contains: ["Failed to remove worktree", "Call worktree_list"], absent: ["fatal:", "git prose exploded", "ghp_1234567890abcdef"] },
  { name: "missing", message: "fatal: '/gone' does not exist raw-git-prose", contains: ["no longer exists", "Call worktree_list"], absent: ["fatal:", "raw-git-prose"] },
  { name: "strategy", message: "No removal strategy is available on this platform raw-git-prose", contains: ["removal strategy is unavailable", "Call worktree_list"], absent: ["raw-git-prose"] },
];

const CREATE_INVALID_ARG_CASES: readonly CreateInvalidArgCase[] = [
  { name: "git ref from", args: () => ({ from: "HEAD" }), contains: ['"from"', "branch"] },
  { name: "missing source directory", args: () => ({ from: "missing-source-dir" }), contains: ['"from"', "branch"] },
  { name: "control characters", args: () => ({ name: "bad\u0001name" }), contains: ["control characters"] },
  { name: "non-string name", args: () => ({ name: 7 }) },
  { name: "unknown key", args: (root) => ({ path: path.join(root, "dest") }), contains: ["Unknown argument"] },
  { name: "sensitive directory", args: () => ({ directory: ".ssh" }), contains: ["Refused sensitive path"] },
  { name: "sensitive from dot ssh", args: () => ({ from: ".ssh" }), contains: ["Refused sensitive path"] },
  { name: "sensitive from dot env", args: () => ({ from: ".env" }), contains: ["Refused sensitive path"], absent: ["does not exist"] },
  ...["../outside", "sub/dir", "sub\\dir", "C:leaf", ".", "..", ".env", ".git", ".ssh"].map((name) => ({
    name: `invalid leaf name ${name}`, args: () => ({ name }), contains: ['"name"'],
  })),
];

const PERMISSION_TOOL_MAPPING_CASES: readonly PermissionMappingCase[] = [
  { tool: "worktree_list", args: () => ({}), action: "read", resources: (root) => [root] },
  { tool: "worktree_create", args: () => ({ name: "feat-mcp" }), action: "antigravity.opencode_worktree", resources: () => ["feat-mcp"] },
  { tool: "worktree_create", args: () => ({}), action: "antigravity.opencode_worktree", resources: (root) => [root] },
  { tool: "worktree_remove", args: (root) => ({ directory: path.join(root, "..", "wt1") }), action: "edit", resources: (root) => [path.resolve(root, "..", "wt1")] },
  { tool: "session_move", args: () => ({ directory: "sub" }), action: "antigravity.opencode_session_move", resources: (root) => [path.resolve(root, "sub")] },
  { tool: "session_move", args: () => ({}), action: "antigravity.opencode_session_move", resources: (root) => [root] },
];

const FORCE_ERROR_CASES: ReadonlyArray<readonly [ForceErrorMode, boolean, readonly string[], readonly string[]]> = [
  ["forceRequiredDirect", false, ["forceRequired: true", "force: true", "uncommitted changes", "token=[REDACTED]"], []],
  ["forceRequiredWrapped", false, ["forceRequired: true", "untracked files"], []],
  ["forceRequiredFlat", false, ["forceRequired: true", "force: true"], []],
  ["forceRequiredGitMessage", false, ["forceRequired: true", "contains modified or untracked files"], []],
  ["genericWorktree", true, ["Failed to remove worktree", "Call worktree_list"], ["Git failed to prune worktree", "forceRequired: true"]],
];

function makeRemoveError(mode: ForceErrorMode): never {
  if (mode === "forceRequiredDirect") {
    throw Object.assign(new Error("WorktreeError"), { _tag: "WorktreeError", name: "WorktreeError", data: { message: "Worktree has uncommitted changes token=ghp_1234567890abcdef", forceRequired: true } });
  }
  if (mode === "forceRequiredWrapped") {
    const causeSym = Symbol.for("effect/Runtime/FiberFailure/Cause");
    const wrapped = new Error("FiberFailure");
    (wrapped as unknown as Record<symbol, unknown>)[causeSym] = { _tag: "Fail", error: { _tag: "WorktreeError", name: "WorktreeError", data: { message: "Worktree has untracked files", forceRequired: true } } };
    throw wrapped;
  }
  if (mode === "forceRequiredFlat") throw Object.assign(new Error("Worktree contains modified files"), { _tag: "RemoveError", forceRequired: true });
  if (mode === "forceRequiredGitMessage") throw new Error("fatal: 'wt-dirty' contains modified or untracked files, use --force to delete it");
  throw { _tag: "WorktreeError", name: "WorktreeError", data: { message: "Git failed to prune worktree" } };
}

const toolCallInput = (rawInput: unknown, title = "Run call_mcp_tool") =>
  ({ sessionUpdate: "tool_call", title, rawInput }) as unknown as Parameters<typeof deriveToolTitle>[0];

function bridgeInternals(bridge: AgySessionBridge): BridgeInternals {
  return bridge as unknown as BridgeInternals;
}

function removeDirLink(linkPath: string): void {
  try {
    if (process.platform === "win32") fs.rmdirSync(linkPath);
    else fs.unlinkSync(linkPath);
  } catch {}
}

function tokenOf(server: ToolServer): string {
  return server.headers[0]!.value.replace(/^Bearer /, "");
}

async function callTool(server: ToolServer, name: string, args?: unknown): Promise<ToolResult> {
  const res = await callMcpRpc(server.url, tokenOf(server), "tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
  expect(res.status).toBe(200);
  return res.body.result as ToolResult;
}

function expectToolError(result: ToolResult, ...fragments: string[]): string {
  expect(result.isError).toBe(true);
  const text = result.content[0]!.text;
  for (const fragment of fragments) expect(text).toContain(fragment);
  return text;
}

function expectToolOk(result: ToolResult): string {
  expect(result.isError).toBeUndefined();
  return result.content[0]!.text;
}

async function withWorktreeServer(
  prefix: string,
  sessionID: string,
  setup: WorktreeSetup | ((root: string) => WorktreeSetup),
  run: (server: ActiveServer, root: string, host: WorktreeBridgeHost) => Promise<void>,
): Promise<void> {
  await withTempDir(prefix, async (root) => {
    const { ctx, agent = () => "build", cwd } = typeof setup === "function" ? setup(root) : setup;
    const host = new WorktreeBridgeHost(ctx, agent);
    try {
      const server = await host.buildMcpServer(sessionID, typeof cwd === "function" ? cwd(root) : (cwd ?? root));
      expect(server).toBeDefined();
      await run(server!, root, host);
    } finally {
      await host.dispose();
    }
  });
}

describe("opencode-worktree tool names and instructions", () => {
  test("isOpenCodeWorktreeToolName matches ACP and MCP names only", () => {
    const valid = ["opencode-worktree", "mcp_opencode-worktree", "mcp_opencode-worktree_worktree_list", "mcp_opencode-worktree_worktree_create", "mcp_opencode-worktree_worktree_remove", "mcp_opencode-worktree_session_move", "opencode_worktree_session_move", "opencode_worktree_remove", "opencode_worktree_create", "opencode_worktree_list", "opencode-worktree_remove", "mcp_opencode_worktree_remove", "opencode_worktree_deadbeef_remove"];
    for (const name of valid) expect(isOpenCodeWorktreeToolName(name)).toBe(true);
    for (const name of ["opencode-skill", "mcp_opencode-skill_load", "opencode-worktree_other", "opencode_worktree_other", "worktree_list"]) expect(isOpenCodeWorktreeToolName(name)).toBe(false);
  });

  test("resolveWorktreeToolKind resolves flattened worktree tool names", () => {
    for (const [name, kind] of [["opencode_worktree_remove", "remove"], ["opencode_worktree_create", "create"], ["opencode_worktree_list", "list"], ["opencode_worktree_session_move", "session_move"], ["mcp_opencode-worktree_worktree_remove", "remove"], ["antigravity.opencode_worktree_remove", "remove"]] as const) expect(resolveWorktreeToolKind(name)).toBe(kind);
  });

  test("buildOpenCodeWorktreeInstructionBlock lists only available tools and notes queued moves", () => {
    expect(buildOpenCodeWorktreeInstructionBlock([])).toBeUndefined();
    const listOnly = buildOpenCodeWorktreeInstructionBlock(["worktree_list"]);
    expect(listOnly).toContain("[OpenCode worktrees]");
    expect(listOnly).toContain("worktree_list");
    expect(listOnly).not.toContain("session_move");
    const full = buildOpenCodeWorktreeInstructionBlock(["worktree_list", "worktree_create", "worktree_remove", "session_move"]);
    expect(full).toContain("worktree_create");
    expect(full).toContain("session_move");
    expect(full).toContain("after the current turn completes");
    const withCreate = buildOpenCodeWorktreeInstructionBlock(["worktree_list", "worktree_create"]);
    expect(withCreate).toContain("worktree.directory");
    expect(withCreate).toMatch(/omit/i);
    expect(buildOpenCodeWorktreeInstructionBlock(["worktree_list"])).not.toContain("worktree.directory");
  });
});

describe("opencode-worktree tools/list annotations", () => {
  test("tools/list returns exact annotations for all four tools", async () => {
    await withWorktreeServer("agy-worktree-annotations-", "ses_annotations", (root) => ({ ctx: fullHostContext(root) }), async (server) => {
      const listRes = await callMcpRpc(server.url, tokenOf(server), "tools/list");
      expect(listRes.status).toBe(200);
      const byName = new Map<string, Record<string, unknown>>((listRes.body.result.tools as Array<{ name: string; annotations?: unknown }>).map((t) => [t.name, t as unknown as Record<string, unknown>]));
      expect(byName.get("worktree_list")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(byName.get("worktree_create")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(byName.get("worktree_remove")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
      expect(byName.get("session_move")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    });
  });
});

describe("WorktreeBridgeHost loopback HTTP MCP server", () => {
  test("advertises only host-supported tools, returns undefined without APIs, and serves initialize", async () => {
    await withTempDir("agy-worktree-host-", async (root) => {
      const listOnly: OpenCodeWorktreeHostContext = { projectID: "proj_1", worktree: { list: async () => [] } };
      const host = new WorktreeBridgeHost(listOnly, () => "build");
      try {
        const server = await host.buildMcpServer("ses_list", root);
        expect(server).toBeDefined();
        expect(server!.name).toBe("opencode-worktree");
        const init = await callMcpRpc(server!.url, tokenOf(server!), "initialize", { protocolVersion: "2025-06-18" });
        expect(init.status).toBe(200);
        expect(init.body.result.serverInfo).toEqual({ name: "opencode-worktree", version: PACKAGE_VERSION });
        expect(init.body.result.instructions).toContain("opencode-worktree");
        expect(init.body.result.instructions).toContain("worktree_list");
        expect(init.body.result.instructions).not.toContain("worktree_create");
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        expect(listRes.body.result.tools.map((t: any) => t.name)).toEqual(["worktree_list"]);
        expect(listRes.body.result.tools[0].inputSchema.additionalProperties).toBe(false);
      } finally {
        await host.dispose();
      }
      const emptyHost = new WorktreeBridgeHost({ projectID: "proj_1" }, () => undefined);
      try {
        expect(emptyHost.getAvailableToolNames()).toEqual([]);
        expect(await emptyHost.buildMcpServer("ses_none", root)).toBeUndefined();
      } finally {
        await emptyHost.dispose();
      }
      const disabledHost = new WorktreeBridgeHost({ projectID: "proj_1", worktree: { list: async () => [] } }, () => undefined, { enabled: false });
      try {
        expect(await disabledHost.buildMcpServer("ses_off", root)).toBeUndefined();
        expect(disabledHost.getStatusInfo()).toEqual({ enabled: false, tools: ["worktree_list"], activeSessions: 0 });
      } finally {
        await disabledHost.dispose();
      }
      const fullHost = new WorktreeBridgeHost(fullHostContext(root), () => "build");
      try {
        expect(fullHost.getAvailableToolNames()).toEqual(["worktree_list", "worktree_create", "worktree_remove", "session_move"]);
        const server = await fullHost.buildMcpServer("ses_full", root);
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        expect(listRes.body.result.tools.map((t: any) => t.name)).toEqual(["worktree_list", "worktree_create", "worktree_remove", "session_move"]);
        const fullInit = await callMcpRpc(server!.url, tokenOf(server!), "initialize", { protocolVersion: "2025-06-18" });
        expect(fullInit.body.result.instructions).toContain("worktree_create");
        expect(fullInit.body.result.instructions).toContain("session_move is queued");
        expect(fullInit.body.result.instructions).toContain("worktree.directory");
        const sessionMove = listRes.body.result.tools.find((t: any) => t.name === "session_move");
        expect(sessionMove.inputSchema.required).toEqual(["directory"]);
        expect(sessionMove.inputSchema.additionalProperties).toBe(false);
        const createTool = listRes.body.result.tools.find((t: any) => t.name === "worktree_create");
        expect(createTool.description).toContain("worktree.directory");
        expect(createTool.description).toMatch(/omit/i);
        expect(createTool.inputSchema.properties.name.description).toContain("leaf");
        expect(createTool.inputSchema.properties.branch.description).toContain("starting ref");
        expect(createTool.inputSchema.properties.branch.description).toContain("does not create a new branch");
        expect(createTool.inputSchema.properties.from.description).toContain("source checkout directory");
        expect(createTool.inputSchema.properties.directory.description).toContain("parent directory override");
        expect(createTool.inputSchema.properties.directory.description).toContain("worktree.directory");
        expect(createTool.inputSchema.properties.directory.description).toMatch(/omit/i);
      } finally {
        await fullHost.dispose();
      }
    });
  });

  test("worktree_remove stays hidden without a permission API or list API", () => {
    const remove = async () => {};
    const list = async () => [];
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { list, remove } }, () => undefined).getAvailableToolNames()).toEqual(["worktree_list"]);
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { remove }, permission: { assert: async () => {} } }, () => undefined).getAvailableToolNames()).toEqual([]);
    expect(new WorktreeBridgeHost({ worktree: { list, remove }, permission: { assert: async () => {} } }, () => undefined).getAvailableToolNames()).toEqual([]);
  });

  test("worktree_list normalizes the WorktreeDomain array response and rejects unexpected arguments", async () => {
    await withTempDir("agy-worktree-list-", async (root) => {
      const first = path.join(root, "wt-a");
      const second = path.join(root, "wt-b");
      let current: unknown = [{ directory: first }, { directory: second, strategy: "branch" }, { directory: "" }, null];
      const host = new WorktreeBridgeHost({ projectID: "proj_1", worktree: { list: async () => current } }, () => "build");
      try {
        const server = await host.buildMcpServer("ses_list", root);
        expect(JSON.parse(expectToolOk(await callTool(server!, "worktree_list", {})))).toEqual({ worktrees: [{ directory: first }, { directory: second, strategy: "branch" }] });
        expect(JSON.parse(expectToolOk(await callTool(server!, "worktree_list"))).worktrees.length).toBe(2);
        current = { worktrees: [{ directory: first, strategy: "root" }] };
        expect(JSON.parse(expectToolOk(await callTool(server!, "worktree_list", {})))).toEqual({ worktrees: [] });
        expectToolError(await callTool(server!, "worktree_list", { projectID: "other" }), "Unknown argument");
        expectToolError(await callTool(server!, "worktree_move", {}), "Unknown tool");
      } finally {
        await host.dispose();
      }
    });
  });

  test.each(CREATE_INVALID_ARG_CASES)("worktree_create rejects invalid arguments: $name", async ({ args, contains, absent }) => {
    await withTempDir("agy-worktree-create-invalid-", async (root) => {
      for (const dir of ["dest", "source", "src-wt", ".ssh"]) fs.mkdirSync(path.join(root, dir));
      const host = new WorktreeBridgeHost({ projectID: "proj_1", worktree: { create: async () => ({ directory: root }) }, permission: { assert: async () => {} } }, () => "build");
      try {
        const server = await host.buildMcpServer("ses_create", root);
        const text = expectToolError(await callTool(server!, "worktree_create", args(root)), ...(contains ?? []));
        for (const fragment of absent ?? []) expect(text).not.toContain(fragment);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_create validates arguments, resolves paths, and scrubs secrets", async () => {
    await withTempDir("agy-worktree-create-", async (root) => {
      const inputs: any[] = [];
      const host = new WorktreeBridgeHost(
        { projectID: "proj_1", worktree: { list: async () => [], create: async (input: any) => { inputs.push(input); return { directory: `${input.directory ?? root} token=ghp_1234567890abcdef` }; } }, permission: { assert: async () => {} } },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create", root);
        const destination = path.join(root, "dest");
        const source = path.join(root, "source");
        for (const dir of [destination, source, path.join(root, "src-wt"), path.join(root, ".ssh")]) fs.mkdirSync(dir);
        const created = await callTool(server!, "worktree_create", { name: "demo", branch: "feat/x", from: source, directory: destination });
        const createdPayload = JSON.parse(expectToolOk(created));
        expect(inputs[0]).toEqual({ projectID: "proj_1", name: "demo", branch: "feat/x", from: source, directory: destination });
        expect(createdPayload.directory).toBe(`${destination} token=[REDACTED]`);
        expectToolOk(await callTool(server!, "worktree_create", { directory: "../dest-rel", from: "./src-wt" }));
        expect(inputs[1]).toEqual({ projectID: "proj_1", directory: path.resolve(root, "..", "dest-rel"), from: path.resolve(root, "src-wt") });
        expectToolOk(await callTool(server!, "worktree_create", { directory: "~", from: "~" }));
        expect(inputs[2]).toEqual({ projectID: "proj_1", directory: os.homedir(), from: os.homedir() });
        expectToolOk(await callTool(server!, "worktree_create", { name: "release.1" }));
        expect(inputs[3]).toEqual({ projectID: "proj_1", name: "release.1" });
        expect(inputs.length).toBe(4);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove enforces recorded worktrees, current-directory guard, and edit permission", async () => {
    await withTempDir("agy-worktree-remove-", async (root) => {
      const cwd = path.join(root, "current");
      const worktreeDir = path.join(root, "wt1");
      const junctionTarget = path.join(root, "wt-junction-target");
      const junctionLink = path.join(root, "wt-junction-link");
      for (const dir of [cwd, worktreeDir, junctionTarget]) fs.mkdirSync(dir);
      fs.symlinkSync(junctionTarget, junctionLink, "junction");
      const permissionRequests: any[] = [];
      const removeCalls: any[] = [];
      let permissionOutcome: "allow" | "deny" = "allow";
      const recorded = [{ directory: worktreeDir }, { directory: junctionLink }, { directory: cwd }, { directory: root }];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: { list: async () => recorded, remove: async (input: any) => { removeCalls.push(input); } },
          permission: { assert: async (request: any) => { permissionRequests.push(request); if (permissionOutcome === "deny") throw new Error("permission denied by test"); } },
        },
        (sessionID) => (sessionID === "ses_remove" ? "build" : undefined),
      );
      try {
        const server = await host.buildMcpServer("ses_remove", cwd);
        expectToolError(await callTool(server!, "worktree_remove", { directory: path.join(root, "not-recorded") }), "not a recorded OpenCode worktree");
        expect(permissionRequests.length).toBe(0);
        expect(removeCalls.length).toBe(0);
        expectToolError(await callTool(server!, "worktree_remove", { directory: cwd }), "session_move");
        expect(permissionRequests.length).toBe(0);
        expectToolError(await callTool(server!, "worktree_remove", { directory: root }), "session_move");
        expect(permissionRequests.length).toBe(0);
        expectToolError(await callTool(server!, "worktree_remove", { directory: worktreeDir, force: "yes" }), 'Parameter "force" must be a boolean');
        permissionOutcome = "deny";
        expectToolError(await callTool(server!, "worktree_remove", { directory: worktreeDir }), "was not approved");
        expect(removeCalls.length).toBe(0);
        permissionOutcome = "allow";
        const allowedText = expectToolOk(await callTool(server!, "worktree_remove", { directory: path.relative(cwd, worktreeDir) }));
        const canonicalWorktree = fs.realpathSync.native(worktreeDir);
        expect(permissionRequests.at(-1)).toEqual({ sessionID: "ses_remove", agent: "build", action: "edit", resources: [canonicalWorktree], metadata: { tool: "worktree_remove", directory: canonicalWorktree, force: false } });
        expect(removeCalls).toEqual([{ projectID: "proj_1", directory: worktreeDir, force: false }]);
        expect(JSON.parse(allowedText)).toEqual({ removed: true, directory: canonicalWorktree, force: false });
        expectToolOk(await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true }));
        expect(removeCalls[1]).toEqual({ projectID: "proj_1", directory: worktreeDir, force: true });
        const canonicalJunctionTarget = fs.realpathSync.native(junctionTarget);
        expect(fs.realpathSync.native(junctionLink)).toBe(canonicalJunctionTarget);
        expect(junctionLink).not.toBe(canonicalJunctionTarget);
        expectToolOk(await callTool(server!, "worktree_remove", { directory: path.relative(cwd, junctionTarget), force: true }));
        expect(removeCalls[2]).toEqual({ projectID: "proj_1", directory: junctionLink, force: true });
        expect(permissionRequests.at(-1)?.resources).toEqual([canonicalJunctionTarget]);
      } finally {
        await host.dispose();
      }
    });
  });

  test("session_move is scoped to the capability session and queues the move", async () => {
    await withTempDir("agy-worktree-move-", async (root) => {
      const target = path.join(root, "target");
      const sensitive = path.join(root, ".ssh");
      fs.mkdirSync(target);
      fs.mkdirSync(sensitive);
      const file = path.join(root, "file.txt");
      fs.writeFileSync(file, "x", "utf8");
      const moveCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: { list: async () => [] },
          session: { move: async (input: any) => { moveCalls.push(input); } },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move", root);
        const relativeText = expectToolOk(await callTool(server!, "session_move", { directory: "target" }));
        const canonicalTarget = fs.realpathSync.native(target);
        expect(moveCalls[0]).toEqual({ sessionID: "ses_move", directory: canonicalTarget, delivery: "queue" });
        expect(JSON.parse(relativeText)).toEqual({
          sessionID: "ses_move",
          directory: canonicalTarget,
          applied: "after_turn",
          note: "Session move is queued and takes effect after this turn completes. End this turn without running destination-dependent edits or commands so the next turn starts in the destination directory.",
        });
        expectToolOk(await callTool(server!, "session_move", { directory: target }));
        expect(moveCalls[1]).toEqual({ sessionID: "ses_move", directory: canonicalTarget, delivery: "queue" });
        expectToolOk(await callTool(server!, "session_move", { directory: "~" }));
        expect(moveCalls[2]).toEqual({ sessionID: "ses_move", directory: fs.realpathSync.native(os.homedir()), delivery: "queue" });
        expectToolError(await callTool(server!, "session_move", { directory: "missing-dir" }), "does not exist");
        expectToolError(await callTool(server!, "session_move", { directory: "~/agy-worktree-missing-dir-xyz" }), path.join(os.homedir(), "agy-worktree-missing-dir-xyz"));
        expectToolError(await callTool(server!, "session_move", { directory: file }), "is not a directory");
        expectToolError(await callTool(server!, "session_move", { directory: sensitive }), "Refused sensitive destination");
        expectToolError(await callTool(server!, "session_move", { directory: target, sessionID: "ses_other" }), "Unknown argument");
        expect(moveCalls.length).toBe(3);
      } finally {
        await host.dispose();
      }
    });
  });

  test("session_move refuses workspace-managed sessions and gates external directories without save widening", async () => {
    await withTempDir("agy-worktree-move-gate-", async (root) => {
      const projectRoot = path.join(root, "project");
      const insideRoot = path.join(projectRoot, "sub");
      const recordedWt = path.join(root, "recorded-wt");
      const recordedSub = path.join(recordedWt, "nested");
      const externalDir = path.join(root, "external");
      const externalDenied = path.join(root, "external-denied");
      for (const dir of [insideRoot, recordedSub, externalDir, externalDenied]) fs.mkdirSync(dir, { recursive: true });
      const moveCalls: any[] = [];
      const permissionCalls: any[] = [];
      let workspaceID: string | undefined;
      let getThrows = false;
      let denyExternal = false;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: { list: async () => [{ directory: recordedWt }] },
          session: {
            get: async () => {
              if (getThrows) throw new Error("session lookup failed");
              return { id: "ses_move_gate", location: { directory: projectRoot, ...(workspaceID !== undefined ? { workspaceID } : {}) } };
            },
            move: async (input: any) => { moveCalls.push(input); },
          },
          permission: { assert: async (request: any) => { permissionCalls.push(request); if (denyExternal) throw new Error("external directory denied by test"); } },
        } as unknown as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move_gate", projectRoot);
        // Workspace-managed sessions are refused with the fixed message and never move.
        workspaceID = "ws_1";
        expect(expectToolError(await callTool(server!, "session_move", { directory: insideRoot }))).toBe("Cannot move a workspace-managed session to another directory.");
        expect(moveCalls.length).toBe(0);
        expect(permissionCalls.length).toBe(0);
        workspaceID = undefined;
        // A failing session lookup fails open and the move proceeds.
        getThrows = true;
        expectToolOk(await callTool(server!, "session_move", { directory: insideRoot }));
        getThrows = false;
        expect(moveCalls.length).toBe(1);
        expect(permissionCalls.length).toBe(0);
        // Moving inside the project root needs no external-directory prompt.
        const movesBeforeInside = moveCalls.length;
        expectToolOk(await callTool(server!, "session_move", { directory: insideRoot }));
        expect(moveCalls.length).toBe(movesBeforeInside + 1);
        expect(permissionCalls.length).toBe(0);
        // Moving to a recorded worktree (or inside it) needs no external-directory prompt.
        expectToolOk(await callTool(server!, "session_move", { directory: recordedWt }));
        expectToolOk(await callTool(server!, "session_move", { directory: recordedSub }));
        expect(permissionCalls.length).toBe(0);
        // Moving outside the project root and recorded worktrees asserts external_directory without save.
        expectToolOk(await callTool(server!, "session_move", { directory: externalDir }));
        expect(permissionCalls.length).toBe(1);
        expect(permissionCalls[0]).toEqual({ sessionID: "ses_move_gate", action: "external_directory", resources: [fs.realpathSync.native(externalDir)] });
        expect("save" in permissionCalls[0]).toBe(false);
        expect(moveCalls.at(-1)).toEqual({ sessionID: "ses_move_gate", directory: fs.realpathSync.native(externalDir), delivery: "queue" });
        // A denied external-directory assertion blocks the move.
        denyExternal = true;
        const movesBeforeDenied = moveCalls.length;
        expectToolError(await callTool(server!, "session_move", { directory: externalDenied }));
        expect(moveCalls.length).toBe(movesBeforeDenied);
      } finally {
        await host.dispose();
      }
    });
  });

  test.each(WORKTREE_REMOVE_ERROR_CASES)("worktree_remove maps $name failures to fixed strings without leaking raw Git prose", async ({ message, contains, absent }) => {
    await withTempDir("agy-worktree-remove-fixed-", async (root) => {
      const cwd = path.join(root, "current");
      const worktreeDir = path.join(root, "wt-fixed");
      fs.mkdirSync(cwd);
      fs.mkdirSync(worktreeDir);
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => [{ directory: worktreeDir }],
            remove: async () => {
              throw Object.assign(new Error(message), { _tag: "WorktreeError", name: "WorktreeError", data: { message } });
            },
          },
          permission: { assert: async () => {} },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_remove_fixed", cwd);
        const text = expectToolError(await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true }), ...contains);
        for (const fragment of absent) expect(text).not.toContain(fragment);
      } finally {
        await host.dispose();
      }
    });
  });

  test("rotates tokens on cwd change, rejects bad Bearer tokens, and revokes on demand", async () => {
    await withTempDir("agy-worktree-token-", async (root) => {
      const other = path.join(root, "other");
      fs.mkdirSync(other);
      const host = new WorktreeBridgeHost({ projectID: "proj_1", worktree: { list: async () => [] } }, () => "build");
      try {
        const first = await host.buildMcpServer("ses_token", root);
        const second = await host.buildMcpServer("ses_token", root);
        expect(tokenOf(second!)).toBe(tokenOf(first!));
        const rotated = await host.buildMcpServer("ses_token", other);
        expect(tokenOf(rotated!)).not.toBe(tokenOf(first!));
        for (const token of ["", "wrong-token", tokenOf(first!)]) expect((await callMcpRpc(rotated!.url, token, "tools/list")).status).toBe(401);
        expect((await callMcpRpc(rotated!.url, tokenOf(rotated!), "tools/list")).status).toBe(200);
        await host.revokeSession("ses_token");
        expect((await callMcpRpc(rotated!.url, tokenOf(rotated!), "tools/list")).status).toBe(401);
        const reissued = await host.buildMcpServer("ses_token", other);
        expect(tokenOf(reissued!)).not.toBe(tokenOf(rotated!));
        await host.dispose();
        expect(await host.buildMcpServer("ses_token", other)).toBeUndefined();
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_list supports optional refresh reconciliation and validates refresh argument", async () => {
    await withTempDir("agy-worktree-refresh-list-", async (root) => {
      const initialDir = path.join(root, "wt-initial");
      const externalDir = path.join(root, "wt-external");
      let recorded = [{ directory: initialDir }];
      const refreshCalls: Array<{ projectID: string }> = [];
      let failRefresh = false;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_refresh",
          worktree: {
            list: async () => recorded,
            refresh: async (input) => {
              refreshCalls.push(input);
              if (failRefresh) {
                throw Object.assign(new Error("git worktree list failed"), { _tag: "WorktreeError", name: "WorktreeError", data: { message: "git worktree list failed token=ghp_1234567890abcdef" } });
              }
              recorded = [{ directory: initialDir }, { directory: externalDir, strategy: "branch" }];
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_refresh_list", root);
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        const listTool = listRes.body.result.tools.find((t: any) => t.name === "worktree_list");
        expect(listTool.inputSchema.properties.refresh).toEqual({ type: "boolean", description: expect.stringContaining("reconcile") });
        expect(JSON.parse(expectToolOk(await callTool(server!, "worktree_list", {})))).toEqual({ worktrees: [{ directory: initialDir }] });
        expect(refreshCalls).toEqual([]);
        expectToolError(await callTool(server!, "worktree_list", { refresh: "yes" }), 'Parameter "refresh" must be a boolean');
        const after = await callTool(server!, "worktree_list", { refresh: true });
        const afterText = expectToolOk(after);
        expect(refreshCalls).toEqual([{ projectID: "proj_refresh" }]);
        expect(JSON.parse(afterText)).toEqual({ worktrees: [{ directory: initialDir }, { directory: externalDir, strategy: "branch" }] });
        failRefresh = true;
        expectToolError(await callTool(server!, "worktree_list", { refresh: true }), "Failed to refresh OpenCode worktrees", "token=[REDACTED]");
      } finally {
        await host.dispose();
      }
    });
  });

  test("concurrent worktree_list refresh calls for the same project coalesce into one refresh", async () => {
    await withTempDir("agy-worktree-refresh-singleflight-", async (root) => {
      const recorded = [{ directory: path.join(root, "wt-single") }];
      const refreshCalls: Array<{ projectID: string }> = [];
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      let releaseRefresh: (() => void) | undefined;
      const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      const host = new WorktreeBridgeHost(
        { projectID: "proj_single", worktree: { list: async () => recorded, refresh: async (input) => { refreshCalls.push(input); await refreshGate; } } },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_single", root);
        expect(server).toBeDefined();
        const calls = Array.from({ length: 5 }, () => callTool(server!, "worktree_list", { refresh: true }));
        const startDeadline = Date.now() + 2_000;
        while (refreshCalls.length < 1 && Date.now() < startDeadline) await wait(5);
        expect(refreshCalls.length).toBe(1);
        await wait(50);
        expect(refreshCalls.length).toBe(1);
        releaseRefresh?.();
        for (const result of await Promise.all(calls)) expect(JSON.parse(expectToolOk(result))).toEqual({ worktrees: recorded });
        expect(refreshCalls).toEqual([{ projectID: "proj_single" }]);
      } finally {
        await host.dispose().catch(() => {});
      }
    });
  });

  test("worktree_remove reconciles via refresh on lookup miss and surfaces WorktreeError.forceRequired cleanly", async () => {
    await withTempDir("agy-worktree-refresh-remove-", async (root) => {
      const cwd = path.join(root, "current");
      const externalWt = path.join(root, "wt-external");
      const dirtyWt = path.join(root, "wt-dirty");
      const unrecordedDir = path.join(root, "wt-unrecorded");
      for (const dir of [cwd, externalWt, dirtyWt, unrecordedDir]) fs.mkdirSync(dir);
      let recorded: Array<{ directory: string }> = [{ directory: dirtyWt }];
      const refreshCalls: Array<{ projectID: string }> = [];
      const permissionCalls: any[] = [];
      const removeCalls: any[] = [];
      let removeErrorMode: "none" | ForceErrorMode = "none";
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_rem",
          worktree: {
            list: async () => recorded,
            refresh: async (input) => {
              refreshCalls.push(input);
              if (!recorded.some((entry) => entry.directory === externalWt)) recorded = [...recorded, { directory: externalWt }];
            },
            remove: async (input) => {
              removeCalls.push(input);
              if (removeErrorMode !== "none") throw makeRemoveError(removeErrorMode);
            },
          },
          permission: { assert: async (req) => { permissionCalls.push(req); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_rem_refresh", cwd);
        // Lookup miss reconciles via refresh and still enforces edit permission
        expectToolOk(await callTool(server!, "worktree_remove", { directory: externalWt }));
        expect(refreshCalls).toEqual([{ projectID: "proj_rem" }]);
        expect(permissionCalls).toHaveLength(1);
        expect(permissionCalls[0].action).toBe("edit");
        expect(removeCalls).toEqual([{ projectID: "proj_rem", directory: externalWt, force: false }]);
        // Still refuses unrecorded directory even after refresh
        expectToolError(await callTool(server!, "worktree_remove", { directory: unrecordedDir }), "not a recorded OpenCode worktree");
        expect(permissionCalls).toHaveLength(1);
        expect(removeCalls).toHaveLength(1);
        for (const [mode, force, contains, absent] of FORCE_ERROR_CASES) {
          removeErrorMode = mode;
          const text = expectToolError(await callTool(server!, "worktree_remove", { directory: dirtyWt, ...(force ? { force: true } : {}) }), ...contains);
          for (const fragment of absent) expect(text).not.toContain(fragment);
        }
      } finally {
        await host.dispose();
      }
    });
  });

  test("canonicalizePath resolves the nearest existing ancestor through a junction for missing leaves", async () => {
    await withTempDir("agy-worktree-canon-", async (root) => {
      const realParent = path.join(root, "real-parent");
      fs.mkdirSync(realParent);
      const link = path.join(root, "benign-link");
      fs.symlinkSync(realParent, link, process.platform === "win32" ? "junction" : "dir");
      const expectedMissing = path.join(fs.realpathSync.native(realParent), "missing", "leaf.txt");
      expect(normalizePathKey(canonicalizePath(path.join(link, "missing", "leaf.txt")))).toBe(normalizePathKey(expectedMissing));
      expect(normalizePathKey(canonicalizePath(link))).toBe(normalizePathKey(fs.realpathSync.native(realParent)));
    });
  });

  test("worktree_create canonicalizes a missing directory leaf through a junction before the sensitive-path gate", async () => {
    await withTempDir("agy-worktree-create-canon-", async (root) => {
      const sensitiveDir = path.join(root, ".env.d");
      fs.mkdirSync(sensitiveDir);
      const link = path.join(root, "benign-parent");
      fs.symlinkSync(sensitiveDir, link, process.platform === "win32" ? "junction" : "dir");
      const created: any[] = [];
      const host = new WorktreeBridgeHost(
        { projectID: "proj_canon", worktree: { create: async (input) => { created.push(input); return { directory: path.join(root, "created-wt") }; } }, permission: { assert: async () => {} } },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_canon", root);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_create", arguments: { directory: path.join(link, "new-worktree") } });
        expect(res.body.result.isError).toBe(true);
        expect(res.body.result.content[0].text).toContain('Refused sensitive path "directory"');
        expect(created).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove re-checks the capability after the permission await and skips the mutation", async () => {
    await withTempDir("agy-worktree-remove-race-", async (root) => {
      const workspaceRoot = path.join(root, "workspace");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(workspaceRoot);
      fs.mkdirSync(removable);
      const removeCalls: any[] = [];
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_race",
          worktree: { list: async () => [{ directory: removable }], remove: async (input) => { removeCalls.push(input); } },
          permission: { assert: async () => { await host.revokeSession("ses_remove_race"); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_remove_race", workspaceRoot);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_remove", arguments: { directory: removable } });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(removeCalls).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_list re-checks the capability after the lookup await and returns no data", async () => {
    await withTempDir("agy-worktree-list-race-", async (root) => {
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_race",
          worktree: { list: async () => { await host.revokeSession("ses_list_race"); return [{ directory: path.join(root, "wt") }]; } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_list_race", root);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_list", arguments: {} });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
      } finally {
        await host.dispose();
      }
    });
  });
});

describe("worktree_create permission gating", () => {
  test("worktree_create stays hidden without a permission API", () => {
    const create = async () => ({ directory: "unused" });
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { create } }, () => undefined).getAvailableToolNames()).toEqual([]);
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { create }, permission: {} } as unknown as OpenCodeWorktreeHostContext, () => undefined).getAvailableToolNames()).toEqual([]);
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { create }, permission: { assert: noop } }, () => undefined).getAvailableToolNames()).toEqual(["worktree_create"]);
  });

  test("worktree_create asserts edit permission with metadata and no save", async () => {
    await withTempDir("agy-worktree-create-perm-", async (root) => {
      const destination = path.join(root, "dest");
      fs.mkdirSync(destination);
      const requests: Array<Record<string, unknown>> = [];
      const created: unknown[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_create_perm",
          worktree: { create: async (input: unknown) => { created.push(input); return { directory: path.join(root, "created-wt") }; } },
          permission: { assert: async (request: unknown) => { requests.push(request as Record<string, unknown>); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_perm", root);
        expectToolOk(await callTool(server!, "worktree_create", { name: "feat", directory: destination }));
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          sessionID: "ses_create_perm",
          agent: "build",
          action: "edit",
          resources: [fs.realpathSync.native(destination)],
          metadata: { tool: "worktree_create" },
        });
        expect("save" in requests[0]!).toBe(false);
        expectToolOk(await callTool(server!, "worktree_create", { name: "feat-default" }));
        expect(requests).toHaveLength(2);
        expect(requests[1]!.resources).toEqual([fs.realpathSync.native(root)]);
        expect(created).toHaveLength(2);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_create omits undefined agent in permission requests", async () => {
    await withTempDir("agy-worktree-create-no-agent-", async (root) => {
      const requests: Array<Record<string, unknown>> = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_create_no_agent",
          worktree: { create: async () => ({ directory: root }) },
          permission: { assert: async (request: unknown) => { requests.push(request as Record<string, unknown>); } },
        },
        () => undefined,
      );
      try {
        const server = await host.buildMcpServer("ses_create_no_agent", root);
        expectToolOk(await callTool(server!, "worktree_create", { name: "feat" }));
        expect(requests).toHaveLength(1);
        expect("agent" in requests[0]!).toBe(false);
        expect(requests[0]).toMatchObject({ sessionID: "ses_create_no_agent", action: "edit", resources: [fs.realpathSync.native(root)], metadata: { tool: "worktree_create" } });
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_create fails closed on permission denial without calling worktree.create", async () => {
    await withTempDir("agy-worktree-create-deny-", async (root) => {
      let createCalls = 0;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_create_deny",
          worktree: { create: async () => { createCalls += 1; return { directory: root }; } },
          permission: { assert: async () => { throw new Error("permission denied by test"); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_deny", root);
        expectToolError(await callTool(server!, "worktree_create", { name: "feat" }), "worktree_create was not approved", "permission denied by test");
        expect(createCalls).toBe(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_create rejects sensitive paths before calling permission.assert", async () => {
    await withTempDir("agy-worktree-create-sensitive-", async (root) => {
      fs.mkdirSync(path.join(root, ".ssh"));
      const permissionCalls: unknown[] = [];
      let createCalls = 0;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_create_sensitive",
          worktree: { create: async () => { createCalls += 1; return { directory: root }; } },
          permission: { assert: async (request: unknown) => { permissionCalls.push(request); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_sensitive", root);
        expectToolError(await callTool(server!, "worktree_create", { directory: ".ssh" }), 'Refused sensitive path "directory"');
        expectToolError(await callTool(server!, "worktree_create", { from: ".ssh" }), 'Refused sensitive path "from"');
        expect(permissionCalls).toHaveLength(0);
        expect(createCalls).toBe(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("revoking the session during worktree_create permission await prevents worktree.create", async () => {
    await withTempDir("agy-worktree-create-perm-race-", async (root) => {
      const createCalls: unknown[] = [];
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_create_perm_race",
          worktree: { create: async (input: unknown) => { createCalls.push(input); return { directory: path.join(root, "created-wt") }; } },
          permission: { assert: async () => { await host.revokeSession("ses_create_perm_race"); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_perm_race", root);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_create", arguments: { name: "feat" } });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(createCalls).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });
});

describe("session-bridge worktree integration", () => {
  test("handleSessionMoved drops tracked entries outside defaultCwd and keeps inside entries", async () => {
    await withTempDir("agy-bridge-worktree-", async (root) => {
      const defaultCwd = path.join(root, "ws");
      const outside = path.join(root, "other");
      const inside = path.join(defaultCwd, "nested");
      for (const dir of [defaultCwd, outside, inside]) fs.mkdirSync(dir, { recursive: true });
      const ctx: any = {
        location: { directory: defaultCwd, project: { id: "proj_1" } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: { assert: async () => {} },
        session: { get: async () => ({}), move: async () => {} },
        worktree: { list: async () => [] },
      };
      const bridge = new AgySessionBridge(ctx, defaultCwd, { disableHandover: true, codeMode: { enabled: false }, skills: false });
      const internals = bridgeInternals(bridge);
      try {
        internals.getOrCreateSession("ses_out");
        expect(internals.sessions.has("ses_out")).toBe(true);
        await bridge.handleSessionMoved("ses_out", outside);
        expect(internals.sessions.has("ses_out")).toBe(false);
        expect(bridge.getStatusSummary()).toContain("0 tracked,");
        internals.getOrCreateSession("ses_in");
        await bridge.handleSessionMoved("ses_in", inside);
        expect(internals.sessions.has("ses_in")).toBe(true);
        expect(internals.sessions.get("ses_in")!.cwd).toBe(inside);
        expect(bridge.getStatusSummary()).toMatch(/Worktrees\s+enabled/);
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test.each(PERMISSION_TOOL_MAPPING_CASES)("handlePermissionRequest maps $tool to $action with expected resources", async ({ tool, args, action, resources }) => {
    await withTempDir("agy-bridge-worktree-perm-", async (root) => {
      const asserted: any[] = [];
      const ctx: any = {
        location: { directory: root, project: { id: "proj_1" } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: { assert: async (request: any) => { asserted.push(request); } },
        session: { get: async () => ({}), move: async () => {} },
        worktree: { list: async () => [] },
      };
      const bridge = new AgySessionBridge(ctx, root, { disableHandover: true, codeMode: { enabled: false }, skills: false });
      const internals = bridgeInternals(bridge);
      try {
        const session = internals.getOrCreateSession("ses_perm");
        await internals.handlePermissionRequest(session, {
          sessionId: "acp_1",
          toolCall: { toolCallId: `p-${tool}`, name: `mcp_opencode-worktree_${tool}`, title: "Run call_mcp_tool", rawInput: args(root) },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        });
        expect(asserted).toHaveLength(1);
        expect(asserted[0].action).toBe(action);
        expect(asserted[0].resources).toEqual(resources(root));
        expect(asserted[0].agent).toBe("build");
        expect("save" in asserted[0]).toBe(false);
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("normalizeToolDisplayName and deriveToolTitle cover all opencode-worktree tools", () => {
    for (const [name, display] of [["mcp_opencode-worktree_worktree_list", "worktree list"], ["mcp_opencode-worktree_worktree_create", "worktree create"], ["mcp_opencode-worktree_worktree_remove", "worktree remove"], ["mcp_opencode-worktree_session_move", "session move"]] as const) expect(normalizeToolDisplayName(name)).toBe(display);
    for (const [rawInput, kind, expected] of [
      [{}, "worktree list", "List OpenCode worktrees"],
      [{ name: "feat-mcp" }, "worktree create", "Create worktree feat-mcp"],
      [{ branch: "main" }, "worktree create", "Create worktree main"],
      [{}, "worktree create", "Create worktree"],
      [{ directory: "C:\\repo\\wt1" }, "worktree remove", "Remove worktree C:\\repo\\wt1"],
      [{ directory: "C:\\repo\\dest" }, "session move", "Move session to C:\\repo\\dest"],
    ] as const) expect(deriveToolTitle(toolCallInput(rawInput), kind)).toBe(expected);
    expect(deriveToolTitle(toolCallInput({ directory: "C:\\repo\\wt1" }, "Remove worktree C:\\repo\\wt1"), "worktree remove")).toBe("Remove worktree C:\\repo\\wt1");
  });

  test("SubagentBroker blocks opencode-worktree tools and namespaces", () => {
    const blocked = ["mcp_opencode-worktree_worktree_list", "mcp_opencode-worktree_worktree_create", "mcp_opencode-worktree_worktree_remove", "mcp_opencode-worktree_session_move", "opencode-worktree:worktree_remove", "opencode-worktree/session_move", "opencode-worktree", "opencode_worktree", "opencode_worktree_remove", "opencode_worktree_create", "opencode_worktree_list", "opencode_worktree_session_move", "opencode-worktree_worktree_remove", "mcp_opencode_worktree_worktree_remove", "mcp_opencode_worktree_deadbeef_worktree_create", "opencode_worktree_deadbeef_remove", "opencode_subagent_run", "opencode-subagent_run", "mcp_opencode_subagent_run", "opencode_delegate_run", "opencode_worktree:remove", "opencode_worktree/remove"];
    for (const name of blocked) expect(isBlockedSubagentName(name)).toBe(true);
    for (const [name, server] of [["read_tool", "opencode-worktree"], ["read_tool", "opencode_worktree"]] as const) expect(isBlockedSubagentName(name, server)).toBe(true);
    for (const name of ["read", "opencode_execute", "worktree_notes", "mcp_opencode-skill_load"]) expect(isBlockedSubagentName(name)).toBe(false);
  });
});

const worktreeHex8Gen = gen.array(gen.constantFrom(..."0123456789abcdefABCDEF"), { minLength: 8, maxLength: 8 }).map((chars) => chars.join(""));

propTest(
  "isOpenCodeWorktreeToolName matches optional 8-hex suffixes without false positives",
  property(
    gen.record({
      prefix: gen.constantFrom("", "mcp_", "MCP_"),
      server: gen.constantFrom("opencode-worktree", "opencode_worktree", "OpenCode-Worktree"),
      hex8: gen.option(worktreeHex8Gen),
      tool: gen.constantFrom("", "_worktree_list", "_worktree_create", "_worktree_remove", "_session_move"),
      pad: gen.constantFrom("", "  "),
      invalidName: gen.oneOf(
        worktreeHex8Gen.map((h) => `mcp_opencode-worktree_${h.slice(0, 7)}_worktree_create`),
        worktreeHex8Gen.map((h) => `mcp_opencode-worktree_${h}f_session_move`),
        gen.constantFrom("mcp_opencode-worktree_zzzzzzzz_worktree_list", "opencode-worktree_other", "opencode-worktree_list_extra", "my_opencode-worktree_session_move", "mcp_opencode-skill_load", "worktree_list", ""),
      ),
    }),
    ({ prefix, server, hex8, tool, pad, invalidName }) => {
      const valid = `${pad}${prefix}${server}${hex8 ? `_${hex8}` : ""}${tool}${pad}`;
      expect(isOpenCodeWorktreeToolName(valid)).toBe(true);
      expect(isOpenCodeWorktreeToolName(invalidName)).toBe(false);
    },
  )
    .example([{ prefix: "mcp_", server: "opencode-worktree", hex8: "31d11329", tool: "_worktree_create", pad: "", invalidName: "mcp_opencode-worktree_31d1132_worktree_create" }])
    .example([{ prefix: "", server: "opencode_worktree", hex8: "deadbeef", tool: "_session_move", pad: " ", invalidName: "opencode-worktree_other" }]),
);

const worktreeItemGen = gen.oneOf(
  gen.record({
    directory: gen.constantFrom("/repo/wt-a", "/repo/wt-b", "C:\\work\\wt-1"),
    strategy: gen.oneOf(gen.constant(undefined), gen.constantFrom("branch", "  root  ", "   ", "", 42 as unknown as string)),
  }),
  gen.constantFrom(null, undefined, 42, "str", {}, { directory: "" }, { directory: "   " }, { directory: 123 }),
);

const isRecordedItem = (item: unknown): item is { directory: string; strategy?: unknown } =>
  Boolean(item && typeof item === "object" && typeof (item as { directory?: unknown }).directory === "string" && (item as { directory: string }).directory.trim());

propTest(
  "normalizeRecordedWorktrees is idempotent, accepts the WorktreeDomain array, trims strategies, and drops malformed entries",
  property(
    gen.record({
      items: gen.array(worktreeItemGen, { minLength: 0, maxLength: 6 }),
      wrapper: gen.constantFrom("array", "malformed_null", "malformed_obj"),
    }),
    ({ items, wrapper }) => {
      const input = wrapper === "array" ? items : wrapper === "malformed_null" ? null : { data: "not-an-array" };
      const normalized = normalizeRecordedWorktrees(input);
      if (wrapper === "malformed_null" || wrapper === "malformed_obj") {
        expect(normalized).toEqual([]);
      } else {
        const expected = items.filter(isRecordedItem).map((item) => ({ directory: item.directory, ...(typeof item.strategy === "string" && item.strategy.trim() ? { strategy: item.strategy.trim() } : {}) }));
        expect(normalized).toEqual(expected);
      }
      for (const entry of normalized) {
        expect(typeof entry.directory).toBe("string");
        expect(entry.directory.trim().length).toBeGreaterThan(0);
        if ("strategy" in entry) {
          expect(typeof entry.strategy).toBe("string");
          expect(entry.strategy!.length).toBeGreaterThan(0);
          expect(entry.strategy).toBe(entry.strategy!.trim());
        }
      }
      // Idempotency on the normalized array
      expect(normalizeRecordedWorktrees(normalized)).toEqual(normalized);
      expect(normalizeRecordedWorktrees({ data: normalized })).toEqual([]);
    },
  )
    .example([{ items: [{ directory: "/wt/a", strategy: "  branch  " }, { directory: "   " }, null, { directory: "/wt/b", strategy: "   " }], wrapper: "array" }])
    .example([{ items: [{ directory: "/wt/a", strategy: "root" }], wrapper: "malformed_obj" }])
    .example([{ items: Array.from({ length: 40 }, (_, i) => ({ directory: `/wt/stress-${i}`, strategy: i % 2 ? "  branch  " : "root" })), wrapper: "array" }]),
);

const errorLeafStyleGen = gen.constantFrom("worktreeData", "dataBoolean", "flatTag", "flatBoolean", "errorMessage");
const errorLeafTextGen = gen.constantFrom(
  { text: "Worktree has uncommitted changes", dirty: true }, { text: "working tree contains modified files", dirty: true }, { text: "untracked files present", dirty: true }, { text: "worktree is dirty", dirty: true },
  { text: "git worktree prune failed", dirty: false }, { text: "permission denied by repository", dirty: false }, { text: "fatal: cannot remove worktree", dirty: false },
);
const errorWrapperFieldGen = gen.constantFrom("cause", "error", "failure", "reason", "reasons");
const errorForceFlagGen = gen.oneOf(gen.constant(undefined), gen.constant(true), gen.constant(false));

async function callRemoveWithThrownError(makeError: () => unknown, force = false) {
  const base = path.join(os.tmpdir(), `agy-worktree-pbt-${process.pid}`);
  const cwd = path.join(base, "cwd");
  const target = path.join(base, "recorded-wt");
  const host = new WorktreeBridgeHost(
    { projectID: "proj_pbt", worktree: { list: async () => [{ directory: target }], remove: async () => { throw makeError(); } }, permission: { assert: async () => {} } },
    () => undefined,
  );
  const cap = { sessionID: "ses_pbt", cwd, token: "pbt-token", tokenHash: Buffer.alloc(0) };
  (host as unknown as { readonly httpServer: { readonly capabilities: Map<string, unknown> } }).httpServer.capabilities.set(cap.sessionID, cap);
  try {
    const result = await (host as unknown as { callRemove(cap: unknown, input: unknown): Promise<ToolResult> }).callRemove(cap, { directory: target, force });
    return { threw: false as const, isError: result.isError === true, text: result.content[0]!.text };
  } catch (error) {
    return { threw: true as const, message: error instanceof Error ? error.message : String(error) };
  } finally {
    await host.dispose();
  }
}

propTest(
  "extractWorktreeError via WorktreeBridgeHost traverses nested reason links, cycles, and forceRequired regex classification",
  property(
    gen.record({
      fields: gen.array(errorWrapperFieldGen, { minLength: 1, maxLength: 3 }),
      style: errorLeafStyleGen,
      leaf: errorLeafTextGen,
      forceFlag: errorForceFlagGen,
      cycle: gen.bool(),
      force: gen.bool(),
    }),
    async ({ fields, style, leaf, forceFlag, cycle, force }) => {
      const pathFields = cycle ? fields.map((field) => (field === "cause" ? "error" : field)) : fields;
      let leafNode: unknown;
      if (style === "worktreeData") leafNode = { _tag: "WorktreeError", name: "WorktreeError", data: { message: leaf.text, ...(forceFlag === undefined ? {} : { forceRequired: forceFlag }) } };
      else if (style === "dataBoolean") leafNode = { data: { message: leaf.text, forceRequired: forceFlag === true } };
      else if (style === "flatTag") leafNode = forceFlag === undefined ? { _tag: "WorktreeError", message: leaf.text } : { _tag: "RemoveError", message: leaf.text, forceRequired: forceFlag };
      else if (style === "flatBoolean") leafNode = { message: leaf.text, forceRequired: forceFlag === true };
      else {
        const error = new Error(leaf.text);
        if (forceFlag !== undefined) (error as unknown as Record<string, unknown>).forceRequired = forceFlag;
        leafNode = error;
      }
      let current: unknown = leafNode;
      for (let i = pathFields.length - 1; i >= 0; i -= 1) {
        const field = pathFields[i]!;
        current = field === "reasons" ? { reasons: [current] } : { [field]: current };
      }
      if (cycle) (current as Record<string, unknown>).cause = current;
      const expectedForceRequired = leaf.dirty || forceFlag === true;
      const outcome = await callRemoveWithThrownError(() => current, force);
      expect(outcome.threw).toBe(false);
      if (outcome.threw) return;
      expect(outcome.isError).toBe(true);
      if (!force && expectedForceRequired) {
        expect(outcome.text).toContain(leaf.text);
        expect(outcome.text).toContain("forceRequired: true");
        expect(outcome.text).toContain("force: true");
      } else {
        // Non-forceRequired failures map to fixed strings; raw upstream prose must not leak.
        expect(outcome.text).not.toContain("forceRequired: true");
        expect(outcome.text).toContain("Failed to remove worktree");
        expect(outcome.text).not.toContain(leaf.text);
      }
    },
  ).example([{ fields: ["cause", "reasons"], style: "worktreeData", leaf: { text: "Worktree has uncommitted changes", dirty: true }, forceFlag: true, cycle: false, force: false }]),
);

const throwingGetterFieldGen = gen.constantFrom("data", "_tag", "name", "message", "forceRequired", "cause", "error", "failure", "reason", "reasons", "symbol");

propTest(
  "extractWorktreeError via WorktreeBridgeHost never reports success for errors with throwing getters",
  property(
    gen.record({ field: throwingGetterFieldGen }),
    async ({ field }) => {
      const error = new Error("outer message");
      const explode = () => { throw new Error("getter exploded"); };
      Object.defineProperty(error, field === "symbol" ? Symbol("throwing") : field, { get: explode, configurable: true });
      const outcome = await callRemoveWithThrownError(() => error, false);
      expect(outcome.threw).toBe(true);
      if (outcome.threw) expect(outcome.message).toContain("getter exploded");
    },
  ).example([{ field: "cause" }]),
);

propTest(
  "extractWorktreeError via WorktreeBridgeHost ignores unvisited throwing getters when forceRequired data is present",
  property(
    gen.record({ field: gen.constantFrom("cause", "error", "failure", "reason", "reasons", "symbol") }),
    async ({ field }) => {
      const error: Record<string, unknown> = { _tag: "WorktreeError", name: "WorktreeError", data: { message: "Worktree has uncommitted changes", forceRequired: true } };
      const explode = () => { throw new Error("getter exploded"); };
      Object.defineProperty(error, field === "symbol" ? Symbol("throwing-unvisited") : field, { get: explode, configurable: true });
      const outcome = await callRemoveWithThrownError(() => error, false);
      expect(outcome.threw).toBe(false);
      if (outcome.threw) return;
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain("forceRequired: true");
      expect(outcome.text).toContain("uncommitted changes");
    },
  ).example([{ field: "cause" }]),
);

async function validatePathArgViaHost(raw: unknown, field: "directory" | "from", cwd: string) {
  const host = new WorktreeBridgeHost({}, () => undefined);
  return (await (host as unknown as { validatePathArg(raw: unknown, field: string, cwd: string): Promise<unknown> }).validatePathArg(raw, field, cwd)) as
    | { readonly resolved: string; readonly canonical: string }
    | { readonly content: readonly { readonly text: string }[]; readonly isError?: boolean };
}

const PBT_CWD = path.join(os.tmpdir(), "agy-worktree-pbt-safe-cwd");

const malformedPathGen = gen.oneOf(
  gen.constant(undefined), gen.constant(42), gen.constant(true), gen.constant(null), gen.constant({}), gen.constant([]),
  gen.constantFrom("", "   ", "\t\n", "bad\u0000path", "bad\u0001path", "bad\u007fpath"),
  gen.string({ minLength: 513, maxLength: 540 }),
);

propTest(
  "validatePathArg rejects malformed path arguments without resolving them",
  property(
    gen.record({ raw: malformedPathGen, field: gen.constantFrom("directory", "from") }),
    async ({ raw, field }) => {
      const result = await validatePathArgViaHost(raw, field, PBT_CWD);
      expect("content" in result).toBe(true);
      if (!("content" in result)) return;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`"${field}"`);
    },
  ).example([{ raw: "bad\u0001path", field: "directory" }]),
);

const sensitivePathGen = gen.constantFrom(".env", ".env.local", ".ssh/config", "id_rsa", "id_ed25519.pub", ".aws/credentials", "secrets/api.txt", "credentials.json", "nested/.git/config", "keys/server.pem", "nested/deep/.npmrc", "token.json");

propTest(
  "validatePathArg refuses sensitive paths after resolving relative and nested segments",
  property(
    gen.record({ raw: sensitivePathGen, field: gen.constantFrom("directory", "from") }),
    async ({ raw, field }) => {
      const result = await validatePathArgViaHost(raw, field, PBT_CWD);
      expect("content" in result).toBe(true);
      if (!("content" in result)) return;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`Refused sensitive path "${field}"`);
    },
  ).example([{ raw: ".env", field: "from" }]),
);

propTest(
  "validatePathArg resolves safe relative, absolute, tilde, and parent paths inside the workspace",
  property(
    gen.record({
      form: gen.constantFrom("relative", "absolute", "tilde", "parent"),
      name: gen.constantFrom("alpha", "beta-dir", "nested/dir", "work-tree", "a.b"),
      field: gen.constantFrom("directory", "from"),
    }),
    async ({ form, name, field }) => {
      const raw = form === "relative" ? name : form === "absolute" ? path.join(PBT_CWD, "abs", name) : form === "tilde" ? `~/${name}` : path.join("..", name);
      const expected = form === "tilde" ? path.join(os.homedir(), name) : path.resolve(PBT_CWD, raw);
      const result = await validatePathArgViaHost(raw, field, PBT_CWD);
      expect("content" in result).toBe(false);
      if ("content" in result) return;
      expect(result.resolved).toBe(expected);
      expect(normalizePathKey(result.canonical)).toBe(normalizePathKey(canonicalizePath(expected)));
    },
  ).example([{ form: "relative", name: "nested/dir", field: "directory" }]),
);

describe("worktree_remove hardening regressions", () => {
  test("rejects sensitive target paths before inventory or permission calls", async () => {
    await withTempDir("agy-worktree-sensitive-remove-", async (root) => {
      const cwd = path.join(root, "cwd");
      const sensitiveWt = path.join(root, "keys", ".env.d");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(sensitiveWt, { recursive: true });
      let listCalls = 0;
      const permissionCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_sensitive",
          worktree: { list: async () => { listCalls += 1; return [{ directory: sensitiveWt }]; }, remove: async () => {} },
          permission: { assert: async (request) => { permissionCalls.push(request); } },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_sens_remove", cwd);
        expectToolError(await callTool(server!, "worktree_remove", { directory: sensitiveWt }), 'Refused sensitive path "directory"');
        expect(listCalls).toBe(0);
        expect(permissionCalls).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("omits undefined agent in worktree_remove permission requests", async () => {
    await withTempDir("agy-worktree-no-agent-", async (root) => {
      const cwd = path.join(root, "cwd");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(cwd);
      fs.mkdirSync(removable);
      const requests: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_no_agent",
          worktree: { list: async () => [{ directory: removable }], remove: async () => {} },
          permission: { assert: async (request) => { requests.push(request); } },
        },
        () => undefined,
      );
      try {
        const server = await host.buildMcpServer("ses_no_agent", cwd);
        expectToolOk(await callTool(server!, "worktree_remove", { directory: removable }));
        expect(requests).toHaveLength(1);
        expect("agent" in requests[0]).toBe(false);
        expect(requests[0]).toMatchObject({ sessionID: "ses_no_agent", action: "edit", resources: [fs.realpathSync.native(removable)] });
      } finally {
        await host.dispose();
      }
    });
  });

  test("canonicalizePathAsync resolves existing paths and preserves missing leaf segments", async () => {
    await withTempDir("agy-canon-async-", async (root) => {
      const existing = path.join(root, "existing");
      fs.mkdirSync(existing);
      const missingLeaf = path.join(existing, "does-not-exist", "leaf.txt");
      const realExisting = fs.realpathSync.native(existing);
      expect(await canonicalizePathAsync(existing)).toBe(realExisting);
      expect(await canonicalizePathAsync(existing)).toBe(canonicalizePath(existing));
      expect(await canonicalizePathAsync(missingLeaf)).toBe(path.join(realExisting, "does-not-exist", "leaf.txt"));
      expect(await canonicalizePathAsync(missingLeaf)).toBe(canonicalizePath(missingLeaf));
    });
  });

  test("createNdjsonLineParser handles multi-line chunks and maxBytes UTF-8 boundaries", () => {
    const lines: string[] = [];
    let overflowed = 0;
    const parser = createNdjsonLineParser((line) => lines.push(line), { maxBytes: 10, onOverflow: () => { overflowed += 1; } });
    parser.push(Buffer.from('{"a":1}\n\n  {"b":2}  \n{"c":', "utf8"));
    parser.push(Buffer.from('3}\n', "utf8"));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(overflowed).toBe(0);
    // 4 emoji chars = 8 UTF-16 code units (<= 10) but 16 UTF-8 bytes (> 10).
    parser.push(Buffer.from("😀😀😀😀\n", "utf8"));
    expect(overflowed).toBe(1);
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });
});

describe("worktree bridge parallel canonicalization", () => {
  test("validatePathArg asynchronously canonicalizes through a directory junction", async () => {
    await withTempDir("agy-worktree-async-validate-", async (root) => {
      const realDir = path.join(root, "real-target");
      const aliasDir = path.join(root, "alias-link");
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
      try {
        const result = await validatePathArgViaHost(aliasDir, "directory", root);
        expect("content" in result).toBe(false);
        if ("content" in result) return;
        expect(normalizePathKey(result.canonical)).toBe(normalizePathKey(fs.realpathSync.native(realDir)));
      } finally {
        removeDirLink(aliasDir);
      }
    });
  });

  test("worktree_remove matches a recorded worktree through a canonical alias among many entries", async () => {
    await withTempDir("agy-worktree-parallel-remove-", async (root) => {
      const cwd = path.join(root, "cwd");
      const realWt = path.join(root, "recorded-wt");
      const aliasWt = path.join(root, "alias-wt");
      const others = [path.join(root, "other-1"), path.join(root, "other-2"), path.join(root, "other-3")];
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(realWt, { recursive: true });
      for (const other of others) fs.mkdirSync(other, { recursive: true });
      fs.symlinkSync(realWt, aliasWt, process.platform === "win32" ? "junction" : "dir");
      const removedDirs: string[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_parallel_remove",
          worktree: {
            list: async () => [...others.map((directory) => ({ directory })), { directory: realWt }],
            remove: async (input: { directory: string }) => { removedDirs.push(input.directory); },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_parallel_remove", cwd);
        expect(expectToolOk(await callTool(server!, "worktree_remove", { directory: aliasWt }))).toContain('"removed": true');
        expect(removedDirs).toEqual([realWt]);
      } finally {
        await host.dispose();
        removeDirLink(aliasWt);
      }
    });
  });

  test("worktree_remove rechecks the refreshed list after the permission wait", async () => {
    await withTempDir("agy-worktree-recheck-", async (root) => {
      const cwd = path.join(root, "cwd");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(removable, { recursive: true });
      let listCalls = 0;
      let removeCalls = 0;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_recheck",
          worktree: {
            list: async () => { listCalls += 1; return listCalls === 1 ? [{ directory: removable }] : []; },
            remove: async () => { removeCalls += 1; },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_recheck", cwd);
        expectToolError(await callTool(server!, "worktree_remove", { directory: removable }), "no longer a recorded OpenCode worktree");
        expect(removeCalls).toBe(0);
        expect(listCalls).toBeGreaterThanOrEqual(2);
      } finally {
        await host.dispose();
      }
    });
  });

  test("session_move inside a recorded worktree via canonical alias skips the external_directory ask", async () => {
    await withTempDir("agy-worktree-move-alias-", async (root) => {
      const cwd = path.join(root, "cwd");
      const recordedWt = path.join(root, "recorded-wt");
      const aliasWt = path.join(root, "alias-wt");
      const destination = path.join(recordedWt, "sub");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(destination, { recursive: true });
      fs.symlinkSync(recordedWt, aliasWt, process.platform === "win32" ? "junction" : "dir");
      const destinationViaAlias = path.join(aliasWt, "sub");
      const permissionCalls: any[] = [];
      const moveCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_move_alias",
          worktree: { list: async () => [{ directory: recordedWt }] },
          session: { get: async () => ({ location: { directory: cwd } }), move: async (input: any) => { moveCalls.push(input); } },
          permission: { assert: async (request: any) => { permissionCalls.push(request); } },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move_alias", cwd);
        expectToolOk(await callTool(server!, "session_move", { directory: destinationViaAlias }));
        expect(permissionCalls).toHaveLength(0);
        expect(moveCalls).toHaveLength(1);
        expect(normalizePathKey(moveCalls[0].directory)).toBe(normalizePathKey(await canonicalizePathAsync(destinationViaAlias)));
        expect(moveCalls[0].delivery).toBe("queue");
      } finally {
        await host.dispose();
        removeDirLink(aliasWt);
      }
    });
  });

  test("worktree_remove canonicalizes each recorded worktree path once across refresh and match validation", async () => {
    await withTempDir("agy-worktree-remove-canonical-once-", async (root) => {
      const cwd = path.join(root, "cwd");
      const recorded = path.join(root, "recorded-wt");
      const other = path.join(root, "other-wt");
      for (const dir of [cwd, recorded, other]) fs.mkdirSync(dir, { recursive: true });
      let listCalls = 0;
      let refreshCalls = 0;
      const removed: string[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_canonical_once",
          worktree: {
            list: async () => { listCalls += 1; return listCalls === 1 ? [{ directory: other }] : [{ directory: recorded }, { directory: other }]; },
            refresh: async () => { refreshCalls += 1; },
            remove: async (input: { directory: string }) => { removed.push(input.directory); },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      const realpathSpy = spyOn(fs.realpath, "native");
      try {
        const server = await host.buildMcpServer("ses_canonical_once", cwd);
        expectToolOk(await callTool(server!, "worktree_remove", { directory: path.relative(cwd, recorded) }));
        expect(refreshCalls).toBe(1);
        expect(listCalls).toBe(3);
        expect(removed).toEqual([recorded]);
        const canonicalCalls = (target: string) => realpathSpy.mock.calls.filter(([p]) => normalizePathKey(String(p)) === normalizePathKey(target)).length;
        expect(canonicalCalls(recorded)).toBe(1);
        expect(canonicalCalls(other)).toBe(1);
        expect(canonicalCalls(cwd)).toBe(1);
      } finally {
        realpathSpy.mockRestore();
        await host.dispose();
      }
    });
  });

  test("worktree_remove coalesces concurrent refresh calls through refreshInFlight", async () => {
    await withTempDir("agy-wt-remove-coalesce-", async (root) => {
      const cwd = path.join(root, "cwd");
      const first = path.join(root, "wt-a");
      const second = path.join(root, "wt-b");
      for (const dir of [cwd, first, second]) fs.mkdirSync(dir, { recursive: true });
      let refreshCalls = 0;
      let refreshed = false;
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      const removed: string[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_coalesce",
          worktree: {
            list: async () => (refreshed ? [{ directory: first }, { directory: second }] : []),
            refresh: async () => { refreshCalls += 1; await refreshGate; refreshed = true; },
            remove: async (input: { directory: string }) => { removed.push(input.directory); },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_coalesce", cwd);
        const r1 = callTool(server!, "worktree_remove", { directory: first });
        const r2 = callTool(server!, "worktree_remove", { directory: second });
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(refreshCalls).toBe(1);
        releaseRefresh();
        const [res1, res2] = await Promise.all([r1, r2]);
        expectToolOk(res1);
        expectToolOk(res2);
        expect(refreshCalls).toBe(1);
        expect(removed.sort()).toEqual([first, second].sort());
      } finally {
        releaseRefresh();
        await host.dispose();
      }
    });
  });

  test("worktree responses redact secrets in object keys and guard __proto__ via scrubDeepValue", async () => {
    await withTempDir("agy-wt-scrub-keys-", async (root) => {
      const secretToken = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_scrub_keys",
          worktree: {
            list: async () => [{ name: `wt-${secretToken}`, directory: path.join(root, `dir-${secretToken}`) }],
            create: async () => ({ directory: path.join(root, `dir-${secretToken}`) }),
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_scrub_keys", root);
        const listText = expectToolOk(await callTool(server!, "worktree_list", {}));
        expect(listText).not.toContain(secretToken);
        expect(listText).toContain("[REDACTED]");
        const createText = expectToolOk(await callTool(server!, "worktree_create", {}));
        expect(createText).not.toContain(secretToken);
        expect(createText).toContain("[REDACTED]");
        const protoBefore = ({} as Record<string, unknown>).polluted;
        const payload = JSON.parse(`{"${secretToken}":"ok","__proto__":{"polluted":"${secretToken}"}}`);
        const scrubbedObj = JSON.stringify((await import("../src/security.mjs")).scrubDeepValue(payload));
        expect(scrubbedObj).not.toContain(secretToken);
        expect(scrubbedObj).toContain("[REDACTED]");
        expect(({} as Record<string, unknown>).polluted).toBe(protoBefore);
      } finally {
        await host.dispose();
      }
    });
  });

  test("canonicalizePathAsync uses fs.realpath.native when present and falls back to fs.promises.realpath", async () => {
    await withTempDir("agy-mcp-http-native-", async (root) => {
      const target = path.join(root, "real-dir");
      fs.mkdirSync(target, { recursive: true });
      const missing = path.join(target, "missing", "file.txt");
      const nativeSpy = spyOn(fs.realpath, "native");
      try {
        expect(await canonicalizePathAsync(missing)).toBe(canonicalizePath(missing));
        expect(nativeSpy.mock.calls.some(([p]) => normalizePathKey(String(p)) === normalizePathKey(target))).toBe(true);
      } finally {
        nativeSpy.mockRestore();
      }
      const originalNative = fs.realpath.native;
      const promisesSpy = spyOn(fs.promises, "realpath");
      try {
        Object.defineProperty(fs.realpath, "native", { value: undefined, configurable: true, writable: true });
        expect(await canonicalizePathAsync(missing)).toBe(canonicalizePath(missing));
        expect(promisesSpy.mock.calls.some(([p]) => normalizePathKey(String(p)) === normalizePathKey(target))).toBe(true);
      } finally {
        Object.defineProperty(fs.realpath, "native", { value: originalNative, configurable: true, writable: true });
        promisesSpy.mockRestore();
      }
    });
  });

  test("session_move fails closed for external destinations when permission.assert is unavailable", async () => {
    await withTempDir("agy-wt-move-no-perm-", async (root) => {
      const cwd = path.join(root, "cwd");
      const inside = path.join(cwd, "inside");
      const recorded = path.join(root, "recorded-wt");
      const external = path.join(root, "external");
      for (const dir of [inside, recorded, external]) fs.mkdirSync(dir, { recursive: true });
      for (const permission of [undefined, {}] as const) {
        const moveCalls: Array<{ sessionID: string; directory: string; delivery: string }> = [];
        const host = new WorktreeBridgeHost(
          {
            projectID: "proj_move_no_perm",
            worktree: { list: async () => [{ directory: recorded }] },
            session: { move: async (input: { sessionID: string; directory: string; delivery: string }) => { moveCalls.push(input); } },
            ...(permission ? { permission } : {}),
          } as unknown as OpenCodeWorktreeHostContext,
          () => "build",
        );
        try {
          const server = await host.buildMcpServer("ses_move_no_perm", cwd);
          expectToolOk(await callTool(server!, "session_move", { directory: inside }));
          expectToolOk(await callTool(server!, "session_move", { directory: recorded }));
          expectToolError(await callTool(server!, "session_move", { directory: external }), "unavailable");
          expect(moveCalls).toHaveLength(2);
        } finally {
          await host.dispose();
        }
      }
    });
  });

  test("notifications/cancelled settles an in-flight worktree_remove call promptly", async () => {
    await withTempDir("agy-wt-cancel-remove-", async (root) => {
      const workspaceRoot = path.join(root, "workspace");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(workspaceRoot);
      fs.mkdirSync(removable);
      let removeCalls = 0;
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve; });
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_cancel",
          worktree: { list: async () => [{ directory: removable }], remove: async () => { removeCalls += 1; await removeGate; } },
          permission: { assert: async () => {} },
        },
        () => "build",
      );
      let pending: Promise<Response> | undefined;
      try {
        const server = await host.buildMcpServer("ses_cancel_remove", workspaceRoot);
        const token = tokenOf(server!);
        const rpc = (body: unknown) => fetch(server!.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
        pending = rpc({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "worktree_remove", arguments: { directory: removable } } });
        const deadline = Date.now() + 2_000;
        while (removeCalls === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
        expect(removeCalls).toBe(1);
        const cancelRes = await rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77 } });
        expect(cancelRes.status).toBe(202);
        await cancelRes.text();
        const settled = await Promise.race([
          pending.then(async (res) => ({ status: res.status, body: await res.json() })),
          new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
        ]);
        expect(settled).not.toBe("timeout");
        if (settled === "timeout") return;
        expect(settled.body.result).toBeUndefined();
        expect(String(settled.body.error?.message ?? "")).toContain("cancelled");
      } finally {
        releaseRemove();
        if (pending) await pending.then((res) => res.body?.cancel()).catch(() => {});
        await host.dispose();
      }
    });
  });

  test("revoking the session during worktree_create path validation prevents worktree.create", async () => {
    await withTempDir("agy-wt-create-validate-revoke-", async (root) => {
      const cwd = path.join(root, "cwd");
      fs.mkdirSync(cwd);
      let createCalls = 0;
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        { projectID: "proj_create_validate_revoke", worktree: { create: async () => { createCalls += 1; return { directory: path.join(root, "created-wt") }; } }, permission: { assert: async () => {} } },
        () => "build",
      );
      const originalNative = fs.realpath.native;
      const originalRealpath = fs.promises.realpath.bind(fs.promises);
      const realpathSpy = spyOn(fs.promises, "realpath");
      try {
        Object.defineProperty(fs.realpath, "native", { value: undefined, configurable: true, writable: true });
        realpathSpy.mockImplementation((async (p: fs.PathLike) => { await host.revokeSession("ses_create_validate_revoke"); return originalRealpath(p); }) as never);
        const server = await host.buildMcpServer("ses_create_validate_revoke", cwd);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_create", arguments: { directory: path.join(root, "new-wt") } });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(createCalls).toBe(0);
      } finally {
        realpathSpy.mockRestore();
        Object.defineProperty(fs.realpath, "native", { value: originalNative, configurable: true, writable: true });
        await host.dispose();
      }
    });
  });

  test("revoking the session during worktree_create from stat prevents worktree.create", async () => {
    await withTempDir("agy-wt-create-stat-revoke-", async (root) => {
      const cwd = path.join(root, "cwd");
      const fromDir = path.join(root, "from-src");
      fs.mkdirSync(cwd);
      fs.mkdirSync(fromDir);
      let createCalls = 0;
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        { projectID: "proj_create_stat_revoke", worktree: { create: async () => { createCalls += 1; return { directory: path.join(root, "created-wt") }; } }, permission: { assert: async () => {} } },
        () => "build",
      );
      const realStat = fs.promises.stat.bind(fs.promises);
      const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
        return (async () => {
          if (normalizePathKey(String(p)) === normalizePathKey(fromDir)) await host.revokeSession("ses_create_stat_revoke");
          return realStat(p, opts);
        })();
      }) as typeof fs.promises.stat);
      try {
        const server = await host.buildMcpServer("ses_create_stat_revoke", cwd);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_create", arguments: { from: fromDir } });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(createCalls).toBe(0);
      } finally {
        statSpy.mockRestore();
        await host.dispose();
      }
    });
  });

  test("revoking the session during session_move workspace canonicalization prevents session.move", async () => {
    await withTempDir("agy-wt-move-canon-revoke-", async (root) => {
      const cwd = path.join(root, "cwd");
      const destination = path.join(cwd, "dest");
      fs.mkdirSync(destination, { recursive: true });
      let moveCalls = 0;
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_move_canon_revoke",
          worktree: { list: async () => [] },
          session: { move: async () => { moveCalls += 1; } },
          permission: { assert: async () => {} },
        },
        () => "build",
      );
      const originalNative = fs.realpath.native;
      const originalRealpath = fs.promises.realpath.bind(fs.promises);
      const realpathSpy = spyOn(fs.promises, "realpath");
      try {
        Object.defineProperty(fs.realpath, "native", { value: undefined, configurable: true, writable: true });
        realpathSpy.mockImplementation((async (p: fs.PathLike) => {
          if (normalizePathKey(String(p)) === normalizePathKey(cwd)) await host.revokeSession("ses_move_canon_revoke");
          return originalRealpath(p);
        }) as never);
        const server = await host.buildMcpServer("ses_move_canon_revoke", cwd);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "session_move", arguments: { directory: destination } });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(moveCalls).toBe(0);
      } finally {
        realpathSpy.mockRestore();
        Object.defineProperty(fs.realpath, "native", { value: originalNative, configurable: true, writable: true });
        await host.dispose();
      }
    });
  });
});
