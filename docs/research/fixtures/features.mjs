import * as dc from "node:diagnostics_channel";
import * as sc from "node:stream/consumers";
import * as url from "node:url";
import * as v8 from "node:v8";
import * as fs from "node:fs";
import * as util from "node:util";
import * as nc from "node:crypto";
import * as proc from "node:process";
import { Buffer } from "node:buffer";
function check(fn) {
  try {
    return fn();
  } catch (e) {
    return "throws:" + e.name;
  }
}
export function fingerprint() {
  return {
    channelName: check(() => dc.channel("sample").name === "sample"),
    consumersBytes: typeof sc.bytes === "function",
    v8Byte: check(() => v8.isStringOneByteRepresentation("hello")),
    fsDisposable: typeof fs.mkdtempDisposableSync === "function",
    fileURLBuffer: check(() => url.fileURLToPathBuffer("file:///a").toString() === "/a"),
    uuidV7: check(() => nc.randomUUIDv7()[14] === "7"),
    moduleUndefined: check(() => proc.getBuiltinModule("/example.js") === undefined),
    cipherNull: check(
      () => !!nc.createCipheriv("aes-128-cbc", Buffer.alloc(16), Buffer.alloc(16), null),
    ),
    weakIdentity: check(() => !util.isDeepStrictEqual(new WeakMap(), new WeakMap())),
    promiseIdentity: check(() => !util.isDeepStrictEqual(Promise.resolve(), Promise.resolve())),
    shaAlias: check(() => nc.createHash("SHA2-256").digest("hex").length === 64),
    usv: check(() => util.toUSVString(123) === "123"),
  };
}
export default {
  fetch() {
    return Response.json(fingerprint());
  },
};
