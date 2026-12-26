import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

// Cloudflare signs a token that names the Worker it was issued to. Only that
// Worker's own binding can ask for one, so the token identifies the calling
// Worker. Never log, store or return a token. Workers Logs keep the headers of a
// request, but hide the value of one with token in its name.
export const header = "lustret-caller-token";
const audiences = {
  MCP_WORKER_ID: "lustret-runtime/owner-v1",
  RUNTIME_WORKER_ID: "lustret-runtime/objects-v1",
};
const hex = /^[0-9a-f]{32}$/u;
// A token is valid for five minutes.
const lifetime = 2 * 60_000;

class Unavailable extends Error {}
let cached;
function signingKeys(issuer) {
  if (cached?.issuer !== issuer) {
    const remote = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
      timeoutDuration: 5000,
      // Bridges a failure of the address within this hour. A key that is not known
      // yet is fetched, at most every 30 seconds.
      cacheMaxAge: 60 * 60_000,
    });
    const keys = async (...args) => {
      try {
        return await remote(...args);
      } catch (error) {
        if (error instanceof errors.JWKSNoMatchingKey) throw error;
        throw new Unavailable("Unavailable signing keys");
      }
    };
    cached = { issuer, keys };
  }
  return cached.keys;
}

const refuse = (reason) => new Error(`Unknown caller (${reason})`);
// Throws unless the token names the deployed Worker whose ID is in this setting.
// The reason in the message helps to find a wrong setting after a release.
export async function checkCaller(env, setting, token) {
  const { CLOUDFLARE_ACCOUNT_ID: account, [setting]: worker } = env;
  if (!hex.test(account) || !hex.test(worker)) throw new Error("Invalid caller settings");
  if (typeof token !== "string" || token.length > 8192) throw refuse("no token");
  const issuer = `https://oidc.cloudflare.com/accounts/${account}`;
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, signingKeys(issuer), {
      issuer,
      audience: audiences[setting],
      algorithms: ["ES256"],
      requiredClaims: ["exp", "iat", "sub"],
      // A token is valid from the second in which it is issued.
      clockTolerance: 10,
    }));
  } catch (error) {
    if (error instanceof Unavailable) throw error;
    throw refuse(error.claim ?? error.code);
  }
  if ([claims.aud].flat().length !== 1) throw refuse("aud");
  if (claims.execution !== "deployed") throw refuse("execution");
  if (claims.sub !== `worker:${worker}`) throw refuse("sub");
}

let own;
async function ownToken({ OBJECTS_TOKEN: binding }) {
  if (!(own?.until > Date.now())) {
    const until = Date.now() + lifetime;
    own = { token: await binding.getToken(), until };
  }
  return own.token;
}

// Call an operation of one of this Worker's objects, or pass on a request to it.
export async function ask(env, object, name, ...args) {
  return await object.ask(await ownToken(env), name, ...args);
}
export async function pass(env, object, request) {
  const passed = new Request(request);
  passed.headers.set(header, await ownToken(env));
  return await object.fetch(passed);
}

// An object that answers only this Worker. A binding to its class reaches every
// method with a name, so the operations have none of their own.
export const operations = Symbol("operations");
export const respond = Symbol("respond");
// Makes the guest of a task. Tests replace it.
export const makeGuest = Symbol("guest");
export class OwnObject extends DurableObject {
  async ask(token, name, ...args) {
    await checkCaller(this.env, "RUNTIME_WORKER_ID", token);
    if (!Object.hasOwn(this[operations], name)) throw new Error("Unknown operation");
    return await this[operations][name](...args);
  }
  async fetch(request) {
    await checkCaller(this.env, "RUNTIME_WORKER_ID", request.headers.get(header));
    const passed = new Request(request);
    passed.headers.delete(header);
    return await this[respond](passed);
  }
}
