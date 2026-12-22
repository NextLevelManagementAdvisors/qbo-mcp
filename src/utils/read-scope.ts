/**
 * Set while a code_mode_execute script is behind the current request.
 *
 * QboClient, the only way out of this server to QuickBooks, then refuses
 * anything that could change the books, whatever the tool is called. The
 * script's deadline also aborts its open requests.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const readScope = new AsyncLocalStorage<{ signal: AbortSignal }>();

/**
 * Throws if a script is behind this request and it isn't a read. Returns the
 * script's abort signal, or undefined outside code mode.
 */
export function guardRequest(
  method: string,
  path: string,
  body?: unknown
): AbortSignal | undefined {
  const scope = readScope.getStore();
  if (!scope) return undefined;
  // QBO's /query takes its SQL as a POST. The dialect only has SELECT.
  const isQuery =
    method === "POST" && path === "query" && typeof body === "string" && /^\s*SELECT\s/i.test(body);
  if (method !== "GET" && !isQuery) {
    throw new Error(
      `Code mode permits only read-only requests here (blocked ${method} /${path}). Nothing was changed.`
    );
  }
  scope.signal.throwIfAborted();
  return scope.signal;
}
