// Chrome with a window and its private debugging pipe, or without the pipe.
/* oxlint-disable no-await-in-loop -- One browser and one step at a time. */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export function start(chrome, flags, profile, { pipe = true, env = {}, url = "about:blank" } = {}) {
  const child = spawn(
    chrome,
    [
      "--no-first-run",
      "--no-default-browser-check",
      ...flags,
      ...(pipe ? ["--remote-debugging-pipe"] : []),
      `--user-data-dir=${profile}`,
      url,
    ],
    {
      env: {
        HOME: profile,
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        TZ: "Asia/Tokyo",
        DISPLAY: process.env.DISPLAY,
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        ...env,
      },
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    },
  );
  const waiting = new Map();
  let rest = "";
  let last = 0;
  child.stdio[4].on("data", (data) => {
    const parts = (rest + data).split("\0");
    rest = parts.pop();
    for (const part of parts) {
      const { id, result, error } = JSON.parse(part);
      waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
      waiting.delete(id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      last += 1;
      waiting.set(last, resolve);
      child.stdio[3].write(`${JSON.stringify({ id: last, method, params })}\0`);
    });
  return {
    send,
    open: (address) => send("Target.createTarget", { url: address }),
    /** Waits until the worker of the unpacked extension runs, and returns its ID. */
    async extension(directory) {
      // Chrome derives the ID from the path when the manifest has no key.
      const hash = createHash("sha256").update(directory).digest("hex").slice(0, 32);
      const id = hash.replaceAll(/./gu, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
      for (let tries = 0; tries < 100; tries += 1) {
        const { targetInfos } = await send("Target.getTargets");
        if (targetInfos.some((target) => target.url.startsWith(`chrome-extension://${id}/`)))
          return id;
        await sleep(100);
      }
      throw new Error("No extension");
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await ended;
    },
  };
}
