import { openBrowse } from "./guest.mjs";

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

function check(ok) {
  if (!ok) throw new Error("Unavailable browser client");
}

// Only screenshots make a reply this long. The operation did end, so report that
// without its result. Browse prints the ID first.
function oversized(head) {
  const id = replyId.exec(head)?.[1];
  check(id);
  return { id: Number(id), result: { resultType: "complete", content: [], oversized: true } };
}

// The newline-delimited messages that browse prints.
async function* messages(stdout) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [];
  let head = "";
  let length = 0;
  const add = (part) => {
    if (head.length < 64) head += part.slice(0, 64);
    length += part.length;
    if (length > lineLimit) parts = [];
    else parts.push(part);
  };
  for await (const chunk of stdout) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    add(lines.shift());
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

// Requests can overlap. Browse answers each one by its ID, and a cancelled one
// not at all.
function connect(guest) {
  const input = guest.stdin.getWriter();
  input.closed.catch(ignore);
  const waiting = new Map();
  const lost = Promise.withResolvers();
  lost.promise.catch(ignore);
  async function read() {
    for await (const { id, result } of messages(guest.stdout)) {
      check(waiting.has(id) && result?.resultType === "complete");
      waiting.get(id)(result);
      waiting.delete(id);
    }
    // Nothing more will answer what is still open.
    throw new Error("Unavailable browser client");
  }
  read().catch(lost.reject);
  let last = 0;
  const send = (method, params, id) =>
    input.write(
      new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } }) + "\n",
      ),
    );
  return {
    call(name, args) {
      last += 1;
      const { promise, resolve } = Promise.withResolvers();
      waiting.set(last, resolve);
      const sent = send("tools/call", { name, arguments: args }, last);
      return { id: last, result: Promise.race([lost.promise, sent.then(() => promise)]) };
    },
    cancel: (id) => send("notifications/cancelled", { requestId: id, reason: "Stopped" }),
    close: () => input.close(),
  };
}

async function readTabs(client) {
  const { structuredContent, isError } = await client.call("tabs", { action: "list" }).result;
  check(!isError && Array.isArray(structuredContent?.tabs));
  return structuredContent.tabs;
}

