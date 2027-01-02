import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { CallerEnv, Env, KeyEnv } from "./env.ts";

// Cloudflare signs a token that names the Worker it was issued to. Only that
// Worker's own binding can ask for one, so the token identifies the calling
// Worker. Never log, store or return a token, or the key of the objects below.
// Workers Logs keep the headers of a request, but hide the value of one with token
// in its name.
export const header = "lustret-caller-token";
const audience = "lustret-runtime/owner-v1";
const hex = /^[0-9a-f]{32}$/u;

class Unavailable extends Error {}
let cached: { issuer: string; keys: JWTVerifyGetKey } | undefined;
function signingKeys(issuer: string) {
  if (cached?.issuer !== issuer) {
    const remote = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
      timeoutDuration: 5000,
      // Bridges a failure of the address within this hour. A key that is not known
      // yet is fetched, at most every 30 seconds.
      cacheMaxAge: 60 * 60_000,
    });
    const keys: JWTVerifyGetKey = async (...args) => {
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

const refuse = (reason: string) => new Error(`Unknown caller (${reason})`);
// Throws unless the token names the earlier public Worker. The reason in the
// message helps to find a wrong setting after a release.
export async function checkCaller(env: CallerEnv, token: string | null) {
  const { CLOUDFLARE_ACCOUNT_ID: account, MCP_WORKER_ID: worker } = env;
  if (!hex.test(account) || !hex.test(worker)) throw new Error("Invalid caller settings");
  if (typeof token !== "string" || token.length > 8192) throw refuse("no token");
  const issuer = `https://oidc.cloudflare.com/accounts/${account}`;
  let claims: JWTPayload;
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
    const { claim, code } = error as { claim?: string; code?: string };
    throw refuse(claim ?? code ?? "unknown");
  }
  if ([claims.aud].flat().length !== 1) throw refuse("aud");
  if (claims["execution"] !== "deployed") throw refuse("execution");
  if (claims.sub !== `worker:${worker}`) throw refuse("sub");
}

// Another Worker of the account can bind to the objects of this one, but cannot read
// its secrets. Each release makes a new key, so nothing else has to keep it.
const objectsKey = /^[0-9a-f]{64}$/u;
function ownKey({ OBJECTS_KEY: key }: KeyEnv) {
  if (!objectsKey.test(key)) throw new Error("Invalid key of the objects");
  return key;
}
function checkKey(env: KeyEnv, given: string | null) {
  const own = ownKey(env);
  if (typeof given !== "string" || !objectsKey.test(given)) throw refuse("key");
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(own))) throw refuse("key");
}

/** What an object does for this Worker, by name. */
type Operations<Own> = { [name in keyof Own]: (...args: never[]) => unknown };
/** A stub of an object with these operations. */
export interface Handle<Own> {
  ask(key: string, name: string, ...args: unknown[]): Promise<unknown>;
  fetch(request: Request): Promise<Response>;
  /** Only for the types. */
  readonly operations?: Own;
}
type Arguments<Own, Name extends keyof Own> = Own[Name] extends (...args: infer Args) => unknown
  ? Args
  : never;
type Result<Own, Name extends keyof Own> = Own[Name] extends (...args: never[]) => infer Value
  ? Awaited<Value>
  : never;

// Call an operation of one of this Worker's objects, or pass on a request to it.
export async function ask<Own extends Operations<Own>, Name extends keyof Own & string>(
  env: KeyEnv,
  object: Handle<Own>,
  name: Name,
  ...args: Arguments<Own, Name>
) {
  return (await object.ask(ownKey(env), name, ...args)) as Result<Own, Name>;
}
export async function pass(env: KeyEnv, object: Handle<unknown>, request: Request) {
  const passed = new Request(request);
  passed.headers.set(header, ownKey(env));
  return await object.fetch(passed);
}

// An object that answers only this Worker. A binding to its class reaches every
// method with a name, so the operations have none of their own.
export const operations: unique symbol = Symbol("operations");
export const respond: unique symbol = Symbol("respond");
// Makes the guest of a task. Tests replace it.
export const makeGuest: unique symbol = Symbol("guest");
export abstract class OwnObject extends DurableObject<Env> {
  abstract readonly [operations]: object;
  [respond](_request: Request): Promise<Response> | Response {
    throw new Error("Unknown request");
  }
  async ask(key: string, name: string, ...args: unknown[]): Promise<unknown> {
    checkKey(this.env, key);
    const own = this[operations] as Record<string, (...given: unknown[]) => unknown>;
    if (!Object.hasOwn(own, name)) throw new Error("Unknown operation");
    return await own[name]?.(...args);
  }
  override async fetch(request: Request) {
    checkKey(this.env, request.headers.get(header));
    const passed = new Request(request);
    passed.headers.delete(header);
    return await this[respond](passed);
  }
}
