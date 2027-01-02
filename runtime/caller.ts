import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import type { Env, KeyEnv } from "./env.ts";

// Workers Logs keep the headers of a request, but hide the value of one with token
// in its name.
export const header = "lustret-caller-token";
// Another Worker of the account can bind to the objects of this one, but cannot read
// its secrets. Each release makes a new key, so nothing else has to keep it. Never
// log, store or return it.
const objectsKey = /^[0-9a-f]{64}$/u;
function ownKey({ OBJECTS_KEY: key }: KeyEnv) {
  if (!objectsKey.test(key)) throw new Error("Invalid key of the objects");
  return key;
}
function checkKey(env: KeyEnv, given: string | null) {
  const own = ownKey(env);
  if (typeof given !== "string" || !objectsKey.test(given)) throw new Error("Unknown caller (key)");
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(own)))
    throw new Error("Unknown caller (key)");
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
