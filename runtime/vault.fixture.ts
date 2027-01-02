// Stands for Recludat, for Pateat's service and for the assets that contain the
// managed release.
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

const calls = [];

// Both check the token of each call. Here it only has to name them and the caller,
// which is runtimeId in signer.fixture.ts.
function check(token, audience) {
  const { aud, sub } = JSON.parse(
    atob(token.split(".")[1].replace(/[-_]/gu, (c) => "+/"["-_".indexOf(c)])),
  );
  if (aud !== audience || sub !== `worker:${"d".repeat(32)}`) throw new Error("Unknown caller");
}

class Operations extends RpcTarget {
  session() {
    return { userId: "synthetic user", keyGeneration: "synthetic generation", server: "cloud-eu" };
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

export class Browser extends WorkerEntrypoint {
  open(token) {
    check(token, "recludat/browser-v1");
    return new Operations();
  }
}

export class ManagedBrowser extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { method, url } = request;
    const headers = new Headers(request.headers);
    check(headers.get("authorization").replace("Bearer ", ""), "pateat-api/device-v1");
    headers.delete("authorization");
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
