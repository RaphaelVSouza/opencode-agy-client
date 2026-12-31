import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  GUI_PROVIDER_ID,
  buildMcpServerRows,
  buildModelQuotaBadges,
  computeComposerPillCapsule,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  type IconName,
} from "../src/gui-helpers.js";
import {
  buildMcpServerPickerItems,
  countSettingsOverrides,
  formatMcpServerDetail,
  formatQuotaBridgePortFieldStatus,
  formatQuotaBridgeTokenFieldStatus,
  normalizeGuiQuotaPillSetting,
  parseQuotaResponse,
  parseStatusResponse,
  removeMcpServerFromLists,
  toggleMcpServerAccess,
  type AgyBlockState,
  type QuotaEntryLike,
} from "../src/tui-helpers.js";
const SAMPLE_ENTRIES: readonly QuotaEntryLike[] = [
  {
    name: "gemini-3-pro",
    label: "Gemini 3 Pro",
    percentRemaining: 84.6,
    resetTimeIso: "2026-12-12T06:30:00.000Z",
  },
  {
    name: "claude-sonnet",
    label: "Claude / GPT",
    percentRemaining: 28,
    resetTimeIso: "2026-12-12T04:45:00.000Z",
  },
];

const NOW_MS = Date.parse("2026-12-12T04:15:00.000Z");

const BRAND_ICON = "opencode-agy-client:antigravity" as IconName;

type CapsuleInput = Parameters<typeof computeComposerPillCapsule>[0];
const capsuleBase: CapsuleInput = {
  providerID: GUI_PROVIDER_ID,
  modelID: "gemini-3-pro",
  entries: SAMPLE_ENTRIES,
  loading: false,
  hasError: false,
  nowMs: NOW_MS,
};
const capsuleFor = (overrides: Partial<CapsuleInput> = {}) => computeComposerPillCapsule({ ...capsuleBase, ...overrides });

type McpServer = Parameters<typeof buildMcpServerRows>[0][number];
const mcpServer = (name: string, type: McpServer["type"] = "local", extra: Partial<McpServer> = {}): McpServer => ({
  name,
  type,
  status: "connected",
  codeModeEligible: type === "local",
  forwardEligible: true,
  ...extra,
});
const quotaEntry = (name: string, label: string, percentRemaining: number, extra: Partial<QuotaEntryLike> = {}): QuotaEntryLike => ({
  name,
  label,
  percentRemaining,
  ...extra,
});
const modelRef = (modelId: string, providerId = "agy-client") => ({ providerId, modelId });
const quotaBadgeFor = (modelId: string, label: string, critical = false) => ({ providerId: "agy-client", modelId, label, critical });

