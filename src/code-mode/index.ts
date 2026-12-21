/**
 * Connects code mode (code-mode.ts) to this server's tools.
 *
 * Imported by the Node entrypoint only. The sandbox is a WebAssembly build of
 * QuickJS that the Cloudflare Worker bundle doesn't carry.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

import type { ToolResult } from "../entities/types.js";
import { getClient } from "../utils/client.js";
import { readScope } from "../utils/read-scope.js";
import { applyChanges, executeScript, searchTools, type CodeModeHost, type CodeModeReply } from "./code-mode.js";
import { PlanStore } from "./code-mode-plans.js";
import { DEFAULT_SANDBOX_LIMITS } from "./code-mode-sandbox.js";

type Args = Record<string, unknown>;
type CallTool = (name: string, args: Args) => Promise<ToolResult>;

/** Every tool is available to scripts except these. code_mode_search returns the reason. */
const EXCLUDED: Record<string, string> = {
  qbo_attachables_upload: "it takes a file's bytes; call the tool directly",
};

/** Anything not recognized as a read is planned, so a new kind of tool errs on the safe side. */
const READ_TOOL = /_(list|get|search)$|^qbo_expenses_(list|get)_|^qbo_reports_/;

/** Tax ids never go into a script or a plan. */
const BLOCKED_ARGS = ["TaxIdentifier"];

/** Dropped from what a script reads, at any depth: tax ids, and links that open a file without signing in. */
const HIDDEN_FIELDS = /^(SSN|TaxIdentifier|PrimaryTaxIdentifier|EmployerId|TempDownloadUri)$/i;

// Every HTTP request gets a new Server, so plans live here, keyed by company.
// Not by access token: that rotates every hour.
const plansByCompany = new Map<string, PlanStore>();

function plansFor(companyKey: string): PlanStore {
  let plans = plansByCompany.get(companyKey);
  if (!plans) plansByCompany.set(companyKey, plans = new PlanStore());
  return plans;
}

/** Tools answer with JSON in a text block; a script gets it parsed. */
function resultValue(result: ToolResult): unknown {
  const text = result.content.map((item) => item.text).join("\n");
  try {
    return JSON.parse(text, (key, value) => (HIDDEN_FIELDS.test(key) ? undefined : value));
  } catch {
    return text;
  }
}

/** QBO answers a refused request with an error status, but a Fault in a 200 is still a failure. */
function hasFault(value: unknown): boolean {
  return !!value && typeof value === "object" && "Fault" in value;
}

const validator = new AjvJsonSchemaValidator();

function compile(schema: Tool["inputSchema"]) {
  const validate = validator.getValidator<Args>(schema as Parameters<typeof validator.getValidator>[0]);
  return (args: Args): Args => {
    const result = validate(args);
    if (!result.valid) throw new Error(`invalid arguments: ${result.errorMessage}`);
    return result.data;
  };
}

interface Entry {
  tool: Tool;
  inputSchema: Tool["inputSchema"];
  parseArgs: (args: Args) => Args;
}

// Tool definitions are module constants, while code mode is set up once per HTTP
// request. Describing each tool once also keeps the validator's cache from growing.
const described = new WeakMap<Tool, Entry>();

function describe(tool: Tool): Entry {
  let entry = described.get(tool);
  if (!entry) described.set(tool, entry = createEntry(tool));
  return entry;
}

function createEntry(tool: Tool): Entry {
  const properties = Object.fromEntries(
    Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => !BLOCKED_ARGS.includes(key))
  );
  const inputSchema = { ...tool.inputSchema, properties, additionalProperties: false };
  let parse: Entry["parseArgs"] | undefined;
  return {
    tool,
    inputSchema,
    parseArgs: (args) => {
      const blocked = BLOCKED_ARGS.find((key) => key in args);
      if (blocked) throw new Error(`code mode never accepts ${blocked}; call the tool directly`);
      return (parse ??= compile(inputSchema))(args);
    },
  };
}

const SEARCH_TOOL: Tool = {
  name: "code_mode_search",
  description:
    "Find QuickBooks tools for code_mode_execute. Pass query for keyword matches, tools for full input schemas by exact name, or no arguments to list all available tools. " +
    "Each tool is a read or a change; changes are planned by code_mode_execute and made by code_mode_apply.",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", maxLength: 500 },
      tools: { type: "array", items: { type: "string", maxLength: 128 }, maxItems: 50 },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Most matches to return (default 10)" },
    },
    additionalProperties: false,
  },
};

