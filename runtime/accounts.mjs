import * as v from "valibot";
import { accounts, signIn } from "../mcp/tools.mjs";

// As many tabs as a reply lists.
const tabs = 100;
const tab = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
// Pateat's two questions to this side. Anything else is for Recludat.
const question = v.union([
  v.strictObject({ op: v.literal("accounts") }),
  v.strictObject({ op: v.literal("notice"), tab, notice: v.null() }),
  v.strictObject({ op: v.literal("notice"), tab, named: accounts, notice: signIn }),
]);

export const isQuestion = (body) => body?.op === "accounts" || body?.op === "notice";

// The order says nothing.
const listed = (ids) => JSON.stringify([...new Set(ids)].toSorted());

// Which vault items the agent named for a task, and why a sign-in waits. The
// vault itself decides nothing here: a name is only a wish, and Pateat checks
// that the item belongs to the site.
export function namedAccounts(sql) {
  // One JSON list. It outlives the browser, as the task does.
  sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), named TEXT NOT NULL
  )`);
  // By Chrome's number of the tab, for the current browser only.
  const waiting = new Map();
  const stored = () => sql.exec("SELECT named FROM accounts").toArray()[0]?.named ?? "[]";
  return {
    name: (ids) => void sql.exec("INSERT OR REPLACE INTO accounts VALUES (1, ?)", listed(ids)),
    // A new browser uses the same numbers for other tabs.
    forget: () => waiting.clear(),
    // Null refuses a question that Pateat would not ask.
    answer(body) {
      const { success, output } = v.safeParse(question, body);
      if (!success) return null;
      if (output.op === "accounts") return { accounts: JSON.parse(stored()) };
      waiting.delete(output.tab);
      if (output.notice === null) return {};
      waiting.set(output.tab, { named: listed(output.named), notice: output.notice });
      if (waiting.size > tabs) waiting.delete(waiting.keys().next().value);
      return {};
    },
    // Null also if the agent has named accounts since then that answer it. Pateat
    // speaks again only when the page does, so keep every other notice.
    signIn(id) {
      const found = waiting.get(id);
      const now = stored();
      if (!found || found.named === now) return found?.notice ?? null;
      const { state, accounts: offered } = found.notice;
      const answered = state === "unknown_account" || offered.some((item) => now.includes(item.id));
      return answered ? null : found.notice;
    },
  };
}
