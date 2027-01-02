import { type Executor, openBrowse, type Piped } from "./guest.ts";

/** An open tab of the browser, by Chrome's number. */
export interface Tab {
  id: number;
  title: string;
  busy: boolean;
}
export type Tabs = Tab[];
/** What browse tells of a tab. */
interface Listed {
  tab: number;
  title: string;
  url: string;
  busy: boolean;
  lastUsed: string;
  handoff?: { startedAt: string; message: unknown };
}
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface Result {
  resultType: string;
  content?: unknown;
  isError?: unknown;
  oversized?: boolean;
  structuredContent?: { tab?: unknown; tabs?: unknown };
}
interface Reply {
  id: number;
  result?: Result;
}
export interface Screenshot {
  data: string;
  mimeType: string;
}
/** How a script ended, within the limits of the public contract. */
export interface Outcome {
  stopped?: false;
  failed: boolean;
  personNeeded: boolean;
  message?: string;
  address?: string | null;
  text: string;
  truncated: boolean;
  screenshots: Screenshot[];
  tabs: Tabs;
  /** The tabs in which a script without a choice goes on. */
  used: number[];
}
/** How another operation ended, without anything for the agent to read. */
export interface Acted {
  stopped?: false;
  failed: boolean;
  personNeeded: boolean;
  tabs: Tabs;
  used?: number[];
  message?: undefined;
  address?: undefined;
  text?: undefined;
}
/** A script that ended when it was asked to stop, in a browser that goes on. */
export interface Stopped {
  stopped: true;
  tabs: Tabs;
  used?: number[];
}

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "lustret", version: "1.0.0" },
};
// The limits of one reply in the public contract.
const textLimit = 128 * 1024;
// What the owner reads about the reason.
const messageLimit = 2000;
const addressLimit = 2000;
const imageLimit = 4 * 1024 * 1024;
const images = 4;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
// The longest reply to read, so that a page cannot fill the memory.
const lineLimit = 32 * 1024 * 1024;
const replyId = /^\{"jsonrpc":"2\.0","id":(\d+),/u;
// What browse answers when it lost the relay. The script may have run.
const relayLost = /^execute failed: the browse relay at /u;
// The task stops a script earlier. Without this browse stops it after a minute.
const scriptLimit = 15 * 60 * 1000;
const showLimit = 5000;
const pollInterval = 250;
const followInterval = 1000;

const ignore = () => {};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable browser client");
}

// Only screenshots make a reply this long. The operation did end, so report that
// without its result. Browse prints the ID first.
function oversized(head: string): Reply {
  const id = replyId.exec(head)?.[1];
  check(id);
  return { id: Number(id), result: { resultType: "complete", content: [], oversized: true } };
}

// The newline-delimited messages that browse prints.
async function* messages(stdout: ReadableStream<Uint8Array>): AsyncGenerator<Reply> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts: string[] = [];
  let head = "";
  let length = 0;
  const add = (part: string) => {
    if (head.length < 64) head += part.slice(0, 64);
    length += part.length;
    if (length > lineLimit) parts = [];
    else parts.push(part);
  };
  for await (const chunk of stdout) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    add(lines.shift() ?? "");
    for (const line of lines) {
      yield length > lineLimit ? oversized(head) : JSON.parse(parts.join(""));
      parts = [];
      head = "";
      length = 0;
      add(line);
    }
  }
  check(length === 0 && decoder.decode() === "");
}

