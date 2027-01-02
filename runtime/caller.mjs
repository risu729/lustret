import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";

// Workers Logs keep the headers of a request, but hide the value of one with token
// in its name.
export const header = "lustret-caller-token";

// Another Worker of the account can bind to the objects of this one, but cannot read
// its secrets. Never log, store or return the key. Each release makes a new key, so nothing else has to keep it.
const objectsKey = /^[0-9a-f]{64}$/u;
function ownKey({ OBJECTS_KEY: key }) {
  if (!objectsKey.test(key)) throw new Error("Invalid key of the objects");
  return key;
}
function checkKey(env, given) {
  const own = ownKey(env);
  const known = typeof given === "string" && objectsKey.test(given);
  if (!known || !timingSafeEqual(Buffer.from(given), Buffer.from(own)))
    throw new Error("Unknown caller (key)");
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
