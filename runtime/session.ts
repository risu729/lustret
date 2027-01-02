import { setTimeout as sleep } from "node:timers/promises";
import type { Log } from "../mcp/log.ts";
import type { Arguments, Tool } from "../mcp/tools.ts";
import { namedAccounts, type Question } from "./accounts.ts";
import type { Seen } from "./browsers.ts";
import type { Guest } from "./container.ts";
import { type TaskFiles, valid } from "./files.ts";
import { askLimit, day, ignore, limited, minute } from "./limits.ts";
import { ownerControl } from "./owner-control.ts";
import { ownerView } from "./owner-view.ts";
import { admitIf, Refusal } from "./refusal.ts";
import { siteOf } from "./site.ts";
import { type Slots, taskBrowser, type Usage } from "./task-browser.ts";
import { receipt, execution } from "./execution.ts";
import { taskRecords } from "./task-records.ts";
import { temporaryTask } from "./temporary-task.ts";

// How long a script may take to stop when asked.
const stopLimit = minute / 2;
// A site reset cannot stop. The supervisor ends it within about 65 seconds.
const resetLimit = 1.5 * minute;
// How long status waits for an operation to end. The public side answers after
// 45 seconds, with or without a reply.
const statusLimit = (2 * minute) / 3;
const hour = 60 * minute;

/** What the tools of an open task can ask of it. */
type OwnTool = Exclude<Tool, "open_session" | "list_profiles">;
type Given<Name extends OwnTool = OwnTool> = Omit<Arguments<Name>, "task">;

