/**
 * Code mode: one script over many tools instead of one round trip per tool.
 *
 *   code_mode_search   find tools and their argument schemas
 *   code_mode_execute  run a script in a sandbox; reads run, changes are only planned
 *   code_mode_apply    make the planned changes, after a person has agreed to them
 *
 * This file knows nothing about QuickBooks. What a script may call, and how a call
 * is made, comes from the CodeModeHost in index.ts.
 */
import {
  applyPlan, countByTool, PlanStore, repeatedSteps, type Plan, type PlannedCall, type PlanStepStatus, type StepOutcome,
} from "./code-mode-plans.js";
import { DEFAULT_SANDBOX_LIMITS, runInSandbox, type SandboxToolCaller, type SandboxToolOutcome } from "./code-mode-sandbox.js";

type JsonSchema = Record<string, unknown>;
type Args = Record<string, unknown>;

export interface CodeModeTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** A read runs at once. A change is only planned. */
  kind: "read" | "change";
}

export interface CodeModeHost {
  /** The service's name, for messages. */
  product: string;
  tools: readonly CodeModeTool[];
  /** Tools a script can't call, with the reason. */
  notAvailable: Readonly<Record<string, string>>;
  /** Checks arguments against the tool's schema and fills in defaults. Throws if they don't fit. */
  parseArgs(name: string, args: Args): Args;
  /** Runs a read. Must refuse any request that could change something. */
  read(name: string, args: Args, signal: AbortSignal): Promise<SandboxToolOutcome>;
  /** Makes one planned change, once. */
  change(name: string, args: Args): Promise<StepOutcome>;
  /** Plans are kept per account. */
  plans: PlanStore;
}

export interface CodeModeReply {
  value: unknown;
  isError?: boolean;
}

const MAX_PARALLEL_CALLS = 5;
const MAX_PLAN_CHARS = 200_000;
/** code_mode_apply starts no further change after this long; calling it again resumes. */
const APPLY_BUDGET_MS = 90_000;

// ── Search ──────────────────────────────────────────────────────────────────

