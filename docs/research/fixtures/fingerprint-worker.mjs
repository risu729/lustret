import { fingerprint } from "./features.mjs";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { fingerprint as probe } from "./probes.mjs";
export default {
  async fetch(req, env) {
    if (
      !env.KEY ||
      req.method !== "POST" ||
      req.headers.get("authorization") !== "Bearer " + env.KEY
    )
      return new Response(null, { status: 404 });
    const path = new URL(req.url).pathname;
    if (path === "/version")
      return Response.json({ date: env.DATE, colo: req.cf?.colo, worker: fingerprint() });
    return env.LAB.getByName("one-" + env.DATE).fetch(req);
  },
};
export class Receiver extends WorkerEntrypoint {
  async fetch(req) {
    if (new URL(req.url).pathname === "/reject") return new Response("no", { status: 403 });
    const data = await req.arrayBuffer();
    const sha = await crypto.subtle.digest("SHA-256", data);
    return new Response(
      Array.from(new Uint8Array(sha), (x) => x.toString(16).padStart(2, "0")).join("") +
        "|" +
        JSON.stringify(fingerprint()) +
        "|",
    );
  }
}
export class Lab extends DurableObject {
  async fetch(req) {
    const c = this.ctx.container,
      path = new URL(req.url).pathname;
    const r = { date: this.env.DATE, path, running: c.running, do: fingerprint() };
    if (path === "/stop") {
      if (c.running) await c.destroy();
      return Response.json({ ...r, stopped: !c.running });
    }
    if (!["/run", "/tls", "/long", "/tlslong"].includes(path))
      return new Response(null, { status: 404 });
    try {
      if (!c.running)
        c.start({
          image: "cloudflare/debian-trixie",
          instance: "basic",
          entrypoint: ["node", "-e", "setInterval(()=>{},60000)"],
          enableInternet: false,
        });
      await c.setInactivityTimeout(180000);
      const h = this.ctx.exports.Receiver({ props: { lab: true } });
      const tls = path.startsWith("/tls");
      if (tls) await c.interceptOutboundHttps("files.test", h);
      else await c.interceptOutboundHttp("files.test", h);
      const p = await c.exec([
        "node",
        "-e",
        probe,
        tls ? "tls" : "http",
        path.endsWith("long") ? "long" : "normal",
      ]);
      const o = await p.output();
      r.status = o.exitCode;
      const err = new TextDecoder().decode(o.stderr);
      if (err) r.stderrPresent = true;
      if (o.exitCode === 0) r.data = JSON.parse(new TextDecoder().decode(o.stdout));
    } catch {
      r.error = "trial failed";
    }
    return Response.json(r);
  }
}