describe("GUI pure helpers", () => {
  test("parseStatusResponse and parseQuotaResponse handle summary, markdown, block, and malformed payloads", () => {
    expect(
      parseStatusResponse({
        summary: "Bridge ready",
        markdown: "## Status\n- Ready",
        block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
      }),
    ).toEqual({
      summary: "Bridge ready",
      markdown: "## Status\n- Ready",
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
    });
    expect(parseStatusResponse({ summary: "Bridge ready" })).toEqual({ summary: "Bridge ready" });
    expect(parseStatusResponse({})).toEqual({ summary: "Antigravity did not return a status summary. Run /agy-status again or check the OpenCode server." });

    const parsed = parseQuotaResponse({
      text: "Fallback",
      entries: [
        SAMPLE_ENTRIES[0],
        { name: "bad", label: "Bad", percentRemaining: Number.NaN },
        null,
      ],
    });
    expect(parsed.text).toBe("Fallback");
    expect(parsed.entries).toEqual([
      SAMPLE_ENTRIES[0],
      { name: "bad", label: "Bad", percentRemaining: Number.NaN },
    ]);
  });

  test("computeComposerPillCapsule formats quota labels and escalates cooldown/ToS alerts over stale quota", () => {
    expect(capsuleFor({ providerID: "anthropic" })).toBeUndefined();

    const geminiCapsule = capsuleFor();
    expect(geminiCapsule).toBeDefined();
    expect(geminiCapsule!.label).toBe("AGY 85% · 2h15m");
    expect(geminiCapsule!.icon).toBe("status");
    expect(geminiCapsule!.tone).toBeUndefined();
    expect(geminiCapsule!.title).toBe("Antigravity");
    expect(geminiCapsule!.quotaBadge?.pctText).toBe(" 85%");
    expect(geminiCapsule!.sidebarAlert).toBeUndefined();
    expect(geminiCapsule!.activeBlock).toBeUndefined();

    // Cooldown alert overrides stale 85% green quota on the capsule
    const cooldownCapsule = capsuleFor({
      hasError: true,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS + 5 * 60_000,
        message: "Antigravity global cooldown active (5m remaining).",
      },
      alert: "Antigravity global cooldown active (5m remaining).",
    });
    expect(cooldownCapsule!.label).toBe("AGY paused · 5m");
    expect(cooldownCapsule!.tone).toBe("warning");
    expect(cooldownCapsule!.icon).toBe("warning");
    expect(cooldownCapsule!.quotaBadge).toMatchObject({ level: "warn", isAlert: true });
    expect(cooldownCapsule!.sidebarAlert).toEqual({
      level: "warn",
      text: "Antigravity global cooldown active (5m remaining).",
    });
    expect(cooldownCapsule!.activeBlock).toEqual({ kind: "cooldown", untilMs: NOW_MS + 5 * 60_000 });

    // ToS disable alert overrides stale 85% green quota with danger tone
    const tosCapsule = capsuleFor({
      hasError: true,
      block: {
        kind: "tos_disabled",
        message: "Antigravity access is disabled on this account for a Terms of Service violation.",
      },
    });
    expect(tosCapsule!.label).toBe("AGY disabled");
    expect(tosCapsule!.tone).toBe("danger");
    expect(tosCapsule!.icon).toBe("circle-exclamation");
    expect(tosCapsule!.quotaBadge).toMatchObject({ level: "low", isAlert: true });
    expect(tosCapsule!.sidebarAlert).toEqual({
      level: "low",
      text: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
    expect(tosCapsule!.activeBlock).toEqual({ kind: "tos_disabled" });

    // Alert text alone also takes priority over stale quota
    const alertCapsule = capsuleFor({ alert: "Antigravity global cooldown active." });
    expect(alertCapsule!.label).toBe("AGY paused");
    expect(alertCapsule!.tone).toBe("warning");
    expect(alertCapsule!.icon).toBe("warning");
    expect(alertCapsule!.activeBlock).toEqual({ kind: "cooldown" });

    const alertTosCapsule = capsuleFor({ alert: "Antigravity access is disabled for a Terms of Service violation." });
    expect(alertTosCapsule!.label).toBe("AGY disabled");
    expect(alertTosCapsule!.tone).toBe("danger");
    expect(alertTosCapsule!.icon).toBe("circle-exclamation");
    expect(alertTosCapsule!.activeBlock).toEqual({ kind: "tos_disabled" });

    // Expired cooldown does not mask quota
    const expiredCooldownCapsule = capsuleFor({
      block: { kind: "cooldown", untilMs: NOW_MS - 1_000, message: "Old cooldown" },
    });
    expect(expiredCooldownCapsule!.label).toBe("AGY 85% · 2h15m");
    expect(expiredCooldownCapsule!.tone).toBeUndefined();
    expect(expiredCooldownCapsule!.icon).toBe("status");
    expect(expiredCooldownCapsule!.sidebarAlert).toBeUndefined();
    expect(expiredCooldownCapsule!.activeBlock).toBeUndefined();

    const claudeCapsule = capsuleFor({ modelID: "claude-sonnet-4-5" });
    expect(claudeCapsule!.label).toBe("AGY 28% · 30m");
    expect(claudeCapsule!.tone).toBeUndefined();
    expect(claudeCapsule!.icon).toBe("status");

    const lowCapsule = capsuleFor({ entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }] });
    expect(lowCapsule!.label).toBe("AGY 10%");
    expect(lowCapsule!.tone).toBeUndefined();
    expect(lowCapsule!.icon).toBe("status");
    expect(lowCapsule).toEqual({
      label: "AGY 10%",
      icon: "status",
      title: "Antigravity",
      quotaBadge: { prefix: "AGY ", filled: "█", empty: "░░░░", pctText: " 10%", resetText: "", level: "low" },
    });
    const brandedCapsule = capsuleFor({ idleIcon: BRAND_ICON });
    expect(brandedCapsule).toEqual({
      label: "AGY 85% · 2h15m",
      icon: BRAND_ICON,
      title: "Antigravity",
      quotaBadge: { prefix: "AGY ", filled: "████", empty: "░", pctText: " 85%", resetText: " · 2h15m", level: "ok" },
    });

    const loadingCapsule = capsuleFor({ entries: [], loading: true });
    expect(loadingCapsule!.label).toBe("AGY …");
    expect(loadingCapsule!.icon).toBe("status");
    expect(loadingCapsule!.tone).toBeUndefined();

    const errorCapsule = capsuleFor({ entries: [], hasError: true });
    expect(errorCapsule!.label).toBe("AGY !");
    expect(errorCapsule!.tone).toBe("warning");
    expect(errorCapsule!.icon).toBe("warning");

    const idleCapsule = capsuleFor({ entries: [] });
    expect(idleCapsule!.label).toBe("AGY");
    expect(idleCapsule!.icon).toBe("status");
    expect(idleCapsule!.tone).toBeUndefined();
  });

  test("computeComposerPillCapsule honors idle icon and quotaPillMode across providers while keeping alert semantics", () => {
    const healthy = capsuleFor({ idleIcon: BRAND_ICON });
    expect(healthy!.icon).toBe(BRAND_ICON);
    expect(healthy!.tone).toBeUndefined();
    expect(healthy!.label).toBe("AGY 85% · 2h15m");

    const fallback = capsuleFor();
    expect(fallback!.icon).toBe("status");

    const loadingCapsule = capsuleFor({ entries: [], loading: true, idleIcon: BRAND_ICON });
    expect(loadingCapsule!.icon).toBe(BRAND_ICON);
    expect(loadingCapsule!.label).toBe("AGY …");

    const idleCapsule = capsuleFor({ entries: [], idleIcon: BRAND_ICON });
    expect(idleCapsule!.icon).toBe(BRAND_ICON);
    expect(idleCapsule!.label).toBe("AGY");

    const warnCapsule = capsuleFor({ modelID: "claude-sonnet-4-5", idleIcon: BRAND_ICON });
    expect(warnCapsule!.icon).toBe(BRAND_ICON);
    expect(warnCapsule!.tone).toBeUndefined();
    expect(warnCapsule!.label).toBe("AGY 28% · 30m");

    const lowCapsule = capsuleFor({ entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }], idleIcon: BRAND_ICON });
    expect(lowCapsule!.icon).toBe(BRAND_ICON);
    expect(lowCapsule!.tone).toBeUndefined();
    expect(lowCapsule!.label).toBe("AGY 10%");

    const errorCapsule = capsuleFor({ entries: [], hasError: true, idleIcon: BRAND_ICON });
    expect(errorCapsule!.icon).toBe("warning");
    expect(errorCapsule!.tone).toBe("warning");

    const normalizeCases = [
      ["always", "always"],
      ["off", "off"],
      [false, "off"],
      [true, "auto"],
      ["auto", "auto"],
      [undefined, "auto"],
    ] as const;
    for (const [input, expected] of normalizeCases) expect(normalizeGuiQuotaPillSetting(input)).toBe(expected);

    const mixedEntries: readonly QuotaEntryLike[] = [
      { name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 84 },
      { name: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", percentRemaining: 32 },
    ];

    expect(capsuleFor({ quotaPillMode: "off", entries: mixedEntries })).toBeUndefined();
    expect(capsuleFor({ providerID: "google-ai-plan", quotaPillMode: "off", entries: mixedEntries })).toBeUndefined();

    // In "always" mode on a non-AGY provider, modelID is ignored so the lowest AGY bucket wins.
    const alwaysNonAgy = capsuleFor({ providerID: "google-ai-plan", quotaPillMode: "always", entries: mixedEntries });
    expect(alwaysNonAgy?.label).toBe("AGY 32%");
    expect(alwaysNonAgy?.title).toBe("Antigravity");

    // In "always" mode on a non-AGY provider, active block state still takes precedence.
    const alwaysBlocked = capsuleFor({
      providerID: "google-ai-plan",
      quotaPillMode: "always",
      entries: mixedEntries,
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active." },
    });
    expect(alwaysBlocked?.label).toBe("AGY paused · 1m");
    expect(alwaysBlocked?.tone).toBe("warning");

    // In "always" mode on agy-client, model-specific matching still applies.
    const alwaysAgy = capsuleFor({ quotaPillMode: "always", entries: mixedEntries });
    expect(alwaysAgy?.label).toBe("AGY 84%");
  });

  test("countSettingsOverrides counts each persisted override once across all settings", () => {
    expect(countSettingsOverrides(undefined)).toBe(0);
    expect(countSettingsOverrides({})).toBe(0);
    expect(
      countSettingsOverrides({
        tui: { quotaIndicator: false, sidebar: true },
        gui: { quotaPill: "off" },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["fs"] },
        skills: false,
        quotaBridge: { enabled: true, hasTokenOverride: true },
        authMethod: "oauth-personal",
        mcpForward: { enabled: true, deny: ["blocked"] },
      }),
    ).toBe(12);
  });

  test("buildMcpServerRows handles available, ineligible, and orphaned configured servers", () => {
    const available = [
      mcpServer("docs"),
      mcpServer("remote-api", "remote"),
      mcpServer("excluded", "local", { status: "disabled", disabled: true, codemode: false, codeModeEligible: false, forwardEligible: false }),
    ];

    const codeRows = buildMcpServerRows(available, ["docs", "stale-server"], ["excluded"], "codeMode");
    expect(codeRows).toEqual([
      { name: "docs", enabled: true, available: true, eligible: true, description: "local · connected" },
      { name: "remote-api", enabled: false, available: true, eligible: false, description: "remote · connected · cannot run in Code Mode" },
      { name: "excluded", enabled: false, available: true, eligible: false, description: "local · disabled · disabled in OpenCode config · turned off for Code Mode in OpenCode settings" },
      { name: "stale-server", enabled: false, available: false, eligible: false, description: "Not in OpenCode MCP settings (click to remove)" },
    ]);
    expect(codeRows.every((row) => !("mode" in row))).toBe(true);

    const fwdRows = buildMcpServerRows(available, ["remote-api"], ["old-deny"], "mcpForward");
    expect(fwdRows.find((r) => r.name === "remote-api")).toMatchObject({ enabled: true, available: true, eligible: true });
    expect(fwdRows.find((r) => r.name === "old-deny")).toMatchObject({ enabled: false, available: false, eligible: false });

    // Deny wins over allow, and normal Code Mode (empty allow) enables every eligible server.
    expect(buildMcpServerRows(available, ["docs"], ["docs"], "codeMode").find((r) => r.name === "docs")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, [], [], "codeMode").find((r) => r.name === "docs")?.enabled).toBe(true);
    expect(buildMcpServerRows(available, [], [], "codeMode").find((r) => r.name === "remote-api")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, [], [], "mcpForward").find((r) => r.name === "docs")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, ["docs"], [], "codeMode").find((r) => r.name === "remote-api")?.description).toBe(
      "remote · connected · cannot run in Code Mode",
    );
  });

  test("toggleMcpServerAccess and removeMcpServerFromLists cover normal, explicit, opt-in, deny-wins, and stale cases", () => {
    // Code Mode normal mode (empty allow): turning on stays implicit, turning off writes a deny.
    expect(toggleMcpServerAccess([], [], "docs", true, "codeMode")).toEqual({ allow: [], deny: [] });
    expect(toggleMcpServerAccess([], [], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    expect(toggleMcpServerAccess([], ["docs"], "docs", true, "codeMode")).toEqual({ allow: [], deny: [] });
    // Code Mode explicit allowlist mode: turning on writes an allow and clears any deny.
    expect(toggleMcpServerAccess(["docs"], ["remote-api"], "remote-api", true, "codeMode")).toEqual({ allow: ["docs", "remote-api"], deny: [] });
    expect(toggleMcpServerAccess(["docs"], [], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    // MCP Forwarding opt-in mode: turning on writes an allow, turning off only removes it.
    expect(toggleMcpServerAccess([], [], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: [] });
    expect(toggleMcpServerAccess(["docs"], [], "docs", false, "mcpForward")).toEqual({ allow: [], deny: [] });
    expect(toggleMcpServerAccess([], ["other"], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: ["other"] });
    // Deny wins while both lists contain the server; toggling off resolves to deny only.
    expect(toggleMcpServerAccess(["docs"], ["docs"], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    expect(toggleMcpServerAccess(["docs"], ["docs"], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: [] });
    // Stale removal drops the name from both lists and trims/dedupes the remainder.
    expect(removeMcpServerFromLists(["docs", "stale-server"], ["stale-server", "blocked"], "stale-server")).toEqual({ allow: ["docs"], deny: ["blocked"] });
    expect(removeMcpServerFromLists([" a ", "a", "b"], ["b"], "b")).toEqual({ allow: ["a"], deny: [] });
    expect(toggleMcpServerAccess([" a ", "a"], [], "  ", true, "mcpForward")).toEqual({ allow: ["a"], deny: [] });
  });

  test("GUI quota bridge descriptions render each source state exactly", () => {
    const cases: Array<[string, () => string]> = [
      ["Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN (env1…9999). Remove that variable to edit it here.", () => formatQuotaBridgeTokenDescription({ configured: true, source: "env", readOnly: true, masked: "env1…9999" })],
      ["Using a saved token (abcd…wxyz). Enter 32+ characters to replace it, or click Clear.", () => formatQuotaBridgeTokenDescription({ configured: true, source: "storage", readOnly: false, masked: "abcd…wxyz" })],
      ["Using a temporary session token. Enter 32+ characters to set a fixed token.", () => formatQuotaBridgeTokenDescription({ configured: false, source: "none", readOnly: false })],
      ["Using an automatic localhost port. Enter 1 to 65535 to set a fixed port.", () => formatQuotaBridgePortDescription({ port: 0, source: "default", readOnly: false })],
      ["Using fixed localhost port 47921. Enter 1 to 65535 to change it, or save an empty box for an automatic port.", () => formatQuotaBridgePortDescription({ port: 47921, source: "storage", readOnly: false })],
      ["Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_PORT (47922). Remove that variable to edit it here.", () => formatQuotaBridgePortDescription({ port: 47922, source: "env", readOnly: true })],
    ];
    for (const [expected, render] of cases) expect(render()).toBe(expected);
  });

  test("buildModelQuotaBadges maps agy-client models through the quota-badge heuristic", () => {
    const models = [modelRef("gemini-3-pro"), modelRef("claude-sonnet-4-5"), modelRef("gpt-5", "opencode"), modelRef("")];

    expect(buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([
      quotaBadgeFor("gemini-3-pro", "85% · 2h15m"),
      quotaBadgeFor("claude-sonnet-4-5", "28% · 30m"),
    ]);

    expect(
      buildModelQuotaBadges([modelRef("gemini-3-pro")], [quotaEntry("gemini", "Gemini", 10)], undefined, NOW_MS),
    ).toEqual([quotaBadgeFor("gemini-3-pro", "10%", true)]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "tos_disabled", message: "Disabled." }, NOW_MS),
    ).toEqual([quotaBadgeFor("gemini-3-pro", "disabled", true), quotaBadgeFor("claude-sonnet-4-5", "disabled", true)]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS + 5 * 60_000 }, NOW_MS),
    ).toEqual([quotaBadgeFor("gemini-3-pro", "paused · 5m", true), quotaBadgeFor("claude-sonnet-4-5", "paused · 5m", true)]);

    // Expired cooldown falls back to quota labels.
    expect(buildModelQuotaBadges(models.slice(0, 1), SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS - 1_000 }, NOW_MS)).toEqual([
      quotaBadgeFor("gemini-3-pro", "85% · 2h15m"),
    ]);

    // Block info alone still produces badges with no quota entries.
    expect(buildModelQuotaBadges(models.slice(0, 1), [], { kind: "tos_disabled" }, NOW_MS)).toEqual([
      quotaBadgeFor("gemini-3-pro", "disabled", true),
    ]);

    expect(buildModelQuotaBadges(models, [], undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges([], SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(undefined, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(null, null, undefined, NOW_MS)).toEqual([]);
    for (const b of buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)) {
      expect("left" in b).toBe(false);
    }
  });

  test("buildModelQuotaBadges matches the per-class lowest quota entry with claude/gpt precedence and fallbacks", () => {
    const classEntries: QuotaEntryLike[] = [
      quotaEntry("gemini-main", "Gemini Main", 80),
      quotaEntry("gemini-alt", "Gemini Alt", 60),
      quotaEntry("claude-main", "Claude Main", 28),
      quotaEntry("gpt-main", "GPT Main", 10),
      quotaEntry("other-main", "Other Main", 50),
    ];
    const classModels = [
      modelRef("gemini-3-pro"),
      modelRef("claude-sonnet-4-5"),
      modelRef("gpt-5-agy"),
      modelRef("agy-orchestrator"),
      modelRef("unknown-model"),
      modelRef("gemini-gpt-hybrid"),
    ];

    expect(buildModelQuotaBadges(classModels, classEntries, undefined, NOW_MS)).toEqual([
      quotaBadgeFor("gemini-3-pro", "60%"),
      quotaBadgeFor("claude-sonnet-4-5", "10%", true),
      quotaBadgeFor("gpt-5-agy", "10%", true),
      quotaBadgeFor("agy-orchestrator", "60%"),
      quotaBadgeFor("unknown-model", "10%", true),
      quotaBadgeFor("gemini-gpt-hybrid", "10%", true),
    ]);

    // A class filter with no matching entries falls back to the overall lowest entry.
    expect(
      buildModelQuotaBadges(
        [modelRef("claude-sonnet-4-5")],
        [quotaEntry("gemini-main", "Gemini Main", 80), quotaEntry("gemini-alt", "Gemini Alt", 60)],
        undefined,
        NOW_MS,
      ),
    ).toEqual([quotaBadgeFor("claude-sonnet-4-5", "60%")]);

    // Ties keep the first lowest entry, and non-finite percents are ignored.
    expect(
      buildModelQuotaBadges(
        [modelRef("gemini-3-pro")],
        [
          quotaEntry("gemini-bad", "Gemini Bad", Number.NaN),
          quotaEntry("gemini-first", "Gemini First", 60, { resetTimeIso: new Date(NOW_MS + 30 * 60_000).toISOString() }),
          quotaEntry("gemini-second", "Gemini Second", 60, { resetTimeIso: new Date(NOW_MS + 2 * 60 * 60_000).toISOString() }),
        ],
        undefined,
        NOW_MS,
      ),
    ).toEqual([quotaBadgeFor("gemini-3-pro", "60% · 30m")]);

    // An active block from alert text overrides every model class.
    expect(buildModelQuotaBadges(classModels.slice(0, 2), classEntries, { alert: "Antigravity cooldown active." }, NOW_MS)).toEqual([
      quotaBadgeFor("gemini-3-pro", "paused", true),
      quotaBadgeFor("claude-sonnet-4-5", "paused", true),
    ]);
  });

  test("computeComposerPillCapsule includeAlert=false keeps capsule parity and omits only sidebarAlert", () => {
    const input = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      alert: "Antigravity cooldown active.",
      nowMs: NOW_MS,
    };
    const full = computeComposerPillCapsule(input, NOW_MS);
    const capsuleOnly = computeComposerPillCapsule(input, NOW_MS, { includeAlert: false });
    expect(full?.sidebarAlert).toBeDefined();
    expect(capsuleOnly?.sidebarAlert).toBeUndefined();
    const { sidebarAlert: _sidebarAlert, ...fullRest } = full!;
    expect(capsuleOnly).toEqual(fullRest);
    expect(computeComposerPillCapsule(input, NOW_MS, { includeAlert: true })).toEqual(full);
  });
});

// --- PBT: computeComposerPillCapsule and buildModelQuotaBadges ---

const pbtGuiPercentGen = gen.oneOf(
  gen.int({ min: -20, max: 120 }),
  gen.constantFrom(0, 15, 16, 35, 36, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

const makeGuiEntryGen = (percentGen: () => typeof pbtGuiPercentGen) =>
  gen
    .tuple(
      gen.constantFrom("gemini-main", "claude-main", "gpt-main", "other-main", ""),
      gen.constantFrom("Gemini Main", "Claude Main", "GPT Main", "Other Main", "   "),
      percentGen(),
      gen.oneOf(
        gen.constant(undefined),
        gen.constant("not-a-date"),
        gen.int({ min: -120, max: 600 }).map((mins) => new Date(NOW_MS + mins * 60_000).toISOString()),
      ),
    )
    .map(
      ([name, label, percentRemaining, resetTimeIso]): QuotaEntryLike => ({
        name,
        label,
        percentRemaining,
        ...(resetTimeIso !== undefined ? { resetTimeIso } : {}),
      }),
    );

const pbtGuiEntryGen = makeGuiEntryGen(() => pbtGuiPercentGen);

const pbtGuiBlockKindGen = gen.constantFrom("none", "cooldownFuture", "cooldownPast", "tos");

const pbtGuiBlockFromKind = (kind: "none" | "cooldownFuture" | "cooldownPast" | "tos"): AgyBlockState => {
  if (kind === "cooldownFuture") return { kind: "cooldown", untilMs: NOW_MS + 5 * 60_000, message: "Antigravity cooldown active." };
  if (kind === "cooldownPast") return { kind: "cooldown", untilMs: NOW_MS - 1_000, message: "Antigravity cooldown active." };
  if (kind === "tos") return { kind: "tos_disabled", message: "Account disabled for a Terms of Service violation." };
  return { kind: "none" };
};

propTest(
  "computeComposerPillCapsule never throws on arbitrary entries/blocks and honors off/auto gating",
  property(
    gen.record({
      providerID: gen.constantFrom(undefined, GUI_PROVIDER_ID, "anthropic", ""),
      modelID: gen.constantFrom(undefined, "gemini-3-pro", "claude-sonnet-4-5", "other-model"),
      quotaPillMode: gen.constantFrom(undefined, "auto", "always", "off", false),
      entries: gen.array(pbtGuiEntryGen, { minLength: 0, maxLength: 5 }),
      loading: gen.bool(),
      hasError: gen.bool(),
      block: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen.map(pbtGuiBlockFromKind)),
      alert: gen.constantFrom(undefined, "", "Antigravity cooldown active.", "Account disabled for a Terms of Service violation."),
    }),
    (input) => {
      const capsule = computeComposerPillCapsule({ ...input, nowMs: NOW_MS }, NOW_MS);
      const mode = input.quotaPillMode === "always" ? "always" : input.quotaPillMode === "off" || input.quotaPillMode === false ? "off" : "auto";
      if (mode === "off" || (mode === "auto" && input.providerID !== GUI_PROVIDER_ID)) {
        expect(capsule).toBeUndefined();
        return;
      }
      expect(capsule).toBeDefined();
      expect(typeof capsule!.label).toBe("string");
      expect(capsule!.label.length).toBeGreaterThan(0);
      expect(capsule!.label).not.toContain("NaN");
      expect(capsule!.label).not.toContain("Infinity");
      expect(capsule!.title).toBe("Antigravity");
      expect(typeof capsule!.icon).toBe("string");
      expect(capsule!.icon.length).toBeGreaterThan(0);
      if (capsule!.tone !== undefined) {
        expect(["success", "warning", "danger", "accent"]).toContain(capsule!.tone);
      }
    },
  ).example([
    {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      quotaPillMode: "auto",
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: Number.NaN }],
      loading: false,
      hasError: false,
      block: undefined,
      alert: undefined,
    },
  ]),
);

