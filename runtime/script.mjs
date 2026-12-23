import { openBrowse } from "./guest.mjs";

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "lustret", version: "1.0.0" },
};
// The limits of one reply in the public contract.
const textLimit = 128 * 1024;
const imageLimit = 4 * 1024 * 1024;
const images = 4;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
// Everything one client may print, so that a page cannot fill the memory.
const outputLimit = 32 * 1024 * 1024;
// The task stops a script earlier. Without this browse stops it after a minute.
const scriptLimit = 15 * 60 * 1000;
const pollInterval = 250;

const ignore = () => {};

function check(ok) {
  if (!ok) throw new Error("Unavailable browser client");
}

// The newline-delimited messages that browse prints.
async function* messages(stdout) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let received = 0;
  let parts = [];
  for await (const chunk of stdout) {
    received += chunk.byteLength;
    check(received <= outputLimit);
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    parts.push(lines.shift());
    for (const line of lines) {
      yield JSON.parse(parts.join(""));
      parts = [line];
    }
  }
  check(parts.join("") === "" && decoder.decode() === "");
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

async function listTabs(client) {
  const { structuredContent, isError } = await client.call("tabs", { action: "list" }).result;
  check(!isError && Array.isArray(structuredContent?.tabs));
  return structuredContent.tabs.map(({ tab, title, busy }) => {
    check(Number.isSafeInteger(tab) && typeof title === "string" && typeof busy === "boolean");
    return { id: tab, title, busy };
  });
}

function render({ content, isError = false }) {
  check(Array.isArray(content) && typeof isError === "boolean");
  // Browse starts with its own number for the tab. The task has other handles.
  const text = content
    .filter(({ type }) => type === "text")
    .map((part) => part.text)
    .join("\n")
    .replace(/^tab: \d+\n\n/u, "");
  const all = content.filter(({ type }) => type === "image");
  const screenshots = all
    .filter(({ data, mimeType }) => imageTypes.has(mimeType) && data.length <= imageLimit)
    .slice(0, images)
    .map(({ data, mimeType }) => ({ data, mimeType }));
  return {
    failed: isError,
    // Only managed Pateat can tell, and it is not connected yet.
    personNeeded: false,
    text: text.slice(0, textLimit).toWellFormed(),
    truncated: text.length > textLimit || screenshots.length < all.length,
    screenshots,
  };
}

const later = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Browse stops the script and then no longer marks the tab as busy. Keep
// asking. The task has its own limit for this.
async function idleTabs(client, tab) {
  const tabs = await listTabs(client);
  if (!tabs.find(({ id }) => id === tab)?.busy) return tabs;
  await later(pollInterval);
  return idleTabs(client, tab);
}

// Run one script in the browser of this container, exactly once. A lost client
// rejects. The script may then still have run.
export async function runScript({ container, lease, input: { script, tab }, stop }) {
  const guest = await openBrowse(container, lease);
  const client = connect(guest);
  try {
    // Without a tab the first page.goto would open one in the background.
    const target = tab ?? (await openTab(client));
    // Nothing was sent to a site yet.
    if (stop.aborted) return { stopped: true, tabs: await listTabs(client) };
    const running = client.call("execute", { tab: target, code: script, timeoutMs: scriptLimit });
    const stopped = Promise.withResolvers();
    const request = () => stopped.resolve(null);
    stop.addEventListener("abort", request, { once: true });
    const result = await Promise.race([running.result, stopped.promise]);
    stop.removeEventListener("abort", request);
    if (result) return { ...render(result), tabs: await listTabs(client) };
    await client.cancel(running.id);
    return { stopped: true, tabs: await idleTabs(client, target) };
  } finally {
    client.close().catch(ignore);
    guest.exitCode.catch(ignore);
  }
}

async function openTab(client) {
  const opened = await client.call("tabs", { action: "new", keepVisible: true, keepOpen: true })
    .result;
  const tab = opened.structuredContent?.tab;
  check(!opened.isError && Number.isSafeInteger(tab));
  return tab;
}
