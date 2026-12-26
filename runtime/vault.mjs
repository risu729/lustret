import { isQuestion } from "./accounts.mjs";

// The way of managed Pateat to the owner's vault. Recludat answers, but knows no
// browser. This side checks that the question comes from the current launch.
const address = "http://pateat.invalid/vault";
// Recludat registers one connection. Its ID is fixed.
const connectionId = "primary";
// More than 32 requests of 8,192 characters or one with a passkey input need.
const limit = 1024 * 1024;
// Chrome waits for the account. Do not let a silent vault hold it up.
const patience = 5000;
const ignore = () => {};

// The vault that each launch of one task may use. Only the newest launch gets an
// answer, and none does after close. answer replies to the questions about the
// agent's choice of an account, which this side decides without the vault. log
// notes a launch without a usable vault.
export function vaultLaunches(vault, answer, { wait = patience, log = ignore } = {}) {
  let current = null;
  // Recludat would otherwise keep an unfinished scan for 15 seconds.
  const end = (launchId) => void Promise.try(() => vault.end(launchId)).catch(ignore);
  function close() {
    if (current) end(current.id);
    current = null;
  }
  return {
    close,
    // Settings and recipes need the current launch, but no usable vault.
    current: (id) => current !== null && current.id === id,
    // Without a usable vault Chrome still starts. Pateat then fills nothing.
    async open() {
      close();
      const launch = { id: crypto.randomUUID(), account: null };
      current = launch;
      const late = Promise.withResolvers();
      let reason = "none";
      const timer = setTimeout(() => {
        reason = "late";
        late.resolve(null);
      }, wait);
      const account = Promise.try(() => vault.session()).catch(({ name }) => {
        reason = name;
        return null;
      });
      launch.account = await Promise.race([account, late.promise]);
      clearTimeout(timer);
      if (!launch.account) log("vault not opened", { reason, error: true });
      return launch.id;
    },
    async ask(id, body) {
      const launch = current;
      if (!launch || launch.id !== id) return null;
      if (isQuestion(body)) return answer(body);
      if (!launch.account) return null;
      const { userId, keyGeneration, region, server } = launch.account;
      // Recludat names Bitwarden's cloud by its region or a Vaultwarden server by
      // its origin. JSON leaves out the other one.
      if (body?.op === "session") return { connectionId, userId, keyGeneration, region, server };
      const reply = await vault.request({ launchId: id, userId, keyGeneration }, body);
      if (current === launch) return reply;
      // The browser has ended in the meantime. This request may have opened a scan.
      end(id);
      return null;
    },
  };
}

// Answer one request from the guest. Its URL and headers are the guest's words.
// Chrome sets the origin for pages and extensions, so a site cannot take the
// extension's. Another program in the guest could. The image contains none that
// a site or a script controls.
export async function answerVault(request, { extension, ask, log = ignore }) {
  const { headers, method, url } = request;
  // Missing or malformed sizes become NaN, which no comparison accepts.
  const length = Number(headers.get("content-length") || NaN);
  let reply = null;
  if (
    method === "POST" &&
    url === address &&
    headers.get("origin") === `chrome-extension://${extension}` &&
    length <= limit
  )
    try {
      reply = await ask(await request.json());
    } catch ({ name }) {
      // An error could quote the request or name the owner's Worker.
      log("vault request failed", { reason: name, error: true });
    }
  const init = { headers: { "cache-control": "no-store" } };
  return reply ? Response.json(reply, init) : new Response(null, { ...init, status: 403 });
}
