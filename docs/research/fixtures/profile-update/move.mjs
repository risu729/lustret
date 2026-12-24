// Copy a saved profile from a Container with an old image straight into one with
// a new image. Uses Docker, the local Workers runtime and random data only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { docker, engine } from "../../../../runtime/engine.mjs";

const base = process.argv[2];
const sizes = process.argv.slice(3).map(Number);
assert(base && sizes.length && sizes.every(Number.isSafeInteger), "Usage: move.mjs IMAGE MIB...");
const id = await docker("image", "inspect", "--format", "{{.Id}}", base);
// Two names of one local image. Only the runtime tells them apart.
const digest = (digit) => `sha256:${digit.repeat(64)}`;
const images = { old: `profile-old@${digest("1")}`, current: `profile-new@${digest("2")}` };

const contents = `
import { DurableObject } from "cloudflare:workers";
const directory = "/home/guest/profile";
const user = ["/usr/bin/setpriv", "--reuid=10001", "--regid=10001", "--clear-groups", "--bounding-set=-all"];
async function finish(process) {
  const { exitCode, stdout } = await process.output();
  if (exitCode !== 0) throw new Error("Failed with " + exitCode);
  return new TextDecoder().decode(stdout).trim();
}
export class Guest extends DurableObject {
  start(options) {
    this.ctx.container.start({ ...options, entrypoint: ["/bin/sleep", "infinity"], enableInternet: false });
    this.ctx.container.monitor().catch(() => {});
  }
  shell(script) {
    return this.ctx.container.exec(["/bin/bash", "-ec", script]).then(finish);
  }
  inspect() {
    return this.shell("cd " + directory + ' && find . -printf "%p %y %m %U %l %T@\\\\n" | sort | sha256sum && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum');
  }
  async snapshot() { return this.ctx.container.snapshotContainer(); }
  // The archive looks complete even if tar could not read a file, so ask for
  // the exit code as well.
  async read() {
    this.reading = await this.ctx.container.exec(
      [...user, "/bin/tar", "-C", directory, "--numeric-owner", "--format=posix", "-cf", "-", "."], { stderr: "ignore" });
    this.reading.exitCode.catch(() => {});
    return this.reading.stdout;
  }
  async readCode() { return this.reading.exitCode; }
  async write(archive) {
    const process = await this.ctx.container.exec(
      [...user, "/bin/tar", "-C", directory, "--numeric-owner", "-xpf", "-"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    // A broken stream does not end tar, so stop it.
    const copied = archive.pipeTo(process.stdin).then(() => true, () => (process.kill(9), false));
    const [code, complete] = await Promise.all([process.exitCode, copied]);
    return complete ? code : "broken";
  }
  async stop() { await this.ctx.container.destroy(); }
}
export default {
  async fetch(request, env) {
    const { mib, images } = await request.json();
    const guest = (name) => env.GUEST.getByName(name + mib);
    const [seed, source, target, denied, cut] = ["seed", "source", "target", "denied", "cut"].map(guest);
    const empty = "install -d -o 10001 -g 10001 -m 700 /home/guest/profile";
    await seed.start({ image: images.old });
    await seed.shell(empty + " && cd /home/guest/profile && mkdir -p a/b && head -c 200 /dev/zero > a/b/small && chmod 600 a/b/small && ln -s nowhere-1 SingletonLock" +
      " && for i in $(seq " + mib + "); do head -c 1048576 /dev/urandom > a/$i; done && chown -Rh 10001:10001 .");
    const snapshot = await seed.snapshot();
    await seed.stop();

    const from = Date.now();
    await Promise.all([source.start({ containerSnapshot: { id: snapshot.id } }), target.start({ image: images.current })]);
    await target.shell(empty);
    const startMs = Date.now() - from;
    // A local snapshot keeps times in whole seconds, so compare with the restored one.
    const before = await source.inspect();
    const started = Date.now();
    const code = await target.write(await source.read());
    const copied = Date.now();
    const after = await target.inspect();
    const readCode = await source.readCode();

    // One file that the reader may not open.
    await denied.start({ image: images.current });
    await denied.shell(empty);
    await source.shell("cd /home/guest/profile && echo secret > denied && chmod 600 denied");
    const deniedCode = await denied.write(await source.read());
    const deniedReadCode = await source.readCode();
    await denied.stop();

    // The old container ends in the middle of the next copy.
    await cut.start({ image: images.current });
    await cut.shell(empty);
    let seen = 0;
    let stopped;
    const half = new TransformStream({
      transform(chunk, controller) {
        seen += chunk.length;
        if (seen > mib * 524288) stopped ??= source.stop();
        controller.enqueue(chunk);
      },
    });
    const cutCode = await cut.write((await source.read()).pipeThrough(half));
    await stopped;
    const cutReadCode = await source.readCode().catch((error) => error.message);
    const partial = await cut.inspect();
    await Promise.all([target.stop(), cut.stop()]);
    return Response.json({ mib, code, readCode, deniedCode, deniedReadCode, same: before === after, startMs, copyMs: copied - started,
      cutCode, cutReadCode, cutSame: before === partial });
  },
};`;

async function removed(tries = 50) {
  if (tries === 0 || !(await docker("ps", "--all", "--quiet", "--filter", "name=-move-Guest-")))
    return;
  await sleep(200);
  await removed(tries - 1);
}

const directory = await mkdtemp(join(tmpdir(), "lustret-move-"));
const socket = join(directory, "docker.sock");
const relay = await engine(socket, new Map(Object.values(images).map((image) => [image, id])));
const server = new Miniflare({
  cf: false,
  containerEngine: `unix://${socket}`,
  workers: [
    {
      config: {
        name: "move",
        compatibilityDate: "2026-12-17",
        env: { GUEST: { type: "durable-object", exportName: "Guest", worker: "move" } },
        exports: {
          Guest: {
            type: "durable-object",
            storage: "sqlite",
            container: { images: Object.entries(images).map(([name, image]) => ({ name, image })) },
          },
        },
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
      },
    },
  ],
});
try {
  await sizes.reduce(async (earlier, mib) => {
    await earlier;
    const reply = await server.dispatchFetch("http://move.test/", {
      method: "POST",
      body: JSON.stringify({ mib, images }),
    });
    const result = await reply.json();
    console.log(JSON.stringify(result));
    assert(result.code === 0 && result.readCode === 0 && result.same, "The copy differs");
    assert(result.deniedReadCode !== 0, "Nothing reported the missing file");
    assert(result.cutReadCode !== 0 && !result.cutSame, "A broken copy looked complete");
  }, null);
  // The runtime removes stopped Containers later. Disposing meanwhile can fail.
  await removed();
} finally {
  await server.dispose();
  await relay.close();
  await rm(directory, { recursive: true });
}
console.log("PASS");
