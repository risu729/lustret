// Stands for Recludat, for Pateat's service and for the assets that contain the
// managed release. The vault has one item, and the service has the owner's settings
// and the recipe for the sign-in page in sites.fixture.ts, in the form of the pinned
// Pateat (packages/contracts there).
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

const calls = [];

const userId = "11111111-1111-4111-8111-111111111111";
const keyGeneration = "22222222-2222-4222-8222-222222222222";
const snapshotId = "33333333-3333-4333-8333-333333333333";
const server = "cloud-eu";
const site = "http://login.example.com";
const item = {
  id: "44444444-4444-4444-8444-444444444444",
  name: "Synthetic",
  type: 1,
  folder: null,
  collections: [],
  inactive: false,
  reprompt: false,
  username: true,
  password: true,
  totp: false,
  uris: [{ uri: site, match: null }],
  fields: [],
  credentials: [],
};

// Recludat's answer to one request of its client inside Pateat. The value of a field
// is its name.
function reply(raw: string) {
  const { v, id, action } = JSON.parse(raw);
  const catalog = {
    kind: "page",
    total: 1,
    offset: 0,
    items: [item],
    uriContext: { defaultMatch: 0, equivalentDomains: [] },
  };
  const result = action.op === "catalog" ? catalog : { kind: "text", value: action.slot };
  const stamp = { snapshotId, keyGeneration };
  return JSON.stringify({ v, id, connectionId: "primary", userId, stamp, result });
}
function answer(body) {
  const revision = { snapshotId, keyGeneration, content: "a".repeat(64) };
  switch (body.op) {
    case "scan":
      return body.previous ? { kind: "unchanged", revision } : { kind: "scan", scan: "synthetic" };
    case "page":
    case "exchange":
      return { reply: reply(body.raw) };
    case "usernames":
      return { replies: body.raws.map(reply) };
    default:
      return { revision };
  }
}

const target = (value: string) => ({ by: "id", value });
const recipe = {
  version: 1,
  id: "synthetic",
  revision: 1,
  origin: site,
  layouts: [
    {
      key: "1",
      createdAt: 1,
      pageKind: "sign-in",
      slots: ["account", "password"],
      steps: [
        {
          kind: "fill",
          path: "/",
          fields: [
            { slot: "account", target: target("account") },
            { slot: "password", target: target("password") },
          ],
          effect: "prepare",
        },
        { kind: "click", path: "/", target: target("login"), purpose: "submit" },
      ],
      completion: [{ target: target("signed-in") }],
      maxSubmissions: 1,
    },
  ],
};
const account = { provider: "bitwarden", server, userId };
const settings = {
  version: 1,
  profileId: "55555555-5555-4555-8555-555555555555",
  revision: 1,
  settings: {
    connections: [],
    accountPolicies: [
      { ...account, accountName: "Synthetic", enabled: true, selection: { mode: "all" } },
    ],
    itemPolicies: [],
    customFieldReviews: [],
    excludedSites: [],
    passkeyBrowserSites: [],
    siteDefaults: [],
    bindings: [
      {
        recipeId: recipe.id,
        origin: site,
        ...account,
        itemId: item.id,
        itemName: item.name,
        slots: [
          { slot: "account", field: "username" },
          { slot: "password", field: "password" },
        ],
      },
    ],
  },
};
const change = { recipeId: recipe.id, revision: 1, state: "active", recipe };
const service = {
  "GET /v1/settings": settings,
  "GET /v1/recipes": { version: 1, changes: [change], cursor: 1, complete: true },
};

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
    return { userId, keyGeneration, server };
  }
  request(session, body) {
    calls.push([session, body]);
    return answer(body);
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
    return Response.json(service[`${method} ${new URL(url).pathname}`] ?? {});
  }
}

export default {
  fetch(request, env) {
    if (request.url === "https://assets.invalid/pateat-managed.crx")
      return new Response(Uint8Array.fromBase64(env.CRX));
    return Response.json(calls);
  },
};