interface Options {
  /** The name of this object. */
  task: string;
  storage: DurableObjectStorage;
  guest: Guest;
  browsers: Slots & {
    usage(task: string): Promise<Usage>;
    tell(task: string, state: Seen & { version: number }): Promise<unknown>;
  };
  files: Pick<TaskFiles, "list" | "clear" | "upload" | "download">;
  setAlarm: (at: number) => void;
  waitUntil: (work: Promise<unknown>) => void;
  log?: Log;
  clock?: () => number;
  wait?: (time: number, signal?: AbortSignal) => Promise<unknown>;
}
// The Durable Object of one task. It owns an admitted operation until it ends,
// even if the caller has left. A named profile outlives its tasks. The owner's
// browsers object lends it to one of them from the start of its browser until the
// next save.
//
// This file joins the parts: see task-browser.ts, execution.ts, owner-view.ts and
// owner-control.ts.
// browsers.usage asks another task how it uses its profile, and browsers.tell gets what
// the owner can see of this one.
// files lists the complete files of the task and deletes them all. setAlarm
// replaces the one alarm of the object, which calls alarm.
// log writes a line to Workers Logs. See mcp/log.ts for what it may get.
export function session({
  task,
  storage,
  guest,
  browsers,
  files,
  setAlarm,
  waitUntil,
  log = ignore,
  clock = Date.now,
  wait = (time, signal) => sleep(time, null, { ref: false, signal }),
}: Options) {
  const records = taskRecords(storage, clock);
  const named = namedAccounts(storage.sql, clock);
  const coordinator = temporaryTask(storage, clock);
  // Each part gets the ones before it. What it needs of a later one is a callback.
  const browser = taskBrowser({
    task,
    storage,
    records,
    coordinator,
    named,
    guest,
    browsers,
    files,
    setAlarm,
    waitUntil,
    log,
    clock,
    changed: () => view.announce(),
    ended: () => operations.forget(),
  });
  const operations = execution({
    storage,
    records,
    coordinator,
    named,
    browser,
    files,
    waitUntil,
    log,
    clock,
    admitted: () => view.forgetNotes(),
  });
  const view = ownerView({
    records,
    coordinator,
    named,
    browser,
    openTabs: operations.openTabs,
    control: { now: () => control.now(), starts: () => control.starts() },
    tellList: (state) => browsers.tell(task, state),
    waitUntil,
    clock,
    wait,
  });
  const control = ownerControl({
    coordinator,
    browser,
    operations,
    view,
    usageOf,
    waitUntil,
    log,
    clock,
  });

  const tools: { [name in OwnTool]: (args: Given<name>) => Promise<unknown> } = {
    execute: ({ script, tab, accounts, ...args }) =>
      operations.admit({
        ...args,
        tab,
        accounts,
        input: ["execute", script, tab ?? null, ...(accounts ? [accounts] : [])],
        limit: stopLimit,
        send: (opened, stopping, target) => opened.run({ script, ...target }, stopping),
      }),
    async clear_site_data({ site, confirm, ...args }) {
      browser.current();
      const found = siteOf(site);
      admitIf(found, "bad_site");
      const { domain, unicode } = found;
      if (confirm === undefined) return { confirm: domain, unicode };
      admitIf(confirm === domain, "not_confirmed");
      const state = await operations.admit({
        ...args,
        input: ["clear_site_data", domain],
        limit: resetLimit,
        async send(opened) {
          const { cleared, tabs } = await opened.clear(domain);
          return { failed: !cleared, personNeeded: false, tabs };
        },
      });
      return { domain, ...receipt(state) };
    },
    async status({ operation }) {
      browser.current();
      const before = browser.opened();
      const running = before?.operation;
      // An agent that asks again and again hears late that its script has ended. A
      // takeover ends when the owner says so, and the agent must not wait for that.
      const awaited = running && !running.owner && (operation ?? running.id) === running.id;
      if (awaited) {
        const ended = new AbortController();
        await Promise.race([running.work, wait(statusLimit, ended.signal)]);
        ended.abort();
      } else if (before?.browser && !running && before.savingAt === null)
        await before.browser.report();
      browser.current();
      const state = coordinator.status(operation);
      const { phase } = state.profile;
      const run = browser.opened();
      const stage =
        phase === "new" ? "not_started" : run && run.savingAt === null ? "running" : "stopped";
      return {
        ...receipt(state),
        browser: stage,
        tabs: stage === "running" ? operations.openTabs() : [],
        files: files.list(),
        ...(operation && { result: operations.resultOf(operation) }),
      };
    },
    async cancel({ operation }) {
      browser.current();
      coordinator.status(operation);
      const running = browser.opened()?.operation;
      admitIf(running && running.id === operation, "not_running");
      admitIf(!running.owner, "owner_in_control");
      browser.requestStop(running);
      browser.schedule();
      await running.work;
      return receipt(coordinator.status(operation));
    },
    async create_upload({ name, bytes }) {
      browser.current();
      admitIf(valid(name), "bad_name");
      // The file must not arrive after the others are deleted. This is NULL while
      // a browser may run, and stays so.
      records.keepAtLeast(hour);
      const upload = await files.upload({ name, bytes });
      admitIf(upload, "no_space");
      return upload;
    },
    // Also after the end of the task, until its files are deleted.
    async create_download({ file }) {
      admitIf(records.exists(), "no_task");
      const download = await files.download(file);
      admitIf(download, "no_file");
      return download;
    },
    async close_session() {
      await browser.close(records.profile());
      return { closed: true };
    },
  };

  // What the refused task learns about the other one. No answer is no reason to
  // fail, and the profile may be free or taken again by the time it arrives.
  // A run from before tasks were recorded has no holder to ask.
  async function usageOf(holder?: string | null): Promise<Usage> {
    const unknown: Usage = { use: "unknown", freeAt: null };
    if (!holder) return unknown;
    try {
      return await limited(() => browsers.usage(holder), askLimit);
    } catch {
      return unknown;
    }
  }

  return {
    connect: control.connect,
    stop: control.stop,
    desk: control.desk,
    // One question of managed Pateat in the current browser.
    answerPateat(body: Question) {
      if (records.gone()) return null;
      browser.stayOpen();
      const answer = named.answer(body);
      // The owner's pages show why a sign-in waits. The alarm stays as it is: notices
      // that keep moving it would switch off every limit that it checks.
      if (body.op === "notice") view.announce();
      return answer;
    },
    usage: browser.usage,
    startEarly: browser.startEarly,
    giveWay: browser.giveWay,
    alarm: browser.alarm,
    open(profile: string | null) {
      records.create(profile);
      const { next } = coordinator.open();
      // A task that nobody ends can go on for a day, so its files stay one day more.
      records.keepFor(2 * day);
      browser.rest();
      return { task, next };
    },
    // An exception loses its properties between Workers, so return the reason.
    async call(name: OwnTool, args: Given): Promise<unknown> {
      // The public side has checked that these belong together.
      const tool = tools[name] as (given: Given) => Promise<unknown>;
      try {
        return await tool(args);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        const { reason, operation, holder } = error;
        if (
          reason === "no_operation" &&
          "operation" in args &&
          operations.wasPostponed(args.operation)
        )
          return { refused: "logins_unavailable" };
        if (reason === "profile_in_use") return { refused: reason, ...(await usageOf(holder)) };
        return operation ? { refused: reason, operation } : { refused: reason };
      }
    },
  };
}