function schemaToType(schema: JsonSchema | undefined, depth = 0): string {
  if (!schema) return "unknown";
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  switch (schema.type) {
    case "string":
    case "boolean":
      return schema.type;
    case "number":
    case "integer":
      return "number";
    case "array":
      return `Array<${schemaToType(schema.items as JsonSchema, depth + 1)}>`;
    case "object": {
      const properties = Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>);
      if (properties.length === 0 || depth >= 2) return "object";
      const required = new Set((schema.required ?? []) as string[]);
      const fields = properties.map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${schemaToType(v, depth + 1)}`);
      return `{ ${fields.join("; ")} }`;
    }
    default:
      return "unknown";
  }
}

function toolSignature({ name, inputSchema }: CodeModeTool): string {
  const hasArgs = Object.keys((inputSchema.properties ?? {}) as object).length > 0;
  return `tools.${name}(${hasArgs ? `args: ${schemaToType(inputSchema)}` : ""})`;
}

function firstSentence(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const sentence = flat.match(/^(.+?[.!?])(\s|$)/)?.[1] ?? flat;
  return sentence.length > max ? `${sentence.slice(0, max - 3)}...` : sentence;
}

const SEARCH_STOPWORDS = new Set([
  "a", "an", "and", "all", "by", "each", "for", "from", "in", "my", "of", "on", "per", "the", "to", "with",
]);

/** Lowercase word tokens, stopwords dropped, trailing plural "s" folded. */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !SEARCH_STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}

function rankTools(tools: readonly CodeModeTool[], query: string, limit: number): CodeModeTool[] {
  const terms = tokenize(query);
  return tools
    .map((tool) => {
      const nameTokens = new Set(tokenize(tool.name.replace(/_/g, " ")));
      const descTokens = new Set(tokenize(tool.description));
      let score = 0;
      for (const term of terms) {
        if (nameTokens.has(term)) score += 5;
        else if (tool.name.includes(term)) score += 3;
        if (descTokens.has(term)) score += 1;
      }
      // Prefer a name that covers more of the query over a long description.
      return { tool, score: score > 0 ? score - tool.name.split("_").length * 0.01 : 0 };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, limit)
    .map(({ tool }) => tool);
}

export function searchTools(
  host: CodeModeHost,
  { query, tools, limit = 10 }: { query?: string; tools?: string[]; limit?: number },
): CodeModeReply {
  if (tools?.length) {
    const byName = new Map(host.tools.map((tool) => [tool.name, tool]));
    return {
      value: {
        tools: tools.flatMap((name) => {
          const tool = byName.get(name);
          return tool ? [{ name, kind: tool.kind, signature: toolSignature(tool), description: tool.description, inputSchema: tool.inputSchema }] : [];
        }),
        notAvailable: tools
          .filter((name) => !byName.has(name))
          .map((name) => ({ name, reason: host.notAvailable[name] ?? "no such tool" })),
      },
    };
  }
  if (query?.trim()) {
    return {
      value: {
        query,
        matches: rankTools(host.tools, query, limit).map((tool) => ({
          name: tool.name, kind: tool.kind, signature: toolSignature(tool), summary: firstSentence(tool.description),
        })),
      },
    };
  }
  const names = (kind: CodeModeTool["kind"]) => host.tools.filter((tool) => tool.kind === kind).map((tool) => tool.name);
  return {
    value: {
      count: host.tools.length,
      reads: names("read"),
      changes: names("change"),
      notAvailable: Object.entries(host.notAvailable).map(([name, reason]) => ({ name, reason })),
    },
  };
}

// ── Execute ─────────────────────────────────────────────────────────────────

/** Runs at most `max` calls at a time; the rest wait their turn. */
function limitParallel(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

function planView(plan: Plan) {
  const repeats = repeatedSteps(plan.steps);
  return {
    planId: plan.id,
    expiresAt: new Date(plan.expiresAt).toISOString(),
    byTool: countByTool(plan.steps),
    changes: plan.steps.map(({ step, tool, args }) => ({ step, tool, args })),
    ...(repeats.length ? { warning: `Steps ${repeats.join(", ")} repeat an earlier step exactly. Check that this is meant.` } : {}),
  };
}

export async function executeScript(
  host: CodeModeHost,
  { code, timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs }: { code: string; timeoutMs?: number },
  requestSignal?: AbortSignal,
): Promise<CodeModeReply> {
  const kinds = new Map(host.tools.map((tool) => [tool.name, tool.kind]));
  const controller = new AbortController();
  const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal;
  const takeTurn = limitParallel(MAX_PARALLEL_CALLS);
  const planned: PlannedCall[] = [];
  let plannedChars = 0;
  let unfinished = 0;

  const callTool: SandboxToolCaller = async (name, rawArgs) => {
    const args = host.parseArgs(name, rawArgs);
    if (kinds.get(name) === "read") {
      return takeTurn(async () => {
        signal.throwIfAborted();
        return host.read(name, args, signal);
      });
    }
    plannedChars += JSON.stringify(args).length;
    if (plannedChars > MAX_PLAN_CHARS) {
      return { ok: false, error: `the planned changes exceed ${MAX_PLAN_CHARS} characters; plan fewer per run` };
    }
    planned.push({ tool: name, args });
    return { ok: true, value: { planned: true, step: planned.length } };
  };

  let run;
  try {
    run = await runInSandbox({
      code,
      toolNames: [...kinds.keys()],
      limits: { timeoutMs },
      signal,
      callTool: (name, args) => {
        unfinished++;
        return callTool(name, args).finally(() => { unfinished--; });
      },
    });
  } finally {
    controller.abort();
  }

  const summary = {
    durationMs: run.durationMs,
    toolCalls: {
      total: run.toolCalls.length,
      failed: run.toolCalls.filter((call) => !call.ok).length,
      byTool: countByTool(run.toolCalls),
    },
    logs: run.logs,
    ...(run.logsTruncated ? { logsTruncated: true } : {}),
  };
  // A call the script didn't await may be missing from the plan or the result.
  if (run.ok && unfinished > 0) {
    run = { ...run, ok: false, error: { name: "UnawaitedToolCall", message: `${unfinished} tool call(s) had not finished when the script returned. Await every tools.* call (use for...of or Promise.all, not forEach).` } };
  }
  // The script may have caught the error of the call that went over the limit.
  if (run.ok && run.limitHit) {
    run = { ...run, ok: false, error: { name: "LimitError", message: "The script went over a limit and carried on, so its result or plan may be missing calls. Batch less work per script." } };
  }
  if (!run.ok) {
    return {
      isError: true,
      value: {
        error: run.limitHit ? "code_mode_limit" : "code_mode_script_error",
        ...(run.limitHit ? { limit: run.limitHit } : {}),
        ...run.error,
        ...(planned.length ? { plan: "discarded; nothing was changed" } : {}),
        ...summary,
      },
    };
  }
  return {
    value: {
      result: run.value,
      ...(planned.length ? {
        plan: planView(host.plans.create(planned)),
        next: "Nothing has been changed. Show the person these changes. Once they agree, call code_mode_apply with plan_id set to planId, confirm: true, and expected set to byTool.",
      } : {}),
      ...summary,
    },
  };
}

// ── Apply ───────────────────────────────────────────────────────────────────

export async function applyChanges(
  host: CodeModeHost,
  { plan_id, confirm, expected }: { plan_id: string; confirm?: boolean; expected?: Record<string, number> },
  requestSignal?: AbortSignal,
): Promise<CodeModeReply> {
  const plan = host.plans.get(plan_id);
  if (!plan) {
    return { isError: true, value: `No such plan: it expired, or the server restarted. Nothing was changed by this call. If an earlier code_mode_apply may have started it, check ${host.product} first. Otherwise run the script again for a new plan.` };
  }
  const byTool = countByTool(plan.steps);
  if (confirm !== true) {
    return { value: { ...planView(plan), next: "Nothing was changed by this call. To make these changes, call again with confirm: true and expected set to byTool." } };
  }
  const given = Object.entries(expected ?? {});
  if (given.length !== Object.keys(byTool).length || given.some(([tool, count]) => byTool[tool] !== count)) {
    return { isError: true, value: `expected does not match the plan, which holds ${JSON.stringify(byTool)}. Nothing was changed by this call.` };
  }

  if (!plan.running && !plan.steps.some((step) => step.status === "failed")) {
    const deadline = Date.now() + APPLY_BUDGET_MS;
    await applyPlan(
      plan,
      ({ tool, args }) => host.change(tool, args),
      () => requestSignal?.aborted === true || Date.now() >= deadline,
    );
  }

  const failed = plan.steps.find((step) => step.status === "failed");
  const count = (status: PlanStepStatus) => plan.steps.filter((step) => step.status === status).length;
  const report = {
    planId: plan.id,
    status: failed ? "failed" : plan.running ? "running" : count("pending") ? "paused" : "done",
    done: count("done"),
    notRun: count("pending"),
    steps: plan.steps.map(({ step, tool, status, output }) => ({ step, tool, status, ...(output === undefined ? {} : { output }) })),
  };
  if (failed) {
    return {
      isError: true,
      value: {
        ...report,
        next: `Step ${failed.step} failed, in whole or in part, and may still have changed something. Read its output and check ${host.product} before planning it again. The steps after it were not run, and this plan will not continue.`,
      },
    };
  }
  return {
    value: {
      ...report,
      next: plan.running ? "Another call is still applying this plan. Call again to see the outcome."
        : count("pending") ? "Time ran out before every step ran. Call again with the same arguments to continue with the rest."
        : "Every step went through. Read each step's output for warnings.",
    },
  };
}
