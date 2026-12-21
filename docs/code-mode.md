# Code mode

Three tools let one script do the work of many tool calls:

- `code_mode_search` finds tools. Pass keywords in `query`, exact names in `tools` for argument schemas, or nothing for the whole list. Each tool is a `read` or a `change`.
- `code_mode_execute` runs an async function body (or arrow function) in a sandbox. Reads run. Changes are only planned.
- `code_mode_apply` makes the planned changes, after a person has agreed to them.

Only the value the script returns, its console output and the call counts go back to the caller.

```js
const { QueryResponse } = await tools.qbo_invoices_list({ status: "Overdue", maxResults: 1000 });
const owed = {};
for (const { CustomerRef, Balance } of QueryResponse.Invoice ?? []) {
  owed[CustomerRef.name] = (owed[CustomerRef.name] ?? 0) + Math.round(Balance * 100);
}
return Object.entries(owed).map(([customer, cents]) => ({ customer, owed: cents / 100 }));
```

Answers arrive parsed. A failed call throws `ToolError`. A list returns at most `maxResults` records, 100 by default and 1000 at most, so page with `startPosition` until a page comes back short before trusting a sum. Tax ids (`SSN`, `TaxIdentifier`, `EmployerId`) and temporary file links are removed from what a script reads.

## Changes

When a script calls a tool that would change something, the call is checked against the tool's schema and added to a plan. The script gets `{ planned: true, step }` back, so it can't use the result of a change, such as a new `Id`: apply the first plan, then write a second script. An update needs the record's current `SyncToken`, which every update changes, so plan at most one update per record. QuickBooks refuses an update whose `SyncToken` is out of date, so a record that someone edited after the plan was made is not overwritten.

The response lists every planned change with its arguments. Show those to the person. Once they agree, call `code_mode_apply` with `plan_id`, `confirm: true` and `expected` set to the plan's `byTool` counts, so the counts also show on the client's approval prompt.

- Apply runs the stored calls, not the script, one at a time and in order.
- It stops at the first failure, and that plan never continues.
- It sends each change once. After a dropped connection the change may have gone through, so it counts as failed instead of being sent again.
- It starts no new step after 90 seconds. Calling it again continues with the rest.
- Calling it again on a finished plan reports the outcomes and changes nothing.
- A plan lasts one hour, belongs to one company, and is lost on a restart. Renewing the access token doesn't affect it.

## Not available

- `qbo_attachables_upload`: it takes a file's bytes. Call it directly.
- `qbo_navigate` and `qbo_status`: they describe this server. `code_mode_search` does that for scripts.
- `TaxIdentifier` on `qbo_vendors_create` and `qbo_vendors_update`: scripts and plans never hold tax ids.
- The Cloudflare Worker entry point doesn't have code mode, because its bundle doesn't carry the sandbox.

## Safeguards

- A tool whose name isn't recognized as a read (`_list`, `_get`, `_search`, `qbo_reports_*`) is planned, never run, by a script.
- The name isn't the only guard. While a script runs, `QboClient` refuses every request that isn't a GET or a `SELECT` query ([src/utils/read-scope.ts](../src/utils/read-scope.ts)). All requests must go through `QboClient`.
- Scripts run in QuickJS compiled to WebAssembly, with no network, filesystem, timers or credentials. Don't swap it for Node's `vm`, which is not a security boundary: one process serves many users.
- `src/__tests__/code-mode.test.ts` runs every read and applies every change against a fake QuickBooks.

Each run has 120 seconds, 100 tool calls (five at a time), 64 MB of memory and 200,000 result characters. Pass `timeoutMs` to lower the deadline.

The three `code-mode*.ts` files in `src/code-mode/` know nothing about QuickBooks. `src/code-mode/index.ts` connects them to this server's tools.
