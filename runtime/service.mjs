// The way of managed Pateat to its own service, for settings, recipes and codes.
// The service trusts this Worker. This side checks who asks in the guest.
const base = "http://pateat.invalid/v1/";
const methods = new Set(["GET", "POST", "PUT", "DELETE"]);
const bodies = new Set(["POST", "PUT"]);

const ignore = () => {};
const refuse = (status) => new Response(null, { status, headers: { "cache-control": "no-store" } });

export const isService = ({ url }) => url.startsWith(base);

// Pass on one request from the guest. Chrome leaves the origin out of a GET, also
// for a page that a site or a script opened on this very host. So the extension
// sends a POST and names the real method in a header.
export async function answerService(request, { extension, current, service, log = ignore }) {
  const { headers, url } = request;
  const method = headers.get("pateat-method");
  if (
    request.method !== "POST" ||
    !isService(request) ||
    headers.get("origin") !== `chrome-extension://${extension}` ||
    !methods.has(method)
  )
    return refuse(403);
  try {
    if (!(await current())) return refuse(403);
    const type = headers.get("content-type");
    // Await here, so that a failure ends below and names no Worker of the owner.
    return await service.fetch(url, {
      method,
      headers: type ? { "content-type": type } : {},
      body: bodies.has(method) ? request.body : null,
      redirect: "manual",
    });
  } catch ({ name }) {
    log("service request failed", { reason: name, error: true });
    return refuse(503);
  }
}
