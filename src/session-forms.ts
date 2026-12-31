import type { AcpElicitationRequestParams, AcpPermissionRequestParams } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";

export interface ResolvedQuestionItem { readonly question: string; readonly answers: readonly string[]; }
interface FoldedOtherMeta { readonly otherKey: string; readonly optionValues: ReadonlySet<string>; readonly multi: boolean; }

const FORM_ALLOWED_STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function extractSchemaOptions(schema: Record<string, unknown> | undefined) {
  if (!schema || typeof schema !== "object") return [];
  const rawChoices = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (rawChoices) {
    return rawChoices.flatMap((c: any) => {
      if (!c || typeof c !== "object" || c.const === undefined || c.const === null) return [];
      const value = String(c.const), description = nonEmptyStr(c.description);
      return [{ value, label: nonEmptyStr(c.title) ?? value, ...(description ? { description } : {}) }];
    });
  }
  return Array.isArray(schema.enum) ? schema.enum.filter((v) => v !== undefined && v !== null).map((v) => ({ value: String(v), label: String(v) })) : [];
}

const copyTyped = (src: Record<string, any>, dest: Record<string, unknown>, keys: readonly string[], kind: "number" | "string" | "boolean") => {
  for (const k of keys) if (typeof src[k] === kind) dest[k] = src[k];
};

/** Maps an ACP `elicitation/create` request into OpenCode `Form.CreatePayload` fields and companion `_other` folding metadata. */
export function mapElicitationToOpenCodeForm(params: AcpElicitationRequestParams): {
  readonly title: string; readonly fields: any[]; readonly foldedOtherKeys: Map<string, FoldedOtherMeta>;
} {
  const title = nonEmptyStr(params.message) ?? "Antigravity Question";
  const schema = params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : {};
  const rawProps = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties) ? (schema.properties as Record<string, any>) : {};
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const propKeys = Object.keys(rawProps), foldedOtherKeys = new Map<string, FoldedOtherMeta>(), skipped = new Set<string>();
  const optionsCache = new Map<object, ReturnType<typeof extractSchemaOptions>>();
  const optionsFor = (s: Record<string, unknown>) => {
    let cached = optionsCache.get(s);
    if (!cached) { cached = extractSchemaOptions(s); optionsCache.set(s, cached); }
    return cached;
  };

  for (const key of propKeys) {
    const prop = rawProps[key], otherKey = `${key}_other`, other = rawProps[otherKey];
    if (!prop || typeof prop !== "object" || !other || typeof other !== "object" || other.type !== "string") continue;
    const multi = prop.type === "array" && prop.items && typeof prop.items === "object";
    const opts = multi ? optionsFor(prop.items) : prop.type === "string" ? optionsFor(prop) : [];
    if (opts.length > 0) {
      foldedOtherKeys.set(key, { otherKey, optionValues: new Set(opts.map((o) => o.value)), multi });
      skipped.add(otherKey);
    }
  }

  const fields: any[] = [];
  for (const key of propKeys) {
    if (skipped.has(key)) continue;
    const prop = rawProps[key];
    if (!prop || typeof prop !== "object") continue;
    const desc = nonEmptyStr(prop.description);
    const base: Record<string, unknown> = { key, title: nonEmptyStr(prop.title) ?? key, ...(desc ? { description: desc } : {}), ...(required.has(key) ? { required: true } : {}) };
    if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const options = optionsFor(prop.items);
      if (options.length > 0) {
        const f: Record<string, unknown> = { ...base, type: "multiselect", options, ...(foldedOtherKeys.has(key) ? { custom: true } : {}), ...(Array.isArray(prop.default) ? { default: prop.default.map(String) } : {}) };
        copyTyped(prop, f, ["minItems", "maxItems"], "number");
        fields.push(f);
        continue;
      }
    }
    if (prop.type === "boolean" || prop.type === "integer" || prop.type === "number") {
      const f: Record<string, unknown> = { ...base, type: prop.type };
      copyTyped(prop, f, prop.type === "boolean" ? ["default"] : ["minimum", "maximum", "default"], prop.type === "boolean" ? "boolean" : "number");
      fields.push(f);
      continue;
    }
    const options = optionsFor(prop), f: Record<string, unknown> = { ...base, type: "string" };
    if (options.length > 0) {
      f.options = options;
      if (foldedOtherKeys.has(key)) f.custom = true;
    } else {
      if (typeof prop.format === "string" && FORM_ALLOWED_STRING_FORMATS.has(prop.format)) f.format = prop.format;
      copyTyped(prop, f, ["minLength", "maxLength"], "number");
      copyTyped(prop, f, ["pattern", "placeholder"], "string");
    }
    copyTyped(prop, f, ["default"], "string");
    fields.push(f);
  }
  if (fields.length === 0) fields.push({ key: "response", type: "string", title });
  return { title, fields, foldedOtherKeys };
}

