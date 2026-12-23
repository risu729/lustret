// Why the runtime did not admit a call. The public Worker turns the reason
// into a sentence for the agent. Nothing ran because of a refused call.
export class Refusal extends Error {
  constructor(reason, operation) {
    super("Unavailable operation");
    this.reason = reason;
    // Only for unknown_outcome: the operation to name in repeats.
    if (operation) this.operation = operation;
  }
}

export function admitIf(ok, reason) {
  if (!ok) throw new Refusal(reason);
}