propTest(
  "computeComposerPillCapsule prioritizes ToS over cooldown over quota level (low > warn > ok)",
  property(
    gen.record({
      blockKind: pbtGuiBlockKindGen,
      percent: gen.int({ min: -10, max: 110 }),
    }),
    ({ blockKind, percent }) => {
      const capsule = computeComposerPillCapsule(
        {
          providerID: GUI_PROVIDER_ID,
          modelID: "gemini-3-pro",
          entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: percent }],
          loading: false,
          hasError: false,
          block: pbtGuiBlockFromKind(blockKind),
          nowMs: NOW_MS,
        },
        NOW_MS,
      );
      expect(capsule).toBeDefined();
      const rounded = Math.round(Math.min(100, Math.max(0, percent)));
      if (blockKind === "tos") {
        expect(capsule!.label).toBe("AGY disabled");
        expect(capsule!.tone).toBe("danger");
        expect(capsule!.icon).toBe("circle-exclamation");
        expect(capsule!.quotaBadge).toMatchObject({ level: "low", isAlert: true });
        expect(capsule!.activeBlock?.kind).toBe("tos_disabled");
      } else if (blockKind === "cooldownFuture") {
        expect(capsule!.label.startsWith("AGY paused")).toBe(true);
        expect(capsule!.tone).toBe("warning");
        expect(capsule!.icon).toBe("warning");
        expect(capsule!.quotaBadge).toMatchObject({ level: "warn", isAlert: true });
        expect(capsule!.activeBlock?.kind).toBe("cooldown");
      } else {
        expect(capsule!.activeBlock).toBeUndefined();
        expect(capsule!.quotaBadge).toBeDefined();
        expect(capsule!.quotaBadge!.pctText).toBe(` ${rounded}%`);
        expect(capsule!.label).toContain(`${rounded}%`);
        const expectedLevel = rounded <= 15 ? "low" : rounded <= 35 ? "warn" : "ok";
        expect(capsule!.quotaBadge!.level).toBe(expectedLevel);
        expect(capsule!.tone).toBeUndefined();
      }
    },
  ).example([{ blockKind: "tos", percent: 90 }]).example([{ blockKind: "cooldownFuture", percent: 90 }]).example([{ blockKind: "none", percent: 10 }]),
);