/** Maps an OpenCode form answer back into ACP elicitation schema keys (splitting custom values into `*_other`). */
export function mapFormAnswerToElicitationContent(answer: Record<string, unknown>, foldedOtherKeys: ReadonlyMap<string, FoldedOtherMeta>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(answer ?? {})) {
    const fold = foldedOtherKeys.get(key);
    if (!fold) { out[key] = val; continue; }
    if (fold.multi && Array.isArray(val)) {
      const strs = val.map(String), known = strs.filter((s) => fold.optionValues.has(s)), custom = strs.filter((s) => !fold.optionValues.has(s) && s.trim());
      if (known.length > 0) out[key] = known;
      if (custom.length > 0) out[fold.otherKey] = custom.join(", ");
    } else if (typeof val === "string") {
      if (fold.optionValues.has(val)) out[key] = val;
      else if (val.trim()) out[fold.otherKey] = val;
    } else if (val !== undefined) out[key] = val;
  }
  return out;
}

export function extractRawQuestionTexts(raw: unknown): string[] | undefined {
  const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(list)) return undefined;
  const out = list.map((item: any) => nonEmptyStr(item?.question)).filter((q): q is string => Boolean(q));
  return out.length > 0 ? out : undefined;
}

/** Extracts displayable question/answer entries from OpenCode form fields and raw form answers. */
export function extractQuestionAnswersFromForm(fields: readonly any[], answer: Record<string, unknown>): ResolvedQuestionItem[] {
  const items: ResolvedQuestionItem[] = [];
  for (const field of fields) {
    const key = typeof field?.key === "string" ? field.key : "";
    if (!key) continue;
    const opts: readonly any[] | undefined = Array.isArray(field.options) ? field.options : undefined;
    const labels = opts?.length ? new Map(opts.filter((opt) => typeof opt?.value === "string").map((opt): [string, string] => [opt.value, nonEmptyStr(opt.label) ?? opt.value])) : undefined;
    const raw = answer?.[key], label = (s: string) => labels?.get(s) ?? s;
    const answers = Array.isArray(raw)
      ? raw.map((v) => String(v).trim()).filter(Boolean).map(label)
      : typeof raw === "string" && raw.trim() ? [label(raw.trim())]
        : typeof raw === "boolean" || typeof raw === "number" ? [String(raw)] : [];
    items.push({ question: nonEmptyStr(field.title) ?? key, answers });
  }
  return items;
}

const cleanOneLine = (s: string) => scrubSecrets(s).replace(/\s+/g, " ").trim();
const formatPairs = (items: readonly ResolvedQuestionItem[]) =>
  items.map((item) => [cleanOneLine(item.question), item.answers.length > 0 ? cleanOneLine(item.answers.join(", ")) : "Unanswered"] as const);
const renderQuestionToolOutput = (pairs: ReadonlyArray<readonly [string, string]>) => `User has answered your questions: ${pairs.map(([q, a]) => `"${q}"="${a}"`).join(", ")}.`;
const renderQuestionAnswersMarkdown = (pairs: ReadonlyArray<readonly [string, string]>) => pairs.length === 0 ? "" : pairs.map(([q, a]) => `> ${q}  \n> **${a.replace(/\*/g, "\\*")}**`).join("\n>\n");
export const formatQuestionToolOutput = (items: readonly ResolvedQuestionItem[]): string => renderQuestionToolOutput(formatPairs(items));
export const formatQuestionAnswersMarkdown = (items: readonly ResolvedQuestionItem[]): string => renderQuestionAnswersMarkdown(formatPairs(items));
export const formatQuestionAnswerOutputs = (items: readonly ResolvedQuestionItem[]): { toolOutput: string; markdown: string } => {
  const pairs = formatPairs(items);
  return { toolOutput: renderQuestionToolOutput(pairs), markdown: renderQuestionAnswersMarkdown(pairs) };
};

export function isInteractionPermissionRequest(params: AcpPermissionRequestParams): boolean {
  const opts = params.options ?? [];
  return opts.length > 0 && (/^interaction_/i.test(String(params.toolCall?.toolCallId ?? "")) || opts.some((o) => /^interaction_/i.test(o.optionId)));
}
