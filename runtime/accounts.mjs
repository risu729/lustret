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

// Pateat says when a login ends. If it stops without a word, the agent must not
// wait for that login for good. A login can wait ten minutes for a code, and
// without a limit for a person.
const longest = 15 * 60 * 1000;

// Which vault items the agent named for a task, and what Pateat tells about the
// sign-in of each tab. The vault itself decides nothing here: a name is only a
// wish, and Pateat checks that the item belongs to the site.
export function namedAccounts(sql, clock) {
  // One JSON list. It outlives the browser, as the task does.
  sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), named TEXT NOT NULL
  )`);
  // By Chrome's number of the tab, for the current browser only.
  const waiting = new Map();
  const runs = ({ notice, at }) =>
    notice.state === "running" && !notice.reason && clock() - at < longest;
  const stored = () => sql.exec("SELECT named FROM accounts").toArray()[0]?.named ?? "[]";
  return {
    name: (ids) => void sql.exec("INSERT OR REPLACE INTO accounts VALUES (1, ?)", listed(ids)),
    // A new browser uses the same numbers for other tabs.
    forget: () => waiting.clear(),
    // Whether Pateat signs in without needing anybody, also in a tab that a page
    // opened after the script.
    signsIn: () => [...waiting.values()].some(runs),
    // Null refuses a question that Pateat would not ask.
    answer(body) {
      const { success, output } = v.safeParse(question, body);
      if (!success) {
        // What it told of the tab before is no longer true either way.
        if (body.op === "notice") waiting.delete(body.tab);
        return null;
      }
      if (output.op === "accounts") return { accounts: JSON.parse(stored()) };
      const before = waiting.get(output.tab);
      waiting.delete(output.tab);
      if (output.notice === null) return {};
      const { accounts: offered = [], ...told } = output.notice;
      const chooses = told.state === "choose_account" || told.state === "unknown_account";
      const notice = chooses ? output.notice : told;
      // The same login, told again, does not get more time.
      const same = before && runs(before) && told.state === "running" && !told.reason;
      const at = same ? before.at : clock();
      waiting.set(output.tab, { named: listed(output.named), notice, offered, at });
      if (waiting.size > tabs) waiting.delete(waiting.keys().next().value);
      return {};
    },
    // Null also if the agent has named accounts since then that answer it. Pateat
    // speaks again only when the page does, so keep every other notice.
    signIn(id) {
      const found = waiting.get(id);
      if (!found) return null;
      const { state, reason } = found.notice;
      if (state === "running" && !reason && !runs(found)) return null;
      const now = stored();
      if (found.named === now) return found.notice;
      const answered =
        state === "unknown_account" || found.offered.some((item) => now.includes(item.id));
      return answered ? null : found.notice;
    },
  };
}