const pbtGuiFiniteEntryGen = makeGuiEntryGen(() => gen.int({ min: -20, max: 120 }));

const pbtGuiModelGen = gen
  .tuple(
    gen.constantFrom(GUI_PROVIDER_ID, GUI_PROVIDER_ID, "anthropic", ""),
    gen.constantFrom("gemini-3-pro", "claude-sonnet-4-5", "gpt-5", "agy-orchestrator", "unknown-model", ""),
  )
  .map(([providerId, modelId]) => ({ providerId, modelId }));

propTest(
  "buildModelQuotaBadges never throws, preserves eligible model order, and prioritizes ToS > cooldown > low > warn > ok",
  property(
    gen.record({
      models: gen.array(pbtGuiModelGen, { minLength: 0, maxLength: 5 }),
      entries: gen.array(pbtGuiFiniteEntryGen, { minLength: 0, maxLength: 5 }),
      blockKind: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen),
    }),
    ({ models, entries, blockKind }) => {
      const block = blockKind === undefined ? undefined : pbtGuiBlockFromKind(blockKind);
      const badges = buildModelQuotaBadges(models, entries, block, NOW_MS);
      const eligible = models.filter((m) => m.providerId === GUI_PROVIDER_ID && m.modelId !== "");
      const finiteEntries = entries;
      expect(Array.isArray(badges)).toBe(true);
      if (blockKind === "tos" || blockKind === "cooldownFuture") {
        expect(badges.map((b) => b.modelId)).toEqual(eligible.map((m) => m.modelId));
        for (const badge of badges) {
          expect(badge.providerId).toBe(GUI_PROVIDER_ID);
          expect(badge.critical).toBe(true);
          if (blockKind === "tos") expect(badge.label).toBe("disabled");
          else expect(badge.label.startsWith("paused")).toBe(true);
        }
      } else if (finiteEntries.length === 0) {
        expect(badges).toEqual([]);
      } else {
        expect(badges.map((b) => b.modelId)).toEqual(eligible.map((m) => m.modelId));
        for (const badge of badges) {
          expect(badge.providerId).toBe(GUI_PROVIDER_ID);
          const match = /^(\d{1,3})%/.exec(badge.label);
          expect(match).not.toBeNull();
          const pct = Number(match![1]);
          expect(pct).toBeGreaterThanOrEqual(0);
          expect(pct).toBeLessThanOrEqual(100);
          expect(badge.critical).toBe(pct <= 15);
          expect(badge.label).not.toContain("NaN");
          expect(badge.label).not.toContain("Infinity");
        }
      }
    },
  ).example([
    {
      models: [{ providerId: GUI_PROVIDER_ID, modelId: "gemini-3-pro" }],
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: 90 }],
      blockKind: "tos",
    },
  ]),
);

