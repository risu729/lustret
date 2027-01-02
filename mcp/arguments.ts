import * as v from "valibot";

// What is wrong with the arguments of a call, for the agent that sent them. An argument
// can be a script or a password, so the text has the name of an argument and the rule
// that it breaks, but never its value. Valibot's own texts quote the value.

// An agent can send any text as the name of an argument.
const plainName = /^[A-Za-z]\w{0,39}$/;
// One list can have thousands of wrong entries.
const shown = 10;

const counted = ({ input, requirement }: v.BaseIssue<unknown>) => {
  const unit = Array.isArray(input) ? ["entry", "entries"] : ["character", "characters"];
  return `${String(requirement)} ${unit[requirement === 1 ? 0 : 1]}`;
};

// The rule for an issue whose schema has no message of its own.
function rule(issue: v.BaseIssue<unknown>) {
  const { type, kind, expected, requirement } = issue;
  if (type === "strict_object" && issue.path)
    return expected === "never" ? "unknown key" : "missing";
  if (kind === "schema") return `must be ${expected}`;
  if (type === "min_length") return `must have at least ${counted(issue)}`;
  if (type === "max_length") return `must have at most ${counted(issue)}`;
  if (type === "min_value") return `must be at least ${String(requirement)}`;
  if (type === "max_value") return `must be at most ${String(requirement)}`;
  if (type === "integer" || type === "safe_integer") return "must be a whole number";
  return "has a wrong form";
}

function explain({ path, message }: v.BaseIssue<unknown>) {
  const names = (path ?? []).map(({ key }) =>
    typeof key === "number" || plainName.test(String(key)) ? key : "(invalid name)",
  );
  return `${names.join(".") || "arguments"}: ${message}`;
}

/** Checks the arguments of a tool, and says what is wrong with them without a value. */
export function checkArguments<S extends v.GenericSchema>(schema: S, input: unknown) {
  // Replaces every text of Valibot's. The messages in the schemas stay.
  const result = v.safeParse(schema, input, { message: rule });
  if (result.success) return { value: result.output };
  const { issues } = result;
  const parts = issues.slice(0, shown).map(explain);
  if (issues.length > shown) parts.push(`and ${issues.length - shown} more`);
  return { issues, reason: parts.join("; ") };
}
