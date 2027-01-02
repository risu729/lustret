import { guestFiles } from "./guest-files.mjs";

// One task's files with a budget of `x-budget` bytes, as the guest sees them.
export default {
  async fetch(request, { BUCKET }) {
    const { pathname } = new URL(request.url);
    // The other side of the bucket, for a test only.
    if (pathname.startsWith("/raw/")) {
      const key = decodeURIComponent(pathname.slice(5));
      if (request.method === "PUT") await BUCKET.put(key, request.body);
      const object = await BUCKET.get(key);
      return new Response(object?.body, { status: object ? 200 : 404 });
    }
    const allow = async (bytes) => bytes <= Number(request.headers.get("x-budget") ?? 1e12);
    const task = { bucket: BUCKET, prefix: "tasks/one/", allow, fits: allow };
    const answer = await guestFiles(task)(request);
    // A refusal can come before the client has sent everything. The closed
    // connection would then hide the answer from the test.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
    return answer;
  },
};
