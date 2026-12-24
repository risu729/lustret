// Start one Chrome with a private debugging pipe, as the guest supervisor does.
// key is the pin of the synthetic certificate that the trial's sites use.
import { spawn } from "node:child_process";
import { once } from "node:events";

export async function launch(executable, profile, { key, flags = [] }) {
  const chrome = spawn(
    executable,
    [
      "--headless",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      `--ignore-certificate-errors-spki-list=${key}`,
      ...flags,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const exited = once(chrome, "exit");
  const [, , , commands, replies] = chrome.stdio;
  commands.on("error", () => {});
  const waiting = new Map();
  const listeners = new Set();
  let last = 0;
  let rest = Buffer.alloc(0);
  replies.on("data", (bytes) => {
    rest = Buffer.concat([rest, bytes]);
    for (let end = rest.indexOf(0); end !== -1; end = rest.indexOf(0)) {
      const message = JSON.parse(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      if (message.id) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      } else for (const listener of listeners) listener(message);
    }
  });
  chrome.once("exit", () => {
    for (const { reject } of waiting.values()) reject(new Error("Chrome ended"));
  });
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      last += 1;
      waiting.set(last, { resolve, reject });
      commands.write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
    });

  async function evaluate(sessionId, action) {
    const { result, exceptionDetails } = await send(
      "Runtime.evaluate",
      { expression: `(${action})()`, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception.description);
    return result.value;
  }

  // Open an address in a new tab and wait until it has loaded. A frame of
  // another site runs in its own process and has its own session.
  async function open(url) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const loaded = Promise.withResolvers();
    let frame;
    function listener({ sessionId: from, method, params }) {
      if (from !== sessionId) return;
      if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe")
        frame = params.sessionId;
      if (method === "Page.loadEventFired") loaded.resolve();
    }
    listeners.add(listener);
    const call = (method, params) => send(method, params, sessionId);
    await call("Page.enable");
    await call("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    const { errorText } = await call("Page.navigate", { url });
    if (errorText) throw new Error(errorText);
    await loaded.promise;
    listeners.delete(listener);
    return {
      call,
      evaluate: (action) => evaluate(sessionId, action),
      evaluateFrame: (action) => evaluate(frame, action),
    };
  }

  return {
    send,
    open,
    pid: chrome.pid,
    version: async () => (await send("Browser.getVersion")).product,
    async close() {
      await send("Browser.close");
      const [code, signal] = await exited;
      if (code !== 0) throw new Error(`Chrome ended with ${code ?? signal}`);
    },
    async kill() {
      chrome.kill("SIGKILL");
      await exited;
    },
  };
}
