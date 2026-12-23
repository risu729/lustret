// Docker's API for the local Workers runtime, with what that runtime has no
// setting for. Containers may create user namespaces, as in a Cloudflare
// Container. Docker's default filter forbids them, and Chrome's sandbox needs
// them. They may also mount a file system, as there. Use this for tests with synthetic data only.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { buffer, json } from "node:stream/consumers";
import { promisify } from "node:util";

const socket = "/var/run/docker.sock";
const SecurityOpt = ["seccomp=unconfined", "apparmor=unconfined"];
const device = "/dev/fuse";
const Devices = [{ PathOnHost: device, PathInContainer: device, CgroupPermissions: "rwm" }];
const run = promisify(execFile);
export const docker = async (...args) => (await run("docker", args)).stdout.trim();

// The streams of a process take over the connection after the request's body.
async function attach(incoming, client, head) {
  const { method, url, rawHeaders } = incoming;
  const upstream = connect(socket);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  const lines = rawHeaders.map((text, index) => text + (index % 2 ? "\r\n" : ": "));
  upstream.write(`${method} ${url} HTTP/1.1\r\n${lines.join("")}\r\n`);
  upstream.write(await buffer(incoming));
  upstream.write(head);
  client.pipe(upstream).pipe(client);
}

// Listen on a socket at path. The image names in local stand for images that
// only this machine has. Every other image is fetched when it is first used.
export async function engine(path, local) {
  const created = new Map();
  const copies = new Set();
  let closed = false;

  async function create(incoming, name) {
    const container = await json(incoming);
    const { Image: image } = container;
    container.Image = local.get(image) ?? image;
    const { CapAdd, ...host } = container.HostConfig ?? {};
    container.HostConfig = {
      ...host,
      CapAdd: [...(CapAdd ?? []), "SYS_ADMIN"],
      Devices,
      SecurityOpt,
    };
    if (/^[^/]+\/[^@]+@sha256:/u.test(image) && !local.has(image))
      await docker("image", "inspect", image).catch(() => docker("pull", "-q", image));
    if (closed) throw new Error("The relay is closed");
    created.set(name, image);
    return JSON.stringify(container);
  }

  async function forward(incoming, response) {
    const { method, url, headers } = incoming;
    const { pathname, searchParams } = new URL(url, "http://docker");
    const body =
      method === "POST" && pathname.endsWith("/containers/create")
        ? await create(incoming, searchParams.get("name"))
        : null;
    const length = body === null ? {} : { "content-length": Buffer.byteLength(body) };
    const outgoing = request(
      { socketPath: socket, method, path: url, headers: { ...headers, ...length } },
      (answer) => {
        if (pathname.endsWith("/commit") && answer.statusCode === 201)
          copies.add(searchParams.get("repo"));
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    );
    outgoing.on("error", () => response.destroy());
    response.on("close", () => outgoing.destroy());
    if (body === null) incoming.pipe(outgoing);
    else outgoing.end(body);
  }

  const server = createServer((incoming, response) => {
    forward(incoming, response).catch((error) => {
      console.error(error);
      response.writeHead(500).end();
    });
  });
  server.on("upgrade", (incoming, client, head) => {
    attach(incoming, client, head).catch(() => client.destroy());
  });
  server.listen(path);
  await once(server, "listening");
  return {
    created,
    async close() {
      closed = true;
      server.closeAllConnections();
      server.close();
      if (created.size) await docker("rm", "--force", "--volumes", ...created.keys());
      if (copies.size) await docker("image", "rm", ...copies);
    },
  };
}
