/**
 * Change plans for code mode.
 *
 * A code_mode_execute script never changes anything in QuickBooks. When it calls
 * a tool that would, the exact call is queued here instead, and the caller gets
 * a plan id. code_mode_apply then runs those stored calls, in order, without
 * running the script again: what was reviewed is what happens, even if the data
 * the script read has changed since.
 *
 * Plans are in memory, per account. They outlive the request that made them,
 * because a person may take a while to say yes. A restart drops them, which
 * fails safe: an unknown plan id writes nothing.
 */
import { randomUUID } from "node:crypto";

export type PlanStepStatus = "pending" | "running" | "done" | "failed";

export interface PlannedCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface PlanStep extends PlannedCall {
  step: number;
  status: PlanStepStatus;
  output?: string;
}

export interface Plan {
  id: string;
  expiresAt: number;
  running: boolean;
  steps: PlanStep[];
}

export type StepOutcome = { ok: boolean; output: string };

/**
 * One tool's reply, kept for the report. A bulk tool lists what worked first
 * and what failed last, so a long reply is cut in the middle, and a failed
 * step keeps more: its record ids may be the only trace of a half-done move.
 */
const MAX_OUTPUT_CHARS = 4_000;
const MAX_FAILED_OUTPUT_CHARS = 50_000;

function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n... (${text.length - 2 * half} characters cut) ...\n${text.slice(-half)}`;
}

export class PlanStore {
  private readonly plans = new Map<string, Plan>();

  constructor(
    private readonly ttlMs = 60 * 60 * 1000,
    private readonly maxPlans = 20,
    private readonly now: () => number = Date.now,
  ) {}

  create(calls: readonly PlannedCall[]): Plan {
    this.sweep();
    for (const [id, plan] of this.plans) {
      if (this.plans.size < this.maxPlans) break;
      if (!plan.running) this.plans.delete(id);
    }
    const plan: Plan = {
      id: randomUUID(),
      expiresAt: this.now() + this.ttlMs,
      running: false,
      steps: calls.map((call, i) => ({ ...call, step: i + 1, status: "pending" })),
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  get(id: string): Plan | undefined {
    this.sweep();
    return this.plans.get(id);
  }

  private sweep(): void {
    for (const [id, plan] of this.plans) {
      if (!plan.running && plan.expiresAt <= this.now()) this.plans.delete(id);
    }
  }
}

export function countByTool(steps: readonly { tool: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { tool } of steps) counts[tool] = (counts[tool] ?? 0) + 1;
  return counts;
}

/** Steps that repeat an earlier step's tool and arguments exactly. */
export function repeatedSteps(steps: readonly PlanStep[]): number[] {
  const seen = new Set<string>();
  return steps.flatMap(({ tool, args, step }) => {
    const key = JSON.stringify([tool, args]);
    if (seen.has(key)) return [step];
    seen.add(key);
    return [];
  });
}

/**
 * Run the plan's pending steps one at a time. Stops at the first failure and
 * never retries: a failed write may still have landed. Also stops before the
 * next step once `shouldStop` says so (deadline, or the client went away), but
 * a step that has started is always awaited, never cut off half way.
 */
export async function applyPlan(
  plan: Plan,
  runStep: (step: PlanStep) => Promise<StepOutcome>,
  shouldStop: () => boolean,
): Promise<void> {
  plan.running = true;
  try {
    for (const step of plan.steps) {
      if (step.status !== "pending") continue;
      if (shouldStop()) return;
      step.status = "running";
      let outcome: StepOutcome;
      try {
        outcome = await runStep(step);
      } catch (err) {
        outcome = { ok: false, output: err instanceof Error ? err.message : String(err) };
      }
      step.status = outcome.ok ? "done" : "failed";
      step.output = cutMiddle(outcome.output, outcome.ok ? MAX_OUTPUT_CHARS : MAX_FAILED_OUTPUT_CHARS);
      if (!outcome.ok) return;
    }
  } finally {
    plan.running = false;
  }
}
