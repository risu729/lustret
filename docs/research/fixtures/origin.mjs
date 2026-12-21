export default {
  async fetch(req, env) {
    if (
      !env.PROBE ||
      req.method !== "PUT" ||
      req.headers.get("x-probe") !== env.PROBE ||
      new URL(req.url).pathname !== "/upload"
    )
      return new Response(null, { status: 404 });
    const data = await req.arrayBuffer();
    const sha = await crypto.subtle.digest("SHA-256", data);
    const hash = Array.from(new Uint8Array(sha), (x) => x.toString(16).padStart(2, "0")).join("");
    return new Response(hash, {
      headers: {
        "x-lab-length": String(data.byteLength),
        "x-lab-expect": req.headers.get("expect") || "none",
        "x-lab-scheme": new URL(req.url).protocol,
      },
    });
  },
};
