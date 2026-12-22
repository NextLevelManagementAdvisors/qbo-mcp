/**
 * Code-mode sandbox: runs an agent-written JavaScript snippet inside a QuickJS
 * (WebAssembly) interpreter. The guest gets exactly three host bindings:
 *
 *   - `tools.<name>(args)`  → async call into a host-provided tool dispatcher
 *   - `console.log/info/warn/error` → captured into the run's log buffer
 *   - nothing else: no `require`, `process`, `fetch`, filesystem, timers, env
 *
 * QuickJS is a separate JS engine compiled to WASM, so guest code shares no
 * objects with Node. That matters in HTTP mode, where one process serves many
 * tenants: Node's own `vm` module is not a security boundary (a constructor
 * chain reaches `process`), QuickJS is.
 *
 * Limits: a wall-clock deadline (covers both CPU-bound loops via the interrupt
 * handler and stalled awaits via a host timer), a heap cap, a tool-call cap,
 * and a cap on captured log bytes. Every limit fails the run with a named
 * `limitHit` rather than hanging the MCP request.
 *
 * Nothing here writes to stdout: in stdio mode stdout is the MCP wire.
 */
import {
  newQuickJSWASMModule,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten";

export type SandboxToolOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

export type SandboxToolCaller = (
  name: string,
  args: Record<string, unknown>,
) => Promise<SandboxToolOutcome>;

export interface SandboxLimits {
  /** Wall-clock budget for the whole run, including awaited tool calls. */
  timeoutMs: number;
  /** QuickJS heap cap in bytes. */
  memoryBytes: number;
  /** Max tool calls one run may start. */
  maxToolCalls: number;
  /** Max total bytes of captured console output. */
  maxLogBytes: number;
  /** Max characters of the JSON-serialized return value. */
  maxResultChars: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  timeoutMs: 120_000,
  memoryBytes: 64 * 1024 * 1024,
  maxToolCalls: 100,
  maxLogBytes: 20_000,
  maxResultChars: 200_000,
};

export type SandboxLimitHit = "timeout" | "tool_calls" | "memory" | "result_size";

export interface SandboxToolCallRecord {
  tool: string;
  ok: boolean;
  ms: number;
}

export interface SandboxRunResult {
  ok: boolean;
  /** JSON-parsed return value of the script (null when it returned nothing). */
  value?: unknown;
  error?: { name: string; message: string; stack?: string };
  limitHit?: SandboxLimitHit;
  logs: string[];
  logsTruncated: boolean;
  toolCalls: SandboxToolCallRecord[];
  durationMs: number;
}

export interface SandboxRunInput {
  code: string;
  toolNames: readonly string[];
  callTool: SandboxToolCaller;
  limits?: Partial<SandboxLimits>;
  signal?: AbortSignal;
}

/**
 * One WASM module instance, reused across runs (each run still gets its own
 * runtime + context, so runs share no guest state). Our own instance rather
 * than the library's getQuickJS() singleton so a poisoned module can be
 * thrown away: if QuickJS ever aborts during cleanup (it asserts on leaked
 * handles), the next run builds a fresh module instead of reusing a broken one.
 */
let quickjsPromise: Promise<QuickJSWASMModule> | undefined;

function loadQuickJS(): Promise<QuickJSWASMModule> {
  if (!quickjsPromise) {
    quickjsPromise = newQuickJSWASMModule().catch((err) => {
      quickjsPromise = undefined;
      throw err;
    });
  }
  return quickjsPromise;
}

function discardQuickJSModule(): void {
  quickjsPromise = undefined;
}

/**
 * A snippet is either a function body (`const x = await tools.a(); return x;`)
 * or a single function expression (`async () => { ... }`), the form
 * Cloudflare's Code Mode examples use. Accept both.
 */
const FUNCTION_EXPRESSION_RX =
  /^\s*(?:async\s+)?(?:function\b[\s\S]*\}|\([^)]*\)\s*=>[\s\S]*|[A-Za-z_$][\w$]*\s*=>[\s\S]*)\s*;?\s*$/;

/**
 * Programs to try, in order. A snippet that looks like a function expression
 * is tried as one first; if that does not parse (e.g. a body that declares a
 * helper function and ends in `}`), the body form is tried next. Parsing
 * happens before any guest code runs, so a failed attempt has no effects.
 */
