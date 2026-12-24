import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ownerBrowsers } from "./browsers.mjs";
import { containerGuest } from "./container.mjs";
import { taskFiles } from "./files.mjs";
import { prepareManaged } from "./managed-package.mjs";
import { connectSite } from "./network.mjs";
import { answerService, isService } from "./service.mjs";
import { session } from "./session.mjs";
import { storage } from "./storage.mjs";
import { transfer, transferLinks } from "./transfers.mjs";
import { answerVault, vaultLaunches } from "./vault.mjs";

// The only caller is the public Worker, which has checked the owner. The binding
// carries these values, so no request can choose them.
const consumer = "lustret-mcp";
const authorization = "owner-v1";
const owner = "owner";
const prefixOf = (task) => `tasks/${task}/`;

// One object lends the browsers and named profiles of the owner.
export class Browsers extends DurableObject {
  #browsers = ownerBrowsers(this.ctx.storage);

  take(run, profile, task) {
    return this.#browsers.take(run, profile, task);
  }
  release(run, state) {
    this.#browsers.release(run, state);
  }
  list() {
    return this.#browsers.list();
  }
}

// One object keeps the links to files of every task.
export class Transfers extends DurableObject {
  #links = transferLinks(this.ctx.storage);

  issue(file) {
    return this.#links.issue(file);
  }
  find(link) {
    return this.#links.find(link);
  }
  alarm() {
    this.#links.expire();
  }
}

// One object per task, on its own Container.
export class Task extends DurableObject {
  #files = taskFiles({
    sql: this.ctx.storage.sql,
    bucket: this.env.FILES,
    prefix: prefixOf(this.ctx.id.name),
    issue: async (file) => {
      if (!this.env.FILES_HOST) throw new Error("FILES_HOST is not set");
      const { link, expires } = await this.ctx.exports.Transfers.getByName(owner).issue(file);
      return {
        url: `https://${this.env.FILES_HOST}/${link}`,
        expires: new Date(expires).toISOString(),
      };
    },
  });
  #session = session({
    files: this.#files,
    storage: this.ctx.storage,
    guest: this.guest(),
    // A stub that has failed once never works again, so use each for one call.
    browsers: {
      take: (...args) => this.#owned().take(...args),
      release: (...args) => this.#owned().release(...args),
      usage: (task) => this.ctx.exports.Task.getByName(task).usage(),
    },
    // Storage holds back every reply until this write is safe.
    setAlarm: (at) => this.ctx.waitUntil(this.ctx.storage.setAlarm(at)),
    waitUntil: (work) => this.ctx.waitUntil(work),
  });

  // VAULT, SERVICE, PATEAT and ASSETS will come together. They are not deployed yet.
  // PATEAT is its verified receipt. Without them Chrome starts without Pateat.
  #vault = this.env.PATEAT && vaultLaunches(this.env.VAULT);

  #owned() {
    return this.ctx.exports.Browsers.getByName(owner);
  }
  guest() {
    const { container, exports, id } = this.ctx;
    const { ASSETS: assets, PATEAT: release } = this.env;
    const task = id.name;
    const guest = containerGuest({
      container,
      image: container.images.browser,
      instance: "standard-1",
      prepare: async ({ container: started, signal }) => {
        const { Files, Network, Pateat } = exports;
        const own = Files({ props: { task } });
        await started.interceptOutboundHttp("network.lustret.internal", Network);
        await started.interceptOutboundHttp("files.lustret.internal", own);
        if (!release) return;
        await prepareManaged({ assets, container, release, signal });
        const launch = await this.#vault.open();
        await started.interceptOutboundHttp("pateat.invalid", Pateat({ props: { task, launch } }));
      },
      record: (reported) => this.#files.record(reported),
    });
    return {
      ...guest,
      stop: () => {
        this.#vault?.close();
        return guest.stop();
      },
    };
  }
  open(profile) {
    return this.#session.open({ owner, task: this.ctx.id.name, authorization, profile });
  }
  call(name, args) {
    return this.#session.call(name, args);
  }
  usage() {
    return this.#session.usage();
  }
  alarm() {
    return this.#session.alarm();
  }
  allow(bytes) {
    return this.#files.allow(bytes);
  }
  askVault(launch, body) {
    return this.#vault?.ask(launch, body) ?? null;
  }
  isCurrent(launch) {
    return this.#vault?.current(launch) ?? false;
  }
}

// Where managed Pateat asks for the owner's vault and for its own service. The
// props name the launch, so nothing in the guest can.
export class Pateat extends WorkerEntrypoint {
  fetch(request) {
    const { task, launch } = this.ctx.props;
    const { PATEAT: release, SERVICE: service } = this.env;
    const owned = () => this.ctx.exports.Task.getByName(task);
    if (isService(request))
      return answerService(request, {
        extension: release.id,
        current: () => owned().isCurrent(launch),
        service,
      });
    return answerVault(request, {
      extension: release.id,
      ask: (body) => owned().askVault(launch, body),
    });
  }
}

// Where the mount in each Container keeps the files of its task.
export class Files extends WorkerEntrypoint {
  fetch(request) {
    const { task } = this.ctx.props;
    const answer = storage({
      bucket: this.env.FILES,
      prefix: prefixOf(task),
      allow: (bytes) => this.ctx.exports.Task.getByName(task).allow(bytes),
    });
    return answer(request);
  }
}

// Where the proxy in each Container asks for a connection to a site.
export class Network extends WorkerEntrypoint {
  fetch(request) {
    return connectSite(request, {
      route: this.env.NETWORK,
      blocked: this.env.BLOCKED_HOSTS,
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
  }
}

function checkCaller(props) {
  if (props.consumer !== consumer || props.scope !== authorization)
    throw new Error("Unknown consumer");
}

// The private side of the RUNTIME binding.
export class Runtime extends WorkerEntrypoint {
  async call(name, args) {
    checkCaller(this.ctx.props);
    if (name === "open_session")
      return this.ctx.exports.Task.getByName(crypto.randomUUID()).open(args.profile ?? null);
    if (name === "list_profiles") return this.ctx.exports.Browsers.getByName(owner).list();
    const { task, ...rest } = args;
    return this.ctx.exports.Task.getByName(task).call(name, rest);
  }
  // The public Worker passes on requests for links without a login.
  fetch(request) {
    checkCaller(this.ctx.props);
    return transfer(request, {
      bucket: this.env.FILES,
      find: (link) => this.ctx.exports.Transfers.getByName(owner).find(link),
    });
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
