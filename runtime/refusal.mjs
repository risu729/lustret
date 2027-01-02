// Why the runtime did not admit a call. The public side (mcp/server.mjs) turns the reason
// into a sentence for the agent. Nothing ran because of a refused call.
export class Refusal extends Error {
  constructor(reason, { operation, holder, cause } = {}) {
    super("Unavailable operation", { cause });
    this.reason = reason;
    // Only for unknown_outcome: the operation to name in repeats.
    this.operation = operation;
    // Only for profile_in_use: the task that has the profile.
    this.holder = holder;
  }
}

export function admitIf(ok, reason) {
  if (!ok) throw new Refusal(reason);
}