type Client = ReturnType<typeof connect>;
// Requests can overlap. Browse answers each one by its ID, and a cancelled one
// not at all.
function connect(guest: Piped) {
  const input = guest.stdin.getWriter();
  input.closed.catch(ignore);
  const waiting = new Map<number, (result: Result) => void>();
  const lost = Promise.withResolvers<never>();
  lost.promise.catch(ignore);
  async function read() {
    for await (const { id, result } of messages(guest.stdout)) {
      const answer = waiting.get(id);
      check(answer && result?.resultType === "complete");
      answer(result);
      waiting.delete(id);
    }
    // Nothing more will answer what is still open.
    throw new Error("Unavailable browser client");
  }
  read().catch(lost.reject);
  let last = 0;
  const send = (method: string, params: object, id?: number) =>
    input.write(
      new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } }) + "\n",
      ),
    );
  return {
    call(name: string, args: object) {
      last += 1;
      const { promise, resolve } = Promise.withResolvers<Result>();
      waiting.set(last, resolve);
      const sent = send("tools/call", { name, arguments: args }, last);
      return { id: last, result: Promise.race([lost.promise, sent.then(() => promise)]) };
    },
    cancel: (id: number) => send("notifications/cancelled", { requestId: id, reason: "Stopped" }),
    close: () => input.close(),
  };
}

async function readTabs(client: Client) {
  const { structuredContent, isError } = await client.call("tabs", { action: "list" }).result;
  check(!isError && Array.isArray(structuredContent?.tabs));
  return structuredContent.tabs as Listed[];
}

async function listTabs(client: Client): Promise<Tabs> {
  const tabs = await readTabs(client);
  return tabs.map(({ tab, title, busy }) => {
    check(Number.isSafeInteger(tab) && typeof title === "string" && typeof busy === "boolean");
    return { id: tab, title, busy };
  });
}

// Browse adds in one line where the page has gone, with the start of each whole
// address. The query of a login can hold a key, and the script did not ask for it.
// An address of the scheme data: can have spaces.
const clipped = String.raw`(\n… \[truncated \d+ characters\])?`;
const moved = new RegExp(
  String.raw`^(Page: moved from )(.+?)${clipped} to (.+?)${clipped}(?=; |\n|$)`,
  "gmu",
);
function shorten(address: string, rest = "") {
  const kept = address.replace(/[?#].*/u, "");
  return kept === address ? address + rest : kept;
}
const withoutQueries = (text: string) =>
  text.replaceAll(
    moved,
    (
      _,
      start: string,
      from: string,
      fromRest: string | undefined,
      to: string,
      toRest: string | undefined,
    ) => `${start}${shorten(from, fromRest)} to ${shorten(to, toRest)}`,
  );

function render({ content, isError = false, oversized: cut = false }: Result) {
  check(Array.isArray(content) && typeof isError === "boolean");
  const given = content as Content[];
  // Browse starts with its own numbers for the tabs. The task has other handles.
  const whole = given
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .replace(/^tab: \d+(?: \(also used: [\d, ]+\))?\n\n/u, "");
  const text = withoutQueries(whole);
  check(!isError || !relayLost.test(text));
  const all = given.filter((part) => part.type === "image");
  const screenshots = all
    .filter(({ data, mimeType }) => imageTypes.has(mimeType) && data.length <= imageLimit)
    .slice(0, images)
    .map(({ data, mimeType }) => ({ data, mimeType }));
  return {
    failed: isError,
    // A script that asks for a person does not get here. Managed Pateat can tell
    // too, but it is not connected yet.
    personNeeded: false,
    text: text.slice(0, textLimit).toWellFormed(),
    truncated: cut || text.length > textLimit || screenshots.length < all.length,
    screenshots,
  };
}

const later = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

// Browse stops the script and then no longer marks its tabs as busy. The script
// may have closed its first tab and gone on in another. A capture that a script
// started also marks its tab and would outlive the script, so end it. Keep
// asking. The task has its own limit for this.
async function idleTabs(client: Client): Promise<Tabs> {
  const tabs = await listTabs(client);
  const busy = tabs.filter((tab) => tab.busy);
  if (busy.length === 0) return tabs;
  await Promise.all(
    busy.flatMap(({ id }) =>
      ["network", "recording"].map(
        (name) => client.call(name, { tab: id, action: "cancel" }).result,
      ),
    ),
  );
  await later(pollInterval);
  return idleTabs(client);
}

// Where the owner can go on after a restart. The rest of an address can hold what
// was typed or a key, so it is not kept.
function addressOf(address: string) {
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol)) return null;
  const kept = url.origin + url.pathname;
  return kept.length <= addressLimit ? kept : url.origin;
}

