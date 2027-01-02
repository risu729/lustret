import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

// Cloudflare signs a token that names the Worker it was issued to. Only that
// Worker's own binding can ask for one, so the token identifies the calling
// Worker. Never log, store or return a token, or the key of the objects below.
// Workers Logs keep the headers of a request, but hide the value of one with token
// in its name.
export const header = "lustret-caller-token";
const audience = "lustret-runtime/owner-v1";
const hex = /^[0-9a-f]{32}$/u;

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
// Throws unless the token names the deployed public Worker. The reason in the
// message helps to find a wrong setting after a release.
export async function checkCaller(env, token) {
  const { CLOUDFLARE_ACCOUNT_ID: account, MCP_WORKER_ID: worker } = env;
  if (!hex.test(account) || !hex.test(worker)) throw new Error("Invalid caller settings");
  if (typeof token !== "string" || token.length > 8192) throw refuse("no token");
  const issuer = `https://oidc.cloudflare.com/accounts/${account}`;
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, signingKeys(issuer), {
      issuer,
      audience,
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

// Another Worker of the account can bind to the objects of this one, but cannot read
// its secrets. Each release makes a new key, so nothing else has to keep it.
const objectsKey = /^[0-9a-f]{64}$/u;
function ownKey({ OBJECTS_KEY: key }) {
  if (!objectsKey.test(key)) throw new Error("Invalid key of the objects");
  return key;
}
function checkKey(env, given) {
  const own = ownKey(env);
  const known = typeof given === "string" && objectsKey.test(given);
  if (!known || !timingSafeEqual(Buffer.from(given), Buffer.from(own))) throw refuse("key");
}

// Call an operation of one of this Worker's objects, or pass on a request to it.
export async function ask(env, object, name, ...args) {
  return await object.ask(ownKey(env), name, ...args);
}
export async function pass(env, object, request) {
  const passed = new Request(request);
  passed.headers.set(header, ownKey(env));
  return await object.fetch(passed);
}

// An object that answers only this Worker. A binding to its class reaches every
// method with a name, so the operations have none of their own.
export const operations = Symbol("operations");
export const respond = Symbol("respond");
// Makes the guest of a task. Tests replace it.
export const makeGuest = Symbol("guest");
export class OwnObject extends DurableObject {
  async ask(key, name, ...args) {
    checkKey(this.env, key);
    if (!Object.hasOwn(this[operations], name)) throw new Error("Unknown operation");
    return await this[operations][name](...args);
  }
  async fetch(request) {
    checkKey(this.env, request.headers.get(header));
    const passed = new Request(request);
    passed.headers.delete(header);
    return await this[respond](passed);
  }
}
