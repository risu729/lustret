import { storage } from "./storage.mjs";

// One task's files with a budget of `x-budget` bytes, as the guest sees them.
export default {
  async fetch(request, { BUCKET }) {
    let left = Number(request.headers.get("x-budget") ?? 1e12);
    const allow = async (bytes) => {
      left -= bytes;
      return left >= 0;
    };
    const { pathname } = new URL(request.url);
    // The other side of the bucket, for a test only.
    if (pathname === "/raw") {
      const { objects } = await BUCKET.list();
      return Response.json(objects.map(({ key, size }) => [key, size]));
    }
    if (pathname.startsWith("/raw/")) {
      const key = decodeURIComponent(pathname.slice(5));
      if (request.method === "PUT") await BUCKET.put(key, request.body);
      return new Response((await BUCKET.get(key))?.body);
    }
    const prefix = request.headers.get("x-task") ?? "tasks/one/";
    const answer = await storage({ bucket: BUCKET, prefix, allow })(request);
    // A refusal can come before the client has sent everything. The closed
    // connection would then hide the answer from the test.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
    return answer;
  },
};