// The owner can watch the whole window, so put this tab in front.
async function show(client: Client, tab: number) {
  const code = "await page.bringToFront()";
  const shown = client.call("execute", { tab, code, timeoutMs: showLimit }).result;
  await Promise.race([shown, later(showLimit)]).catch(ignore);
}

const byUse = (a: Listed, b: Listed) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed);
// The tab that the script used last. Browse marks every tab of a running script,
// but also the ones in captured, where an earlier script still captures something.
function usedTab(tabs: Listed[], captured: Set<number>) {
  const used = tabs.filter(({ busy, tab }) => busy && !captured.has(tab));
  return used.toSorted(byUse)[0]?.tab;
}

// Follow a running script until it ends. A script that calls handoff() or
// demonstrate() would wait ten minutes for a person, who cannot come while it
// runs. Resolves to its message, or to nothing at the end. An earlier script can
// have left a request that nobody waits for.
const requestOf = (tab: Listed) => tab.handoff?.startedAt;
interface Followed {
  front: number;
  target: number;
  earlier: Set<string | undefined>;
  captured: Set<number>;
  ended: { promise: Promise<void>; done: boolean };
}
interface Asked {
  tab: number;
  message: string;
  address: string | null;
}
async function follow(client: Client, { front, ...known }: Followed): Promise<Asked | null> {
  const { target, earlier, captured, ended } = known;
  await Promise.race([later(followInterval), ended.promise]);
  if (ended.done) return null;
  const tabs = await readTabs(client).catch(() => []);
  const asking = tabs.find((tab) => requestOf(tab) && !earlier.has(requestOf(tab)));
  if (asking?.handoff)
    return {
      tab: asking.tab,
      message: String(asking.handoff.message),
      address: addressOf(asking.url),
    };
  const used = usedTab(tabs, captured) ?? front;
  // Browse runs nothing else in the script's first tab before the script ends.
  if (used === front || used === target || ended.done) return follow(client, { ...known, front });
  await show(client, used);
  return follow(client, { ...known, front: used });
}
const askedOutcome = ({ message, address }: Asked, tabs: Tabs) => ({
  failed: false,
  personNeeded: true,
  message: message.slice(0, messageLimit).toWellFormed(),
  address,
  text: `The script asked for a person and was stopped there: ${message}`
    .slice(0, textLimit)
    .toWellFormed(),
  truncated: false,
  screenshots: [],
  tabs,
});

/** The container of a browser, for as long as its task has it. */
interface Guest {
  container: Executor;
  lease: AbortSignal;
}
async function withClient<Value>(
  { container, lease }: Guest,
  action: (client: Client) => Promise<Value>,
) {
  const guest = await openBrowse(container, lease);
  const client = connect(guest);
  try {
    return await action(client);
  } finally {
    client.close().catch(ignore);
    guest.exitCode.catch(ignore);
  }
}

export const openTabs = (guest: Guest) => withClient(guest, listTabs);
export const openPage = (guest: Guest, url: string) =>
  withClient(guest, async (client) => show(client, await openTab(client, { url })));
// The address of the site that was used last, or null without one. Browse does not
// tell which tab is in front.
export const lastPage = (guest: Guest) =>
  withClient(guest, async (client) => {
    const tabs = await readTabs(client);
    const found = tabs.toSorted(byUse).map(({ url }) => addressOf(url));
    return found.find(Boolean) ?? null;
  });
// Also end what earlier scripts left running.
export const quietTabs = (guest: Guest) =>
  withClient(guest, async (client) => {
    await idleTabs(client);
    return listTabs(client);
  });

