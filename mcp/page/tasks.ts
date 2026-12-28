// What the runtime tells the owner's pages about all tasks, and how the pages speak
// of time.
const second = 1000;
const minute = 60 * second;
export const hour = 60 * minute;
export const day = 24 * hour;

export type TaskState =
  | "starting"
  | "asking"
  | "away"
  | "owner"
  | "working"
  | "idle"
  | "saving"
  | "stopped";
export interface Task {
  task: string;
  profile: string | null;
  state: TaskState;
  // Whether it has a browser now.
  running: boolean;
  since: number | null;
  // When that ends by itself, for a waiting browser with its stop, or until when a
  // stopped one can start again.
  until: number | null;
}
// What the runtime tells of a task whose browser the owner can start again.
export type Stopped = Pick<Task, "task" | "profile" | "until">;
export interface Profile {
  id: string;
  // What the AI has called it. Several can have the same name.
  name: string;
  // Null before its first use.
  lastUsed: number | null;
  keptUntil: number | null;
}
// All times are in milliseconds, and days has the browser time of each day.
export interface Statistics {
  start: number;
  days: number[];
  uses: [id: string, time: number][];
  tasks: number;
  scripts: number;
  scriptTime: number;
  asked: number;
  taken: number;
  owner: number;
}
export interface Tasks {
  browsers: number;
  profiles: Profile[];
  tasks: Task[];
}

export function lasted(time: number) {
  if (time < minute) return `${Math.max(0, Math.floor(time / second))} s`;
  if (time < hour) return `${Math.floor(time / minute)} min`;
  if (time < 2 * day) return `${Math.floor(time / hour)} h`;
  return `${Math.floor(time / day)} days`;
}

export const clock = (at: number) =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

// What tells two rows or pages of the same name apart.
export const short = (id: string) => id.slice(0, 8);

export const named = (profiles: Profile[], id: string) =>
  profiles.find((profile) => profile.id === id)?.name ?? short(id);

// The task whose browser a page of this profile shows: the one that runs, the one
// that the page shows already, the last one that waits for its owner, or the last
// one that has stopped.
export function choose(tasks: Task[], profile: string | null, now: string | null = null) {
  const own = tasks.filter((one) => one.profile === profile);
  const running = own.find((one) => one.running);
  return running ?? own.find((one) => one.task === now) ?? own.at(0) ?? null;
}

export const asking = (tasks: Task[]) => tasks.filter(({ state }) => state === "asking");

export const address = ({ origin }: Location, path: string) =>
  `${origin.replace("http", "ws")}${path}`;

// How long to wait before the next try after some failed ones.
export const pause = (failures: number) => Math.min(minute, 500 * 2 ** failures);
