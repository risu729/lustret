// Stands for Recludat and for the assets that contain the managed release.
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

export default {
  fetch(request, env) {
    if (request.url === "https://assets.invalid/pateat-managed.crx")
      return new Response(Uint8Array.fromBase64(env.CRX));
    return Response.json(calls);
  },
};