/** A script, and the tab that the agent chose for it. */
export interface Input {
  script: string;
  tab?: number | null | undefined;
  last?: number[];
  humanInput?: boolean;
}
// Run one script in the browser of this container, exactly once. A lost client
// rejects. The script may then still have run. tab is the agent's choice. Without
// one the script goes on in the first tab of last that is still open. used of the
// outcome is that list for the next script.
export async function runScript({
  container,
  lease,
  input: { script, tab, last = [], humanInput = false },
  stop,
}: Guest & { input: Input; stop: AbortSignal }): Promise<Outcome | Stopped> {
  return withClient({ container, lease }, async (client): Promise<Outcome | Stopped> => {
    async function lastTab() {
      if (last.length === 0) return undefined;
      const open = new Set((await readTabs(client)).map((one) => one.tab));
      return last.find((one) => open.has(one));
    }
    // Without a tab the first page.goto would open one in the background.
    const target = tab ?? (await lastTab()) ?? (await openTab(client));
    const outcome = <Rest extends object>(rest: Rest) => ({ used: [target], ...rest });
    const before = await readTabs(client);
    const earlier = new Set(before.map(requestOf));
    const captured = new Set(before.filter(({ busy }) => busy).map((one) => one.tab));
    if (!(await pace(client, humanInput))) {
      const content = [{ type: "text", text: "The script did not run. Try it again." }];
      const failed = render({ resultType: "complete", content, isError: true });
      return outcome({ ...failed, tabs: await listTabs(client) });
    }
    await show(client, target);
    // Nothing was sent to a site yet. Await nothing from here to the listener.
    if (stop.aborted) return outcome({ stopped: true as const, tabs: await listTabs(client) });
    const running = client.call("execute", { tab: target, code: script, timeoutMs: scriptLimit });
    const stopped = Promise.withResolvers<null>();
    const request = () => stopped.resolve(null);
    stop.addEventListener("abort", request, { once: true });
    const ended = { ...Promise.withResolvers<void>(), done: false };
    const known = { target, earlier, captured, ended };
    const following = follow(client, { ...known, front: target });
    const asked = following.then((found) => ({ asked: found }));
    const result = await Promise.race([running.result, stopped.promise, asked]).finally(() => {
      stop.removeEventListener("abort", request);
      ended.done = true;
      ended.resolve();
    });
    const done = result && !("asked" in result) ? result : null;
    if (!done) await client.cancel(running.id);
    // What it still does in a tab would show there as a running script.
    await following;
    if (done) return outcome({ ...render(done), tabs: await listTabs(client) });
    const tabs = await idleTabs(client);
    const person = result && "asked" in result ? result.asked : null;
    if (!person) return outcome({ stopped: true as const, tabs });
    await show(client, person.tab);
    // The person acts where the script asked. Such a tab can close itself.
    const used = [...new Set([person.tab, target])];
    return outcome({ ...askedOutcome(person, tabs), used });
  });
}

// Whether browse moves the pointer and types like a person. Its extension keeps the
// setting for the next script, and starts with it on, so set it each time. Resolves
// to whether it is set. Only the list of the tabs waits for an extension that has
// just lost its connection.
async function pace(client: Client, humanInput: boolean) {
  const set = { humanInput: humanInput ? "on" : "off" };
  const attempt = async () => {
    const answer = client.call("settings", { set }).result;
    const given = await Promise.race([answer, later(showLimit)]);
    return given !== undefined && !given.isError;
  };
  if (await attempt()) return true;
  await readTabs(client);
  return attempt();
}

async function openTab(client: Client, given: { url?: string } = {}) {
  const opened = await client.call("tabs", {
    action: "new",
    keepVisible: true,
    keepOpen: true,
    ...given,
  }).result;
  const tab = opened.structuredContent?.tab;
  check(!opened.isError && typeof tab === "number" && Number.isSafeInteger(tab));
  return tab;
}