const EXECUTE_TOOL: Tool = {
  name: "code_mode_execute",
  description:
    "Run JavaScript over QuickBooks tools in one request. Use code_mode_search first. Pass an async function body or an async arrow expression. " +
    "Call await tools.<name>({...args}); each returns QuickBooks' JSON answer, already parsed. A failed call throws ToolError. " +
    "This never changes anything in QuickBooks. Reads run at once. A call that would change something is checked, added to a plan and returns { planned: true, step }; " +
    "its real result, such as a new Id or SyncToken, is not available to the script, so plan at most one update per record. The response then holds the plan: show the person the changes, and call code_mode_apply once they agree. " +
    "Return a compact JSON-serializable summary. Intermediate results stay in the sandbox. A list returns at most maxResults records (100 unless you ask for up to 1000): page with startPosition until a page comes back short before trusting a sum. A script that fails leaves no plan. " +
    "The sandbox has no network, filesystem or credentials. Limits are 120 seconds, 100 calls, 64 MB of memory and 200,000 result characters. " +
    "Example: const { QueryResponse } = await tools.qbo_customers_list({ maxResults: 1000 }); return (QueryResponse.Customer ?? []).filter((c) => c.Balance > 0).map(({ DisplayName, Balance }) => ({ DisplayName, Balance }));",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", minLength: 1, maxLength: 65_536, description: "JavaScript to run" },
      timeoutMs: { type: "integer", minimum: 1, maximum: DEFAULT_SANDBOX_LIMITS.timeoutMs },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

const APPLY_TOOL: Tool = {
  name: "code_mode_apply",
  description:
    "Make the changes that a code_mode_execute run planned. This posts to the live books, emails invoices, or voids and deletes records, depending on the plan. " +
    "Call it only after the person has seen the plan's changes and agreed to them. Runs exactly the planned calls, in order, without running the script again. " +
    "Without confirm: true it only shows the plan. It stops at the first failure and never retries. Calling it again never repeats a change: it reports the outcome, and continues only a plan that ran out of time.",
  annotations: { readOnlyHint: false, destructiveHint: true },
  inputSchema: {
    type: "object",
    properties: {
      plan_id: { type: "string", description: "planId from code_mode_execute. Valid for one hour." },
      confirm: {
        type: "boolean",
        description: "Must be true to make the changes. Without it, returns the plan and changes nothing.",
      },
      expected: {
        type: "object",
        additionalProperties: { type: "integer" },
        description: 'Required with confirm: the plan\'s byTool counts, e.g. {"qbo_bills_create": 12}. Must match the plan.',
      },
    },
    required: ["plan_id"],
    additionalProperties: false,
  },
};

const CODE_MODE_TOOLS = [SEARCH_TOOL, EXECUTE_TOOL, APPLY_TOOL];
const parseOwnArgs = new Map(CODE_MODE_TOOLS.map((tool) => [tool.name, compile(tool.inputSchema)]));

function toResult({ value, isError }: CodeModeReply): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

export interface CodeMode {
  tools: Tool[];
  /** Answers a call to one of `tools`, or returns null for any other name. */
  handle(name: string, args: Args, signal?: AbortSignal): Promise<ToolResult | null>;
}

/** Code mode over `tools`, which `callTool` runs. */
export function createCodeMode(tools: readonly Tool[], callTool: CallTool): CodeMode {
  const entries = new Map(
    tools
      .filter((tool) => !EXCLUDED[tool.name])
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => [tool.name, describe(tool)])
  );

  const call = async (name: string, args: Args) => {
    const result = await callTool(name, args);
    const value = resultValue(result);
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return { ok: !result.isError && !hasFault(value), value, text };
  };

  const host: CodeModeHost = {
    product: "QuickBooks",
    tools: [...entries.values()].map(({ tool, inputSchema }) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema,
      kind: READ_TOOL.test(tool.name) ? "read" : "change",
    })),
    notAvailable: EXCLUDED,
    get plans() {
      return plansFor(getClient().companyKey);
    },
    parseArgs: (name, args) => entries.get(name)!.parseArgs(args),
    read: async (name, args, signal) => {
      const { ok, value, text } = await readScope.run({ signal }, () => call(name, args));
      return ok ? { ok, value } : { ok, error: text };
    },
    change: async (name, args) => {
      const { ok, text } = await call(name, args);
      console.error(`code mode change applied: ${name} ${ok ? "ok" : "failed"}`);
      return { ok, output: text };
    },
  };

  return {
    tools: CODE_MODE_TOOLS,
    handle: async (name, rawArgs, signal) => {
      const parse = parseOwnArgs.get(name);
      if (!parse) return null;
      const args = parse(rawArgs);
      switch (name) {
        case SEARCH_TOOL.name:
          return toResult(searchTools(host, args));
        case EXECUTE_TOOL.name:
          return toResult(await executeScript(host, args as Parameters<typeof executeScript>[1], signal));
        default:
          return toResult(await applyChanges(host, args as Parameters<typeof applyChanges>[1], signal));
      }
    },
  };
}
