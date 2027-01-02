import type { Refusal as Refused } from "../mcp/tools.ts";

export type Reason = Refused["refused"];
interface More {
  operation?: string | undefined;
  holder?: string | null | undefined;
  cause?: unknown;
}
// Why the runtime did not admit a call. The public side (mcp/server.ts) turns the reason
// into a sentence for the agent. Nothing ran because of a refused call.
export class Refusal extends Error {
  readonly reason: Reason;
  /** Only for unknown_outcome: the operation to name in repeats. */
  readonly operation: string | undefined;
  /** Only for profile_in_use: the task that has the profile. */
  readonly holder: string | null | undefined;
  constructor(reason: Reason, { operation, holder, cause }: More = {}) {
    super("Unavailable operation", { cause });
    this.reason = reason;
    this.operation = operation;
    this.holder = holder;
  }
}

export function admitIf(ok: unknown, reason: Reason): asserts ok {
  if (!ok) throw new Refusal(reason);
}
