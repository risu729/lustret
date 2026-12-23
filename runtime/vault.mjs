// The way of managed Pateat to the owner's vault. Recludat answers, but knows no
// browser. This side checks that the question comes from the current launch.
const address = "http://pateat.invalid/vault";
// Recludat registers one connection. Its ID is fixed.
const connectionId = "primary";
// More than 32 requests of 8,192 characters or one with a passkey input need.
const limit = 1024 * 1024;

// The vault that each launch of one task may use. Only the newest launch gets an
// answer, and none does after close.
export function vaultLaunches(vault) {
  let current = null;
  function close() {
    const old = current;
    current = null;
    // Recludat would otherwise forget an unfinished scan after 15 seconds.
    if (old) vault.end(old.id).catch(() => {});
  }
  return {
    close,
    // Without a usable vault Chrome still starts. Pateat then fills nothing.
    async open() {
      close();
      const launch = { id: crypto.randomUUID(), account: null };
      current = launch;
      launch.account = await vault.session().catch(() => null);
      return launch.id;
    },
    async ask(id, body) {
      const launch = current;
      if (!launch?.account || launch.id !== id) return null;
      const { userId, keyGeneration, region } = launch.account;
      if (body?.op === "session") return { connectionId, userId, keyGeneration, region };
      const reply = await vault.request({ launchId: id, userId, keyGeneration }, body);
      // The browser may have ended in the meantime.
      return current === launch ? reply : null;
    },
  };
}

// Answer one request from the guest. Its URL and headers are the guest's words.
// Chrome sets the origin for pages and extensions, so a site cannot take the
// extension's. Another program in the guest could. The image contains none that
// a site or a script controls.
export async function answerVault(request, { extension, ask }) {
  const { headers, method, url } = request;
  const length = headers.get("content-length");
  let reply = null;
  if (
    method === "POST" &&
    url === address &&
    headers.get("origin") === `chrome-extension://${extension}` &&
    /^\d{1,7}$/u.test(length) &&
    Number(length) <= limit
  )
    try {
      reply = await ask(await request.json());
    } catch {
      // An error could quote the request or name the owner's Worker.
    }
  const init = { headers: { "cache-control": "no-store" } };
  return reply ? Response.json(reply, init) : new Response(null, { ...init, status: 403 });
}
