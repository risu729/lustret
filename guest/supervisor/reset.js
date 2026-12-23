// Delete one site's data with the same calls as the delete button on
// chrome://settings/content/all. The supervisor runs this in that page of its
// own. Resolve to true only if Chrome then lists nothing more of the site.
globalThis.clearSite = async (domain) => {
  const { addWebUiListener, removeWebUiListener, sendWithPromise } =
    await import("chrome://resources/js/cr.js");

  async function list() {
    const { promise, resolve } = Promise.withResolvers();
    const listener = addWebUiListener("onStorageListFetched", resolve);
    const visited = await sendWithPromise("getAllSites");
    const stored = await promise;
    removeWebUiListener(listener);
    return [...visited, ...stored];
  }
  function under(origin) {
    const { hostname } = new URL(origin);
    return hostname === domain || hostname.endsWith(`.${domain}`);
  }

  const sites = await list();
  const own = sites.filter(({ etldPlus1 }) => etldPlus1 === domain);
  // Chrome has its own copy of the public suffix list. If it splits this domain
  // into several sites, the owner has confirmed something else.
  const split = sites.some(
    ({ etldPlus1, origins }) =>
      etldPlus1 !== domain &&
      origins.some(({ origin, isPartitioned }) => !isPartitioned && under(origin)),
  );
  if (split) return false;
  for (const key of new Set(own.map(({ groupingKey }) => groupingKey)))
    chrome.send("clearSiteGroupDataAndCookies", [key]);
  const origins = own.flatMap((site) => site.origins.map(({ origin }) => origin));
  for (const origin of new Set(origins))
    chrome.send("setOriginPermissions", [origin, null, "default"]);

  // Chrome does not report the end of the deletion.
  const empty = ({ etldPlus1, numCookies, origins: rest }) =>
    etldPlus1 !== domain || (numCookies === 0 && rest.every(({ usage }) => usage === 0));
  const end = performance.now() + 20_000;
  async function gone() {
    if ((await list()).every(empty)) return true;
    if (performance.now() > end) return false;
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    return gone();
  }
  return gone();
};
