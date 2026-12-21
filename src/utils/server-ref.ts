/**
 * Shared MCP Server reference for elicitation support.
 * Avoids circular imports by decoupling server instance from domain handlers.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { readScope } from "./read-scope.js";

let _server: Server | null = null;

export function setServerRef(server: Server): void {
  _server = server;
}

/** The server to ask the person through. Null while a script runs: it can't wait for an answer. */
export function getServerRef(): Server | null {
  return readScope.getStore() ? null : _server;
}
