import { describe, expect, it } from "vitest";
import {
  runInSandbox,
  wrapUserCode,
  type SandboxToolCaller,
} from "../code-mode/code-mode-sandbox.js";

const echo: SandboxToolCaller = async (name, args) => {
  if (name === "boom") return { ok: false, error: "kaboom" };
  if (name === "slow") {
    await new Promise((r) => setTimeout(r, 2_000));
    return { ok: true, value: "late" };
  }
  return { ok: true, value: { name, args, rows: [1, 2, 3] } };
};

const NAMES = ["echo", "boom", "slow"];

function run(code: string, limits = {}) {
  return runInSandbox({ code, toolNames: NAMES, callTool: echo, limits });
}

describe("code-mode sandbox", () => {
  it("runs a function body, awaits tools, and returns the value", async () => {
    const r = await run("const a = await tools.echo({ x: 1 }); console.log('rows', a.rows.length); return a;");
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ name: "echo", args: { x: 1 }, rows: [1, 2, 3] });
    expect(r.logs).toEqual(["rows 3"]);
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]).toMatchObject({ tool: "echo", ok: true });
  });

  it("accepts an async arrow expression and parallel calls", async () => {
    const r = await run(
      "async () => { const xs = await Promise.all([tools.echo({ i: 1 }), tools.echo({ i: 2 })]); return xs.map((x) => x.args.i); }",
    );
    expect(r.ok).toBe(true);
    expect(r.value).toEqual([1, 2]);
  });

  it("returns null when the script returns nothing", async () => {
    const r = await run("await tools.echo();");
    expect(r.ok).toBe(true);
    expect(r.value).toBeNull();
  });

  it("surfaces a failed tool call as a catchable ToolError", async () => {
    const r = await run("try { await tools.boom({}); } catch (e) { return { name: e.name, message: e.message }; }");
    expect(r.value).toEqual({ name: "ToolError", message: "boom: kaboom" });
    expect(r.toolCalls[0]).toMatchObject({ tool: "boom", ok: false });
  });

  it("fails the run when a ToolError is not caught", async () => {
    const r = await run("await tools.boom({}); return 1;");
    expect(r.ok).toBe(false);
    expect(r.error).toMatchObject({ name: "ToolError", message: "boom: kaboom" });
  });

  it("refuses tool names outside the allowed set with a clear message", async () => {
    const r = await run("return await tools.create_transfer({ amount: 1 });");
    expect(r.ok).toBe(false);
    expect(r.error?.message).toMatch(/tools\.create_transfer is not available in code mode/);
    expect(r.toolCalls).toHaveLength(0);
  });

  it("does not let the script replace or add tools", async () => {
    const r = await run(
      "'use strict'; let threw = 0; try { tools.echo = () => 1; } catch { threw++; } try { tools.create_transfer = () => 1; } catch { threw++; } return threw;",
    );
    expect(r.value).toBe(2);
  });

  it("exposes no host capabilities", async () => {
    const r = await run(
      "return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof XMLHttpRequest, typeof globalThis.process];",
    );
    expect(r.value).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined", "undefined"]);
  });

  it("cannot reach the host through constructor chains", async () => {
    const r = await run(
      "return (function () { return this; })().constructor.constructor('return typeof process')();",
    );
    expect(r.ok).toBe(true);
    expect(r.value).toBe("undefined");
  });

  it("interrupts a CPU-bound loop at the deadline", async () => {
    const r = await run("while (true) {}", { timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBe("timeout");
  });

  it("times out a run stuck awaiting a slow tool", async () => {
    const r = await run("return await tools.slow({});", { timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBe("timeout");
    expect(r.durationMs).toBeLessThan(1_500);
  });

  it("caps the number of tool calls", async () => {
    const r = await run("for (let i = 0; i < 5; i++) await tools.echo({ i }); return 1;", { maxToolCalls: 3 });
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBe("tool_calls");
    expect(r.toolCalls).toHaveLength(3);
  });

  it("caps heap use", async () => {
    const r = await run("const a = []; while (true) a.push({ i: a.length, s: 'abc' });", {
      memoryBytes: 8 * 1024 * 1024,
    });
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBe("memory");
  });

  it("rejects an oversized return value with advice to return less", async () => {
    const r = await run("return 'x'.repeat(500);", { maxResultChars: 100 });
    expect(r.ok).toBe(false);
    expect(r.limitHit).toBe("result_size");
    expect(r.error?.message).toMatch(/return less/);
  });

  it("caps captured log output", async () => {
    const r = await run("for (let i = 0; i < 100; i++) console.log('line ' + i); return 1;", { maxLogBytes: 50 });
    expect(r.ok).toBe(true);
    expect(r.logsTruncated).toBe(true);
    expect(r.logs.join("").length).toBeLessThanOrEqual(50);
  });

  it("reports syntax errors", async () => {
    const r = await run("return {;");
    expect(r.ok).toBe(false);
    expect(r.error?.name).toBe("SyntaxError");
  });

  it("keeps working after a run that hit a limit", async () => {
    await run("while (true) {}", { timeoutMs: 200 });
    const r = await run("return 42;");
    expect(r).toMatchObject({ ok: true, value: 42 });
  });

  it("shares no guest state between runs", async () => {
    await run("globalThis.leak = 'secret'; return 1;");
    const r = await run("return typeof globalThis.leak;");
    expect(r.value).toBe("undefined");
  });
});

describe("wrapUserCode", () => {
  it("wraps a body in an async IIFE", () => {
    expect(wrapUserCode("return 1;")).toEqual(["(async () => {\nreturn 1;\n})()"]);
  });

  it("tries a function expression first, then the body form", () => {
    expect(wrapUserCode("async () => { return 1; }")).toEqual([
      "(async () => { return 1; })(tools)",
      "(async () => {\nasync () => { return 1; }\n})()",
    ]);
    expect(wrapUserCode("async function main() { return 1; };")[0]).toBe(
      "(async function main() { return 1; })(tools)",
    );
  });

  it("does not mistake a body that starts with a call for an expression", () => {
    expect(wrapUserCode("(await tools.echo()).rows")).toHaveLength(1);
  });
});

describe("code-mode sandbox: helper-function bodies", () => {
  it("runs a body that declares a helper and ends in a brace", async () => {
    const r = await run(
      "async function count() { const a = await tools.echo({}); return a.rows.length; }\nconst n = await count(); return { n }",
    );
    expect(r).toMatchObject({ ok: true, value: { n: 3 } });
  });
});
