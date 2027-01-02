// A host with the root's dot is the same one, but Chrome keeps its data apart. It
// also lists extensions, which have no host.
function plain(host) {
  return host?.replace(/\.$/u, "");
}

// Delete one site's data with the same calls as the delete button on
// chrome://settings/content/all. The supervisor runs this in that page of its
// own. Resolve to true only if Chrome then lists nothing more of the site, and in
// any case before the supervisor stops waiting: without an answer it gives up the
// whole browser and its logins.
globalThis.clearSite = async (domain, { patience = 20_000, limit = 25_000 } = {}) => {
  const late = new Promise((resolve) => {
    setTimeout(resolve, limit, false);
  });
  function under(origin) {
    const host = plain(URL.parse(origin)?.hostname ?? "");
    return host === domain || host.endsWith(`.${domain}`);
  }
  const empty = ({ etldPlus1, numCookies, origins: rest }) =>
    plain(etldPlus1) !== domain || (numCookies === 0 && rest.every(({ usage }) => usage === 0));

  async function clear() {
    const { addWebUiListener, removeWebUiListener, sendWithPromise } =
      await import("chrome://resources/js/cr.js");

    async function list() {
      const { promise, resolve } = Promise.withResolvers();
      const listener = addWebUiListener("onStorageListFetched", resolve);
      try {
        const visited = await sendWithPromise("getAllSites");
        return [...visited, ...(await promise)];
      } finally {
        removeWebUiListener(listener);
      }
    }

    const sites = await list();
    const own = sites.filter(({ etldPlus1 }) => plain(etldPlus1) === domain);
    // Chrome has its own copy of the public suffix list. If it splits this domain
    // into several sites, the owner has confirmed something else.
    const split = sites.some(
      ({ etldPlus1, origins }) =>
        plain(etldPlus1) !== domain &&
        origins.some(({ origin, isPartitioned }) => !isPartitioned && under(origin)),
    );
    if (split) return false;
    for (const key of new Set(own.map(({ groupingKey }) => groupingKey)))
      chrome.send("clearSiteGroupDataAndCookies", [key]);
    const origins = own.flatMap((site) => site.origins.map(({ origin }) => origin));
    for (const origin of new Set(origins))
      chrome.send("setOriginPermissions", [origin, null, "default"]);

    // Chrome does not report the end of the deletion.
    const end = performance.now() + patience;
    async function gone() {
      if ((await list()).every(empty)) return true;
      if (performance.now() > end) return false;
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      return gone();
    }
    return gone();
  }
  return Promise.race([clear(), late]);
};
