import * as v from "valibot";
import { accounts, signIn } from "../mcp/tools.ts";

// As many tabs as a reply lists.
const tabs = 100;
const tab = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
// Pateat's two questions to this side. Anything else is for Recludat.
const question = v.union([
  v.strictObject({ op: v.literal("accounts") }),
  v.strictObject({ op: v.literal("notice"), tab, notice: v.null() }),
  v.strictObject({ op: v.literal("notice"), tab, named: accounts, notice: signIn }),
]);

/** A question with one of these names, which can still be malformed. */
export interface Question {
  op: "accounts" | "notice";
  tab?: unknown;
}
/** Null refuses a question that Pateat would not ask. */
export type Answer = { accounts?: string[] } | null;
export function isQuestion(body: unknown): body is Question {
  const op = (body as Partial<Question> | null)?.op;
  return op === "accounts" || op === "notice";
}

// The order says nothing.
const listed = (ids: string[]) => JSON.stringify([...new Set(ids)].toSorted());

// Pateat says when a login ends. If it stops without a word, the agent must not
// wait for that login for good. A login can wait ten minutes for a code, and
// without a limit for a person.
const longest = 15 * 60 * 1000;

type Notice = v.InferOutput<typeof signIn>;
interface Waiting {
  named: string;
  notice: Notice;
  offered: { id: string }[];
  at: number;
}
// Which vault items the agent named for a task, and what Pateat tells about the
// sign-in of each tab. The vault itself decides nothing here: a name is only a
// wish, and Pateat checks that the item belongs to the site.
export function namedAccounts(sql: SqlStorage, clock: () => number) {
  // By Chrome's number of the tab, for the current browser only.
  const waiting = new Map<unknown, Waiting>();
  const runs = ({ notice, at }: Waiting) =>
    notice.state === "running" && !notice.reason && clock() - at < longest;
  const stored = () =>
    sql.exec<{ named: string }>("SELECT named FROM accounts").toArray()[0]?.named ?? "[]";
  return {
    name: (ids: string[]) =>
      void sql.exec("INSERT OR REPLACE INTO accounts VALUES (1, ?)", listed(ids)),
    // A new browser uses the same numbers for other tabs.
    forget: () => waiting.clear(),
    // A sign-in that worked is news until the next operation, which can sign out or
    // go to another site.
    forgetSignedIn() {
      for (const [id, { notice }] of waiting) if (notice.state === "signed_in") waiting.delete(id);
    },
    // Whether Pateat signs in without needing anybody, also in a tab that a page
    // opened after the script.
    signsIn: () => [...waiting.values()].some(runs),
    // Null refuses a question that Pateat would not ask.
    answer(body: Question): Answer {
      const { success, output } = v.safeParse(question, body);
      if (!success) {
        // What it told of the tab before is no longer true either way.
        if (body.op === "notice") waiting.delete(body.tab);
        return null;
      }
      if (output.op === "accounts") return { accounts: JSON.parse(stored()) };
      const before = waiting.get(output.tab);
      // Pateat says this also when the tab goes on to its next page, which does not
      // undo a sign-in.
      if (output.notice === null && before?.notice.state === "signed_in") return {};
      waiting.delete(output.tab);
      if (output.notice === null) return {};
      const { notice: given } = output;
      // Only a state that lets the agent choose has accounts.
      const { accounts: offered = [], ...rest } = { accounts: undefined, ...given };
      // Pateat sends an empty list with some of the other states.
      const chooses = given.state === "choose_account" || given.state === "unknown_account";
      const told = chooses ? given : (rest as Notice);
      // The same login, told again, does not get more time.
      const again = told.state === "running" && !told.reason;
      const same = before && again && runs(before);
      const at = same ? before.at : clock();
      waiting.set(output.tab, { named: listed(output.named), notice: told, offered, at });
      if (waiting.size > tabs) waiting.delete(waiting.keys().next().value);
      return {};
    },
    // Null also if the agent has named accounts since then that answer it. Pateat
    // speaks again only when the page does, so keep every other notice.
    signIn(id: number): Notice | null {
      const found = waiting.get(id);
      if (!found) return null;
      const { notice } = found;
      const { state } = notice;
      if (notice.state === "running" && !notice.reason && !runs(found)) return null;
      const now = stored();
      if (found.named === now) return found.notice;
      const answered =
        state === "unknown_account" || found.offered.some((item) => now.includes(item.id));
      return answered ? null : found.notice;
    },
  };
}
export type NamedAccounts = ReturnType<typeof namedAccounts>;
