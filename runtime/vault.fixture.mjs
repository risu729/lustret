// Stands for Recludat, for Pateat's service and for the assets that contain the
// managed release.
import { WorkerEntrypoint } from "cloudflare:workers";

const calls = [];

export class PateatHost extends WorkerEntrypoint {
  session() {
    return { userId: "synthetic user", keyGeneration: "synthetic generation", region: "eu" };
  }
  request(session, body) {
    calls.push([session, body]);
    return { kind: "unchanged", revision: "synthetic" };
  }
  end(launchId) {
    calls.push(["end", launchId]);
    return true;
  }
}

export class ManagedBrowser extends WorkerEntrypoint {
  async fetch(request) {
    const { headers, method, url } = request;
    calls.push([method, url, Object.fromEntries(headers), await request.text()]);
    return Response.json({ synthetic: true });
  }
}

export default {
  fetch(request, env) {
    if (request.url === "https://assets.invalid/pateat-managed.crx")
      return new Response(Uint8Array.fromBase64(env.CRX));
    return Response.json(calls);
  },
};