propTest(
  "buildModelQuotaBadges never throws on arbitrary (including non-finite) entries and returns an ordered eligible subsequence",
  property(
    gen.record({
      models: gen.array(pbtGuiModelGen, { minLength: 0, maxLength: 5 }),
      entries: gen.array(pbtGuiEntryGen, { minLength: 0, maxLength: 5 }),
      blockKind: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen),
    }),
    ({ models, entries, blockKind }) => {
      const block = blockKind === undefined ? undefined : pbtGuiBlockFromKind(blockKind);
      const badges = buildModelQuotaBadges(models, entries, block, NOW_MS);
      expect(Array.isArray(badges)).toBe(true);
      const eligibleIds = models.filter((m) => m.providerId === GUI_PROVIDER_ID && m.modelId !== "").map((m) => m.modelId);
      let start = 0;
      for (const badge of badges) {
        expect(badge.providerId).toBe(GUI_PROVIDER_ID);
        expect(typeof badge.label).toBe("string");
        expect(badge.label.length).toBeGreaterThan(0);
        expect(badge.label).not.toContain("NaN");
        expect(badge.label).not.toContain("Infinity");
        expect(typeof badge.critical).toBe("boolean");
        const idx = eligibleIds.indexOf(badge.modelId, start);
        expect(idx).toBeGreaterThanOrEqual(start);
        start = idx + 1;
      }
    },
  ).example([
    {
      models: [{ providerId: GUI_PROVIDER_ID, modelId: "gemini-3-pro" }],
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: Number.NaN }],
      blockKind: undefined,
    },
  ]),
);