export function wrapUserCode(code: string): string[] {
  const body = `(async () => {\n${code}\n})()`;
  const trimmed = code.trim();
  if (FUNCTION_EXPRESSION_RX.test(trimmed) && /^\s*(?:async\b|function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(trimmed)) {
    const expr = trimmed.replace(/;\s*$/, "");
    return [`(${expr})(tools)`, body];
  }
  return [body];
}

const PRELUDE = `
"use strict";
const __fmt = (v) => {
  if (typeof v === "string") return v;
  try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); }
};
const __mkLog = (level) => (...args) => __log(level, args.map(__fmt).join(" "));
globalThis.console = Object.freeze({
  log: __mkLog("log"), info: __mkLog("info"), warn: __mkLog("warn"), error: __mkLog("error"),
});
const __names = JSON.parse(__toolNamesJson);
const __toolFns = Object.freeze(Object.fromEntries(__names.map((n) => [
  n,
  (args) => __callTool(n, JSON.stringify(args === undefined ? {} : args)).then((s) => JSON.parse(s)),
])));
// A name code mode does not expose gets a clear error instead of
// "not a function". "then" stays undefined so \`await tools\` is harmless.
globalThis.tools = new Proxy(__toolFns, {
  get(target, key) {
    if (typeof key !== "string" || key === "then" || key in target) return target[key];
    throw new TypeError(
      "tools." + key + " is not available in code mode. " +
      "Call code_mode_search with tools: [\\"" + key + "\\"] for the reason, or a query to find another tool.");
  },
  set() { return false; },
  defineProperty() { return false; },
  deleteProperty() { return false; },
});
`;

function errorFromDump(dumped: unknown): { name: string; message: string; stack?: string } {
  if (dumped && typeof dumped === "object") {
    const d = dumped as Record<string, unknown>;
    return {
      name: typeof d.name === "string" ? d.name : "Error",
      message: typeof d.message === "string" ? d.message : JSON.stringify(dumped),
      stack: typeof d.stack === "string" ? d.stack : undefined,
    };
  }
  return { name: "Error", message: String(dumped) };
}

function isMemoryError(e: { name: string; message: string }): boolean {
  return /out of memory/i.test(e.message) || e.name === "InternalError" && /memory/i.test(e.message);
}

function isInterruptError(e: { name: string; message: string }): boolean {
  return /interrupted/i.test(e.message);
}

export async function runInSandbox(input: SandboxRunInput): Promise<SandboxRunResult> {
  const limits: SandboxLimits = { ...DEFAULT_SANDBOX_LIMITS, ...(input.limits ?? {}) };
  const started = Date.now();
  const logs: string[] = [];
  let logBytes = 0;
  let logsTruncated = false;
  const toolCalls: SandboxToolCallRecord[] = [];
  let limitHit: SandboxLimitHit | undefined;
  const allowed = new Set(input.toolNames);

  const finish = (partial: Omit<SandboxRunResult, "logs" | "logsTruncated" | "toolCalls" | "durationMs">): SandboxRunResult => ({
    ...partial,
    limitHit: partial.limitHit ?? limitHit,
    logs,
    logsTruncated,
    toolCalls,
    durationMs: Date.now() - started,
  });

  const quickjs = await loadQuickJS();
  input.signal?.throwIfAborted();
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(1024 * 1024);
  const deadline = started + limits.timeoutMs;
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm: QuickJSContext = runtime.newContext();
  const pending = new Set<QuickJSDeferredPromise>();
  let disposed = false;

  const pump = () => {
    if (disposed || input.signal?.aborted || !runtime.alive) return;
    const res = runtime.executePendingJobs();
    if (res.error) {
      // A job threw at the top level (not inside the awaited chain). The
      // main promise still settles through resolvePromise; just free it.
      res.error.dispose();
    }
  };

  const rejectWith = (deferred: QuickJSDeferredPromise, name: string, message: string) => {
    if (disposed || !deferred.alive) return;
    const err = vm.newError({ name, message });
    deferred.reject(err);
    err.dispose();
  };

  try {
    const logFn = vm.newFunction("__log", (levelH: QuickJSHandle, textH: QuickJSHandle) => {
      const level = vm.getString(levelH);
      const text = vm.getString(textH);
      const line = level === "log" ? text : `[${level}] ${text}`;
      if (logBytes + line.length > limits.maxLogBytes) {
        logsTruncated = true;
        return;
      }
      logBytes += line.length;
      logs.push(line);
    });
    vm.setProp(vm.global, "__log", logFn);
    logFn.dispose();

    const callFn = vm.newFunction("__callTool", (nameH: QuickJSHandle, argsH: QuickJSHandle) => {
      const name = vm.getString(nameH);
      const argsJson = vm.getString(argsH);
      const deferred = vm.newPromise();
      pending.add(deferred);
      deferred.settled.then(() => {
        pending.delete(deferred);
        pump();
      });

      if (input.signal?.aborted || Date.now() >= deadline) {
        limitHit = "timeout";
        rejectWith(deferred, "LimitError", "run deadline reached");
        return deferred.handle;
      }
      if (!allowed.has(name)) {
        rejectWith(deferred, "ToolError", `${name}: not available in code mode`);
        return deferred.handle;
      }
      if (toolCalls.length >= limits.maxToolCalls) {
        limitHit = limitHit ?? "tool_calls";
        rejectWith(
          deferred,
          "LimitError",
          `tool call limit reached (${limits.maxToolCalls} per run); batch less work per script`,
        );
        return deferred.handle;
      }

      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(argsJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          rejectWith(deferred, "ToolError", `${name}: arguments must be an object`);
          return deferred.handle;
        }
        args = parsed as Record<string, unknown>;
      } catch {
        rejectWith(deferred, "ToolError", `${name}: arguments are not JSON-serializable`);
        return deferred.handle;
      }

      const record: SandboxToolCallRecord = { tool: name, ok: false, ms: 0 };
      toolCalls.push(record);
      const callStarted = Date.now();
      input
        .callTool(name, args)
        .catch((err: unknown): SandboxToolOutcome => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
        .then((outcome) => {
          record.ms = Date.now() - callStarted;
          record.ok = outcome.ok;
          if (disposed || !deferred.alive) return;
          if (outcome.ok) {
            let json: string;
            try {
              json = JSON.stringify(outcome.value === undefined ? null : outcome.value);
            } catch {
              rejectWith(deferred, "ToolError", `${name}: result is not JSON-serializable`);
              return;
            }
            if (json.length > 8_000_000) {
              rejectWith(deferred, "ToolError", `${name}: tool response exceeds the sandbox transfer limit; filter or paginate the call`);
              return;
            }
            const h = vm.newString(json);
            deferred.resolve(h);
            h.dispose();
          } else {
            rejectWith(deferred, "ToolError", `${name}: ${outcome.error}`);
          }
        });
      return deferred.handle;
    });
    vm.setProp(vm.global, "__callTool", callFn);
    callFn.dispose();

    const namesH = vm.newString(JSON.stringify([...allowed]));
    vm.setProp(vm.global, "__toolNamesJson", namesH);
    namesH.dispose();

    const preludeResult = vm.evalCode(PRELUDE, "prelude.js");
    if (preludeResult.error) {
      const e = errorFromDump(vm.dump(preludeResult.error));
      preludeResult.error.dispose();
      return finish({ ok: false, error: { name: "SandboxError", message: `prelude failed: ${e.message}` } });
    }
    preludeResult.value.dispose();

    // Serialize inside the guest so the host only ever receives a string.
    const toProgram = (src: string) => `${src}.then((v) => JSON.stringify(v === undefined ? null : v))`;
    const candidates = wrapUserCode(input.code);
    let evalResult = vm.evalCode(toProgram(candidates[0]), "script.js");
    for (let i = 1; i < candidates.length && evalResult.error; i++) {
      const first = errorFromDump(vm.dump(evalResult.error));
      if (first.name !== "SyntaxError") break;
      evalResult.error.dispose();
      evalResult = vm.evalCode(toProgram(candidates[i]), "script.js");
    }
    if (evalResult.error) {
      const e = errorFromDump(vm.dump(evalResult.error));
      evalResult.error.dispose();
      if (isInterruptError(e)) limitHit = "timeout";
      else if (isMemoryError(e)) limitHit = "memory";
      return finish({ ok: false, error: e });
    }

    const promiseHandle = evalResult.value;
    const settledPromise = vm.resolvePromise(promiseHandle);
    promiseHandle.dispose();
    pump();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
    });
    let abort = () => {};
    const cancelled = new Promise<"cancelled">((resolve) => {
      abort = () => resolve("cancelled");
      if (input.signal?.aborted) abort();
      else input.signal?.addEventListener("abort", abort, { once: true });
    });
    const outcome = await Promise.race([settledPromise, timeout, cancelled]);
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
    if (outcome === "cancelled") {
      return finish({ ok: false, error: { name: "AbortError", message: "Code mode request cancelled" } });
    }

    if (outcome === "timeout") {
      limitHit = "timeout";
      return finish({
        ok: false,
        error: {
          name: "LimitError",
          message: `script exceeded ${limits.timeoutMs}ms (including awaited tool calls)`,
        },
      });
    }

    if (outcome.error) {
      const e = errorFromDump(vm.dump(outcome.error));
      outcome.error.dispose();
      if (isInterruptError(e)) {
        limitHit = "timeout";
        return finish({
          ok: false,
          error: { name: "LimitError", message: `script exceeded ${limits.timeoutMs}ms of CPU time` },
        });
      }
      if (isMemoryError(e)) limitHit = "memory";
      return finish({ ok: false, error: e });
    }

    const json = vm.getString(outcome.value);
    outcome.value.dispose();
    if (json.length > limits.maxResultChars) {
      limitHit = "result_size";
      return finish({
        ok: false,
        error: {
          name: "LimitError",
          message:
            `return value is ${json.length} characters (limit ${limits.maxResultChars}); ` +
            "filter, aggregate, or slice inside the script and return less",
        },
      });
    }
    try {
      return finish({ ok: true, value: JSON.parse(json) });
    } catch {
      return finish({ ok: false, error: { name: "TypeError", message: "Return a JSON-serializable value" } });
    }
  } finally {
    disposed = true;
    for (const d of pending) {
      try {
        d.dispose();
      } catch {
        /* already freed */
      }
    }
    pending.clear();
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      // QuickJS asserts on leaked handles. Never let cleanup crash the
      // server, and never reuse a module that may have aborted.
      discardQuickJSModule();
    }
  }
}
