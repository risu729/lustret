// What the list of all profiles says. It shows no site. Of what the AI
// wrote it has only the names of the profiles.
import type { Who } from "./describe.ts";
import {
  type Profile,
  type Statistics,
  type Task,
  type TaskState,
  type Tasks,
  choose,
  clock,
  day,
  hour,
  lasted,
} from "./tasks.ts";

// In US dollars, by Cloudflare's prices of 2026-12 for a browser with 4 GiB of memory
// and the CPU that one used on average. Browsers before 2026-12-31 cost more.
const price = 0.055;

export const dated = (at: number, month: "short" | "long" = "short") =>
  new Date(at).toLocaleDateString("en-US", { month, day: "numeric" });
export function hours(time: number) {
  if (time === 0) return "0 h";
  return time < 0.05 * hour ? "<0.1 h" : `${(time / hour).toFixed(1)} h`;
}

// The text of a state, who has to do something, what the owner can do, and since
// when it is like that.
const since = (time: string) => `For ${time}`;
type Says = [text: string, who: Who, action: string, detail?: (time: string) => string];
const states: Record<TaskState, Says> = {
  starting: ["Starting", "you", "Open", () => "You can act when it is ready"],
  asking: ["AI needs you", "you", "Open", (time) => `${time} ago`],
  away: ["You left", "you", "Take over"],
  owner: ["You are in control", "you", "Open", since],
  working: ["Script running", "ai", "Watch", since],
  idle: ["Waiting for AI", "ai", "Watch", since],
  saving: ["Stopping", "nobody", "Open", () => "Logins are being saved"],
  stopped: ["Stopped", "nobody", "Open"],
};
const order: TaskState[] = [
  "asking",
  "away",
  "starting",
  "owner",
  "working",
  "idle",
  "saving",
  "stopped",
];

function detail(task: Task, now: number) {
  const left = (task.until ?? now) - now;
  if (task.state === "stopped") return `You can go on for ${lasted(left)}`;
  if (task.state === "away") {
    return left > 0 ? `Back to the AI in ${lasted(left)}` : "Back to the AI soon";
  }
  const text = task.since ? (states[task.state][3]?.(lasted(now - task.since)) ?? "") : "";
  return task.running && task.until ? `${text}, stops at ${clock(task.until)}` : text;
}
const used = (profile: Profile | null) =>
  profile?.lastUsed ? `Last used ${dated(profile.lastUsed)}` : "Not used yet";
function login(profile: Profile | null, task: Task | null) {
  if (profile && task?.running) return "In use";
  // The logins of a task without a profile end with it.
  const until = (profile ? profile.keptUntil : task?.state === "stopped" && task.until) || 0;
  return until > Date.now() ? dated(until) : "Not kept";
}

const rank = ({ task }: { task: Task | null }) => (task ? order.indexOf(task.state) : order.length);

const line = (id: string, profile: Profile | null, task: Task | null) => ({ id, profile, task });

// What the list shows. A profile has one row, also while several tasks want it. A
// task whose profile is not in the list has its own row.
export function rows({ profiles, tasks: all }: Pick<Tasks, "profiles" | "tasks">) {
  // Nothing tells the page when one can no longer start.
  const tasks = all.filter(({ state, until }) => state !== "stopped" || (until ?? 0) > Date.now());
  const known = new Set<string | null>(profiles.map(({ id }) => id));
  const unnamed = tasks
    .filter(({ profile }) => !known.has(profile))
    .map((task) => line(task.task, null, task));
  const kept = profiles.map((profile) => line(profile.id, profile, choose(tasks, profile.id)));
  return [...kept, ...unnamed]
    .toSorted((one, other) => rank(one) - rank(other))
    .map(({ id, profile, task }) => {
      const running = task?.running === true;
      const [state, who, action] = task
        ? states[task.state]
        : (["Not in use", "nobody", "Open"] as const);
      return {
        id,
        kept: profile !== null,
        name: profile?.name ?? "Unnamed",
        state,
        who,
        active: task?.state === "working",
        detail: (now: number) => (task ? detail(task, now) : used(profile)),
        login: login(profile, task),
        action,
        urgent: task?.state === "asking" || task?.state === "away",
        // The task whose browser the owner can stop, once no script runs in it.
        stops: running && task.state !== "saving" ? task.task : null,
        busy: task?.state === "working",
      };
    });
}
export type Row = ReturnType<typeof rows>[number];

const seconds = (time: number) => (time < 60_000 ? `${(time / 1000).toFixed(1)} s` : lasted(time));
type Counts = Omit<Statistics, "start" | "days" | "uses">;
export function facts({ tasks, scripts, scriptTime, asked, taken, owner }: Counts) {
  return [
    ["Tasks", tasks],
    ["Scripts", scripts],
    ["Average script time", scripts === 0 ? "–" : seconds(scriptTime / scripts)],
    ["Times the AI asked you", asked],
    ["Times you took over", taken],
    ["Time in your control", owner < hour ? lasted(owner) : hours(owner)],
  ].map(([name, value]) => [String(name), String(value)] as const);
}

export function browserTime({ start, days }: Pick<Statistics, "start" | "days">) {
  const total = days.reduce((sum, time) => sum + time, 0);
  const most = Math.max(...days);
  // From noon of the last day, because a day in between can have 23 or 25 hours.
  const dates = days.map((time, index) => {
    const date = new Date(start + (days.length - 0.5) * day);
    date.setDate(date.getDate() - (days.length - 1 - index));
    return { at: date.getTime(), time };
  });
  const best = dates.find(({ time }) => time === most);
  return {
    total: hours(total),
    cost: `Browser time, about $${((total / hour) * price).toFixed(2)}`,
    days: dates,
    label:
      best === undefined || most === 0
        ? "No browser has run"
        : `Browser hours a day, highest ${hours(most)} on ${dated(best.at, "long")}`,
  };
}
export type Day = ReturnType<typeof browserTime>["days"][number];