describe("GUI/TUI MCP detail parity", () => {
  test("capsules never expose dead quotaDetail and share MCP and quota-bridge row mappers with TUI", () => {
    const capsule = capsuleFor();
    expect(capsule).toBeDefined();
    expect("quotaDetail" in capsule!).toBe(false);

    const servers = [mcpServer("docs"), mcpServer("api", "remote")];
    for (const scope of ["codeMode", "mcpForward"] as const) {
      const guiRows = buildMcpServerRows(servers, ["docs", "ghost"], [], scope);
      const pickerItems = buildMcpServerPickerItems(servers, ["docs", "ghost"], [], scope);
      expect(guiRows.map((r) => [r.name, r.enabled, r.eligible, r.available])).toEqual(
        pickerItems.map((p) => [p.name, p.enabled, p.eligible, !p.stale]),
      );
      for (const row of guiRows) {
        const item = pickerItems.find((p) => p.name === row.name)!;
        expect(row.description).toBe(row.available ? item.detail : "Not in OpenCode MCP settings (click to remove)");
      }
    }

    const tokenInfo = { configured: true, source: "storage" as const, readOnly: false, masked: "abcd…wxyz" };
    expect(formatQuotaBridgeTokenDescription(tokenInfo)).not.toBe(formatQuotaBridgeTokenFieldStatus(tokenInfo, "tui").description);
    expect(formatQuotaBridgeTokenDescription(tokenInfo)).toContain("abcd…wxyz");
    const portInfo = { port: 47921, source: "storage" as const, readOnly: false };
    expect(formatQuotaBridgePortDescription(portInfo)).toContain("47921");
    expect(formatQuotaBridgePortFieldStatus(portInfo, "tui").canEdit).toBe(true);
  });

  test("buildMcpServerRows delegates descriptions to formatMcpServerDetail", () => {
    const servers = [
      mcpServer("docs"),
      mcpServer("remote", "remote"),
      mcpServer("off", "local", { status: "disabled", disabled: true, codemode: false, codeModeEligible: false, forwardEligible: false }),
    ];
    for (const scope of ["codeMode", "mcpForward"] as const) {
      const allow = ["docs"];
      const rows = buildMcpServerRows(servers, allow, [], scope);
      for (const s of servers) {
        const expected = formatMcpServerDetail(s, scope, allow.length > 0, allow.includes(s.name), false);
        expect(rows.find((r) => r.name === s.name)?.description).toBe(expected);
      }
    }
  });
});