async function listTabs(client) {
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
function shorten(address, rest = "") {
  const kept = address.replace(/[?#].*/u, "");
  return kept === address ? address + rest : kept;
}
const withoutQueries = (text) =>
  text.replaceAll(
    moved,
    (_, start, from, fromRest, to, toRest) =>
      `${start}${shorten(from, fromRest)} to ${shorten(to, toRest)}`,
  );

function render({ content, isError = false, oversized: cut = false }) {
  check(Array.isArray(content) && typeof isError === "boolean");
  // Browse starts with its own numbers for the tabs. The task has other handles.
  const whole = content
    .filter(({ type }) => type === "text")
    .map((part) => part.text)
    .join("\n")
    .replace(/^tab: \d+(?: \(also used: [\d, ]+\))?\n\n/u, "");
  const text = withoutQueries(whole);
  check(!isError || !relayLost.test(text));
  const all = content.filter(({ type }) => type === "image");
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

const later = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Browse stops the script and then no longer marks its tabs as busy. The script
// may have closed its first tab and gone on in another. A capture that a script
// started also marks its tab and would outlive the script, so end it. Keep
// asking. The task has its own limit for this.
async function idleTabs(client) {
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
function addressOf(address) {
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol)) return null;
  const kept = url.origin + url.pathname;
  return kept.length <= addressLimit ? kept : url.origin;
}

// The owner can watch the whole window, so put this tab in front.
async function show(client, tab) {
  const code = "await page.bringToFront()";
  const shown = client.call("execute", { tab, code, timeoutMs: showLimit }).result;
  await Promise.race([shown, later(showLimit)]).catch(ignore);
}

const byUse = (a, b) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed);
// The tab that the script used last. Browse marks every tab of a running script,
// but also the ones in captured, where an earlier script still captures something.
function usedTab(tabs, captured) {
  const used = tabs.filter(({ busy, tab }) => busy && !captured.has(tab));
  return used.toSorted(byUse)[0]?.tab;
}

// Follow a running script until it ends. A script that calls handoff() or
// demonstrate() would wait ten minutes for a person, who cannot come while it
// runs. Resolves to its message, or to nothing at the end. An earlier script can
// have left a request that nobody waits for.
const requestOf = (tab) => tab?.handoff?.startedAt;
async function follow(client, { front, ...known }) {
  const { target, earlier, captured, ended } = known;
  await Promise.race([later(followInterval), ended.promise]);
  if (ended.done) return null;
  const tabs = await readTabs(client).catch(() => []);
  const asking = tabs.find((tab) => requestOf(tab) && !earlier.has(requestOf(tab)));
  if (asking)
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
const askedOutcome = ({ message, address }, tabs) => ({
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

async function withClient({ container, lease }, action) {
  const guest = await openBrowse(container, lease);
  const client = connect(guest);
  try {
    return await action(client);
  } finally {
    client.close().catch(ignore);
    guest.exitCode.catch(ignore);
  }
}

export const openTabs = (guest) => withClient(guest, listTabs);
// Resolves to the number of its tab.
export const openPage = (guest, url) =>
  withClient(guest, async (client) => {
    const tab = await openTab(client, { url });
    await show(client, tab);
    return tab;
  });
// The address of the site that was used last, or null without one. Browse does not
// tell which tab is in front.
export const lastPage = (guest) =>
  withClient(guest, async (client) => {
    const tabs = await readTabs(client);
    const found = tabs.toSorted(byUse).map(({ url }) => addressOf(url));
    return found.find(Boolean) ?? null;
  });
// Also end what earlier scripts left running.
export const quietTabs = (guest) =>
  withClient(guest, async (client) => {
    await idleTabs(client);
    return listTabs(client);
  });

// Run one script in the browser of this container, exactly once. A lost client
// rejects. The script may then still have run. tab is the agent's choice. Without
// one the script goes on in the first tab of last that is still open. used of the
// outcome is that list for the next script.
export async function runScript({ container, lease, input: { script, tab, last = [] }, stop }) {
  return withClient({ container, lease }, async (client) => {
    async function lastTab() {
      if (last.length === 0) return undefined;
      const open = new Set((await readTabs(client)).map((one) => one.tab));
      return last.find((one) => open.has(one));
    }
    // Without a tab the first page.goto would open one in the background.
    const target = tab ?? (await lastTab()) ?? (await openTab(client));
    const outcome = (rest) => ({ used: [target], ...rest });
    const before = await readTabs(client);
    const earlier = new Set(before.map(requestOf));
    const captured = new Set(before.filter(({ busy }) => busy).map((one) => one.tab));
    await show(client, target);
    // Nothing was sent to a site yet. Await nothing from here to the listener.
    if (stop.aborted) return outcome({ stopped: true, tabs: await listTabs(client) });
    const running = client.call("execute", { tab: target, code: script, timeoutMs: scriptLimit });
    const stopped = Promise.withResolvers();
    const request = () => stopped.resolve(null);
    stop.addEventListener("abort", request, { once: true });
    const ended = { ...Promise.withResolvers(), done: false };
    const known = { target, earlier, captured, ended };
    const following = follow(client, { ...known, front: target });
    const asked = following.then((found) => ({ asked: found }));
    const result = await Promise.race([running.result, stopped.promise, asked]).finally(() => {
      stop.removeEventListener("abort", request);
      ended.done = true;
      ended.resolve();
    });
    const done = result && !("asked" in result);
    if (!done) await client.cancel(running.id);
    // What it still does in a tab would show there as a running script.
    await following;
    if (done) return outcome({ ...render(result), tabs: await listTabs(client) });
    const tabs = await idleTabs(client);
    if (!result) return outcome({ stopped: true, tabs });
    await show(client, result.asked.tab);
    // The person acts where the script asked. Such a tab can close itself.
    const used = [...new Set([result.asked.tab, target])];
    return outcome({ ...askedOutcome(result.asked, tabs), used });
  });
}

async function openTab(client, given = {}) {
  const opened = await client.call("tabs", {
    action: "new",
    keepVisible: true,
    keepOpen: true,
    ...given,
  }).result;
  const tab = opened.structuredContent?.tab;
  check(!opened.isError && Number.isSafeInteger(tab));
  return tab;
}
