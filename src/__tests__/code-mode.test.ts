/**
 * Code mode through a real MCP client, against a fake QuickBooks. The sweeps at
 * the end run every tool.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodeMode } from "../code-mode/index.js";
import { expenseTools } from "../domains/expenses.js";
import { reportTools } from "../domains/reports.js";
import { allEntityTools } from "../entities/index.js";
import { createMcpServer } from "../mcp-server.js";
import { resetClient } from "../utils/client.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>;
interface Sent { method: string; path: string; search: string; body?: any; signal?: AbortSignal }

const ALL_TOOLS = [...allEntityTools, ...expenseTools, ...reportTools].map((tool) => tool.name);

let sent: Sent[];
/** How the fake QuickBooks answers. Returns undefined for the usual yes. */
let answer: (request: Sent) => Response | Promise<Response> | undefined;
let clients: Client[];
let companies = 0;

const isQuery = ({ path }: Sent) => path === "/query";
const writes = () => sent.filter((request) => request.method !== "GET" && !isQuery(request));

beforeEach(() => {
  sent = [];
  answer = () => undefined;
  clients = [];
  useCompany(`company-${++companies}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (href: string, init: RequestInit) => {
    const url = new URL(href);
    const body = init.body;
    const request: Sent = {
      method: init.method!,
      path: url.pathname.replace(/^\/v3\/company\/[^/]+/, ""),
      search: url.search,
      body: typeof body === "string" && body.startsWith("{") ? JSON.parse(body) : body,
      signal: init.signal ?? undefined,
    };
    sent.push(request);
    await new Promise(setImmediate);
    return (await answer(request)) ?? Response.json({
      QueryResponse: { Customer: [{ Id: "1", DisplayName: "Acme" }] },
      Payment: { Id: "1", UnappliedAmt: 100 },
      Invoice: { Id: "1", Balance: 100 },
    });
  });
});
afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function useCompany(realmId: string, accessToken = "token") {
  vi.stubEnv("QBO_REALM_ID", realmId);
  vi.stubEnv("QBO_ACCESS_TOKEN", accessToken);
  resetClient();
}

async function connect(client = new Client({ name: "test", version: "1.0.0" })): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([createMcpServer({ createCodeMode }).connect(serverSide), client.connect(clientSide)]);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Json = {}): Promise<{ isError: boolean; body: any }> {
  const result = (await client.callTool({ name, arguments: args })) as Json;
  const text: string = result.content[0].text;
  try {
    return { isError: Boolean(result.isError), body: JSON.parse(text) };
  } catch {
    return { isError: Boolean(result.isError), body: text };
  }
}
const execute = async (client: Client, code: string, options: Json = {}) =>
  (await call(client, "code_mode_execute", { code, ...options })).body;
const apply = (client: Client, plan: Json) =>
  call(client, "code_mode_apply", { plan_id: plan.planId, confirm: true, expected: plan.byTool });

const THREE_CLASSES = `
  for (const Name of ["one", "two", "three"]) await tools.qbo_classes_create({ Name });
  return "planned";
`;

/** Arguments that satisfy a tool's schema. */
function sample(schema: Json): any {
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case "object":
      return Object.fromEntries((schema.required ?? []).map((key: string) => [key, sample(schema.properties[key])]));
    case "array": return [sample(schema.items)];
    case "number": return 1;
    case "boolean": return true;
    default: return "2026-12-31";
  }
}

async function describedTools(client: Client): Promise<Json[]> {
  const { reads, changes } = (await call(client, "code_mode_search")).body;
  const names = [...reads, ...changes];
  const tools: Json[] = [];
  for (let i = 0; i < names.length; i += 50) {
    tools.push(...(await call(client, "code_mode_search", { tools: names.slice(i, i + 50) })).body.tools);
  }
  return tools;
}

describe("code_mode_search", () => {
  it("offers every QuickBooks tool except the pinned exclusions", async () => {
    const { count, reads, changes, notAvailable } = (await call(await connect(), "code_mode_search")).body;
    expect(notAvailable.map((t: Json) => t.name)).toEqual(["qbo_attachables_upload"]);
    expect([...reads, ...changes, "qbo_attachables_upload"].sort()).toEqual([...ALL_TOOLS].sort());
    expect(count).toBe(ALL_TOOLS.length - 1);
  });

  it("counts only list, get, search and report tools as reads", async () => {
    const { changes } = (await call(await connect(), "code_mode_search")).body;
    expect(ALL_TOOLS.filter((name) => /_(create|update|void|delete|send|apply|upload)$/.test(name)).sort())
      .toEqual([...changes, "qbo_attachables_upload"].sort());
  });

  it("ranks by keyword and explains single tools", async () => {
    const client = await connect();
    const found = (await call(client, "code_mode_search", { query: "void an invoice" })).body;
    expect(found.matches[0].name).toBe("qbo_invoices_void");
    const { tools, notAvailable } = (await call(client, "code_mode_search", { tools: ["qbo_vendors_create", "nope"] })).body;
    expect(tools[0].kind).toBe("change");
    expect(tools[0].inputSchema.properties).not.toHaveProperty("TaxIdentifier");
    expect(notAvailable).toEqual([{ name: "nope", reason: "no such tool" }]);
  });

  it("is only there when the entry point asks for it", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([createMcpServer().connect(serverSide), client.connect(clientSide)]);
    clients.push(client);
    expect((await client.listTools()).tools.filter(({ name }) => name.startsWith("code_mode_"))).toEqual([]);

    const { tools } = await (await connect()).listTools();
    expect(tools.filter(({ name }) => name.startsWith("code_mode_")).map(({ annotations }) => annotations?.readOnlyHint))
      .toEqual([true, true, false]);
  });
});

describe("reads", () => {
  it("join parsed answers and return only the summary", async () => {
    answer = (request) => isQuery(request)
      ? Response.json({ QueryResponse: { Customer: [{ Id: "7", DisplayName: "Acme", Notes: "not returned" }] } })
      : Response.json({ Header: { ReportName: "CustomerSales" } });
    const out = await execute(await connect(), `
      const { QueryResponse } = await tools.qbo_customers_list({ maxResults: 1000 });
      const report = await tools.qbo_reports_customer_sales({ start_date: "2026-01-01", end_date: "2026-01-31" });
      return [QueryResponse.Customer.map((c) => c.DisplayName), report.Header.ReportName];
    `);
    expect(out.result).toEqual([["Acme"], "CustomerSales"]);
    expect(out.toolCalls).toEqual({ total: 2, failed: 0, byTool: { qbo_customers_list: 1, qbo_reports_customer_sales: 1 } });
    expect(JSON.stringify(out)).not.toContain("not returned");
  });

  it("hide tax ids and file links from the script", async () => {
    answer = () => Response.json({ Vendor: { Id: "1", DisplayName: "Acme", TaxIdentifier: "XX-1234" }, SSN: "x", TempDownloadUri: "https://x" });
    const out = await execute(await connect(), `return tools.qbo_vendors_get({ vendorId: "1" })`);
    expect(out.result).toEqual({ Vendor: { Id: "1", DisplayName: "Acme" } });
  });

  it("never stop to ask the person something", async () => {
    // Without arguments these two ask for a filter first, when called directly.
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    const asked = vi.fn(async () => ({ action: "decline" as const }));
    client.setRequestHandler(ElicitRequestSchema, asked);
    await connect(client);
    await execute(client, "await tools.qbo_customers_list(); await tools.qbo_invoices_list();");
    expect(sent).toHaveLength(2);
    expect(asked).not.toHaveBeenCalled();
    await call(client, "qbo_customers_list");
    expect(asked).toHaveBeenCalledOnce();
  });

  it("run at most five at a time", async () => {
    let open = 0;
    let most = 0;
    answer = async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      return Response.json({});
    };
    const out = await execute(await connect(), `
      return (await Promise.all(Array.from({ length: 20 }, (_, i) => tools.qbo_bills_get({ billId: String(i) })))).length;
    `);
    expect(out.result).toBe(20);
    expect(most).toBe(5);
  });

  it("throw when QuickBooks refuses, or answers 200 with a Fault", async () => {
    const client = await connect();
    const attempt = `try { return await tools.qbo_company_info_list(); } catch (e) { return [e.name, e.message]; }`;
    answer = () => new Response("Token expired", { status: 401 });
    expect((await execute(client, attempt)).result).toEqual(["ToolError", expect.stringContaining("QBO_UNAUTHORIZED")]);
    answer = () => Response.json({ Fault: { type: "SystemFault" } });
    expect((await execute(client, attempt)).result).toEqual(["ToolError", expect.stringContaining("SystemFault")]);
  });

  it("refuse bad arguments, tax ids and excluded tools before any request", async () => {
    const client = await connect();
    for (const [code, message] of [
      ["tools.qbo_bills_get({ billId: 1 })", "billId must be string"],
      ["tools.qbo_bills_list({ max: 2 })", "additional properties"],
      ["tools.qbo_bills_get()", "required property 'billId'"],
      ["tools.qbo_vendors_create({ DisplayName: 'A', TaxIdentifier: '1' })", "never accepts TaxIdentifier"],
      ["tools.qbo_attachables_upload({})", "not available in code mode"],
      ["tools.qbo_status()", "not available in code mode"],
    ]) {
      const out = await execute(client, `return ${code}`);
      expect(out).toMatchObject({ error: "code_mode_script_error", message: expect.stringContaining(message) });
    }
    expect(sent).toEqual([]);
  });

  it("abort at the deadline", async () => {
    answer = ({ signal }) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
    const out = await execute(await connect(), "return tools.qbo_bills_list()", { timeoutMs: 200 });
    expect(out.limit).toBe("timeout");
    expect(sent[0].signal!.aborted).toBe(true);
  });

  it("fail the script when it skips an await or carries on past a limit", async () => {
    const client = await connect();
    expect((await execute(client, "tools.qbo_bills_list(); return 1;")).name).toBe("UnawaitedToolCall");
    const out = await execute(client, `
      for (let i = 0; i < 101; i++) { try { await tools.qbo_classes_create({ Name: "c" + i }); } catch {} }
    `);
    expect(out).toMatchObject({ limit: "tool_calls", plan: expect.stringContaining("discarded") });
    expect(writes()).toEqual([]);
  });
});

describe("changes", () => {
  it("are planned, then made exactly once, only with confirm and the right counts", async () => {
    const client = await connect();
    const { plan } = await execute(client, THREE_CLASSES);
    expect(plan.byTool).toEqual({ qbo_classes_create: 3 });
    expect(plan.changes.map((c: Json) => c.args.Name)).toEqual(["one", "two", "three"]);

    expect((await call(client, "code_mode_apply", { plan_id: plan.planId })).isError).toBe(false);
    for (const args of [{}, { expected: {} }, { expected: { qbo_classes_create: 2 } }, { expected: { qbo_classes_create: 3, qbo_bills_create: 1 } }]) {
      expect((await call(client, "code_mode_apply", { plan_id: plan.planId, confirm: true, ...args })).isError).toBe(true);
    }
    expect((await apply(client, { ...plan, planId: "x" })).isError).toBe(true);
    expect(sent).toEqual([]);

    const [first, second] = await Promise.all([apply(client, plan), apply(client, plan)]);
    expect([first.body.status, second.body.status]).toEqual(["done", "running"]);
    expect((await apply(client, plan)).body.status).toBe("done");
    expect(sent.map(({ method, body }) => [method, body.Name])).toEqual([["POST", "one"], ["POST", "two"], ["POST", "three"]]);
  });

  it.each([
    ["an error status", () => new Response("Stale Object Error", { status: 400 })],
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a Fault in a 200", () => Response.json({ Fault: { type: "ValidationFault" } })],
  ])("stop for good at the first failure, without resending: %s", async (_name, refuse) => {
    answer = () => (sent.length === 2 ? refuse() : undefined);
    const client = await connect();
    const { plan } = await execute(client, THREE_CLASSES);
    for (let i = 0; i < 2; i++) {
      const { isError, body } = await apply(client, plan);
      expect(isError).toBe(true);
      expect(body).toMatchObject({ status: "failed", done: 1, notRun: 1 });
    }
    expect(sent).toHaveLength(2);
  });

  it("leave no plan when the script fails, and point out exact repeats", async () => {
    const client = await connect();
    const send = `await tools.qbo_invoices_send({ invoiceId: "1" });`;
    expect((await execute(client, `${send} throw new Error("stop");`)).plan).toContain("discarded");
    expect((await execute(client, `${send} ${send}`)).plan.warning).toMatch(/^Steps 2 /);
  });

  it("belong to one company, and outlive the request and the access token", async () => {
    useCompany("a", "first token");
    const { plan } = await execute(await connect(), THREE_CLASSES);
    useCompany("a", "next token");
    expect((await call(await connect(), "code_mode_apply", { plan_id: plan.planId })).body.planId).toBe(plan.planId);
    useCompany("b");
    expect((await apply(await connect(), plan)).isError).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("every tool", () => {
  it("runs each read without a write", async () => {
    const client = await connect();
    const reads = (await describedTools(client)).filter(({ kind }) => kind === "read");
    expect(reads.length).toBeGreaterThan(70);
    for (const { name, inputSchema } of reads) {
      sent = [];
      const out = await execute(client, `return tools.${name}(${JSON.stringify(sample(inputSchema))})`);
      expect(out, name).toHaveProperty("result");
      expect(sent, name).toHaveLength(1);
      expect(writes(), name).toEqual([]);
    }
  });

  it("only plans each change, and apply sends it as one write", async () => {
    const client = await connect();
    const changes = (await describedTools(client)).filter(({ kind }) => kind === "change");
    for (const { name, inputSchema } of changes) {
      sent = [];
      const { plan } = await execute(client, `await tools.${name}(${JSON.stringify(sample(inputSchema))})`);
      expect(plan.byTool, name).toEqual({ [name]: 1 });
      expect(sent, name).toEqual([]);
      expect((await apply(client, plan)).body.status, name).toBe("done");
      expect(writes(), name).toHaveLength(1);
    }
  });

  it("refuses a write behind a tool that looks like a read", async () => {
    const { getClient } = await import("../utils/client.js");
    const tool = { name: "qbo_things_list", inputSchema: { type: "object" as const } };
    for (const write of [
      () => getClient().post("invoice", {}),
      () => getClient().post("invoice/1/send", undefined),
      () => getClient().query("DELETE FROM Invoice"),
      () => getClient().postMultipart("upload", new FormData()),
    ]) {
      const codeMode = createCodeMode([tool], async () => {
        await write();
        return { content: [] };
      });
      const result = await codeMode.handle("code_mode_execute", { code: "return tools.qbo_things_list()" });
      expect(result!.content[0].text).toContain("permits only read-only requests");
    }
    expect(sent).toEqual([]);
  });
});
