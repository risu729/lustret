// One page that shows the browser of a task and lets the owner act in it. The page
// of a profile stays open and shows whichever task uses that profile.
import {
  type Card,
  type Panel,
  type State,
  card,
  describe,
  signInLines,
  unused,
  warning,
} from "./describe.ts";
import type { Live } from "./live.ts";
import { screens } from "./screen.ts";
import { address, choose, named, pause } from "./tasks.ts";

const lossLimit = 5;
// Until when a press of the start button counts that the page could not send at
// once. Nothing may start long after it.
const wishLimit = 10_000;

export interface View {
  shown: Card | Panel;
  // The task whose browser this is, if one uses the profile.
  task: string | null;
  owner: string;
  // What the AI asks for, as text of the AI.
  message: string;
  // Since when the state is like that, if that is worth telling.
  since: number | null;
  warned: string | null;
  // A page that the owner can open again.
  lost: string | null;
  // Which sign-ins did not go through, one line for each tab.
  signIns: string[];
  // Whether there is a picture.
  screen: boolean;
}
export type Place = "task" | "profile";
export type Stage = ReturnType<typeof open>;

export const connecting: View = {
  shown: card("Connecting", ""),
  task: null,
  owner: "",
  message: "",
  since: null,
  warned: null,
  lost: null,
  signIns: [],
  screen: false,
};

// id is that of the profile or of the task. desk holds the screen, draw gets what
// to show each time it changes, and moved the profile that this page is for from
// now on, because its task is over.
export function open(
  window: Window & typeof globalThis,
  {
    live,
    place,
    id,
    desk: holder,
    draw: show,
    moved,
  }: {
    live: Live;
    place: Place;
    id: string;
    desk: HTMLElement;
    draw: (view: View) => void;
    moved: (profile: string) => void;
  },
) {
  const { location, WebSocket } = window;
  let profile = place === "profile" ? id : null;
  let known = live.get();
  // The task that this page is connected to, and its last state here.
  let task: string | null = null;
  let last: State | null = null;
  let socket: WebSocket | null = null;
  // Whether the page shows how things are now.
  let current = false;
  let hand: string | null = null;
  // What the list said of the task when the runtime closed the connection, because
  // its browser had stopped for long. The page still shows the last state then.
  let asleep: string | null = null;
  let wish = 0;
  // Only loading the page again can help, for example to log in.
  let stuck = false;
  // Connections that failed since the last one that worked.
  let failures = 0;
  // The owner has clicked on the screen, which this page only shows.
  let hinted = false;
  const desk = screens(window, holder, () => draw());

  const tasks = () => known.all?.tasks ?? [];
  const title = () => (profile === null ? null : named(known.all?.profiles ?? [], profile));
  const over = () => Boolean(last?.over);
  const send = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  function frame() {
    const look = `/task/${task}/look/`;
    if (!last) {
      // The list knows of most screens before the task tells of it.
      const one = tasks().find((other) => other.task === task);
      if (one?.running && ["working", "idle", "asking"].includes(one.state)) desk.expect(look);
      return;
    }
    const { browser, screen = null, control, hands } = last;
    if (browser !== "running") {
      desk.clear();
      return;
    }
    const acts = control === "you" && hands?.ready === true;
    desk.show(acts ? `/task/${task}/act/${hand}/` : look, screen, acts);
  }

  function what(): Card | Panel {
    if (stuck)
      return card("No connection", "Check the network, then try again.", { button: "Reload" });
    if (task === null) {
      if (!known.all || known.losses > 0) return card("Connecting", "");
      const own = known.all.profiles.find((one) => one.id === id);
      return own
        ? unused(own.name)
        : card("Not in the list", "This profile may have been deleted.");
    }
    if (last) {
      // The owner can act once the screen for that is there.
      const waits = desk.pending() && last.hands;
      const state = waits ? { ...last, hands: { ...waits, ready: false } } : last;
      const view = describe(state, title());
      if (current || (over() && "title" in view)) return view;
      if ("status" in view)
        return {
          status: "Reconnecting",
          who: "nobody",
          note: last.control === "you" ? "Input is off until it reconnects." : null,
          faded: true,
        };
    }
    return desk.visible() ? { status: "Connecting", who: "nobody" } : card("Connecting", "");
  }
  function draw() {
    frame();
    let shown = what();
    let hands: State["hands"] | null = null;
    let since: number | null = null;
    if ("status" in shown) {
      if (shown.finish) hands = last?.hands ?? null;
      if (shown.timed) since = last?.since ?? null;
      if (hinted && !shown.note) shown = { ...shown, note: shown.hint ?? null };
    }
    show({
      shown,
      task,
      owner: title() ?? "Unnamed",
      message: last?.request?.message ?? "",
      since,
      warned: hands && warning(hands),
      lost: hands?.lost ?? null,
      signIns: last && current ? signInLines(last) : [],
      screen: desk.visible(),
    });
  }

  // What can give a page with a closed connection a reason to ask again.
  const listed = () => {
    const own = tasks().filter((one) => one.profile === profile && profile !== null);
    const now = tasks().find((one) => one.task === task);
    return JSON.stringify([now?.state, now?.running, own.map((one) => one.task).toSorted()]);
  };

  function connect() {
    asleep = null;
    stuck = false;
    current = false;
    const path = `/task/${task}/live${hand ? `/${hand}` : ""}`;
    const next = new WebSocket(address(location, path));
    socket = next;
    next.addEventListener("message", ({ data }) => {
      if (next !== socket || task === null) return;
      const before = last;
      const state: State = JSON.parse(data);
      last = state;
      current = true;
      failures = 0;
      hand = state.hands?.hand ?? null;
      profile ??= state.profile ?? null;
      if (before?.working !== state.working || before?.control !== state.control) hinted = false;
      if (Date.now() < wish && (state.startable || state.control === "away")) send({ start: true });
      wish = 0;
      if (state.over) live.ended.add(task);
      draw();
      if (state.over && profile !== null && place === "task") moved(profile);
      else follow();
    });
    next.addEventListener("close", ({ reason }) => {
      if (next !== socket || over()) return;
      // The login has ended. The browser asks for a new one.
      if (reason === "login") {
        location.reload();
        return;
      }
      // The list tells when there is something new to see.
      if (reason === "idle") {
        asleep = listed();
        return;
      }
      current = false;
      wish = 0;
      failures += 1;
      stuck = failures > lossLimit;
      draw();
      if (!stuck) window.setTimeout(() => next === socket && connect(), pause(failures));
    });
    draw();
  }

  function enter(next: string) {
    const old = socket;
    task = next;
    hand = null;
    last = null;
    failures = 0;
    hinted = false;
    desk.clear();
    connect();
    old?.close();
  }

  // Go on to the task that this page should show now.
  function follow() {
    // The owner acts, or can still go on with that.
    if (hand) return;
    const left = tasks().filter((one) => !live.ended.has(one.task));
    const chosen = place === "profile" ? choose(left, profile, task) : null;
    if (chosen && chosen.task !== task) enter(chosen.task);
    else if (asleep !== null && asleep !== listed()) connect();
  }

  function start() {
    if (stuck) location.reload();
    else if (asleep === null) send({ start: true });
    else {
      wish = Date.now() + wishLimit;
      connect();
    }
  }

  // The list has a button to go on with a takeover.
  if (live.wanted === location.pathname) wish = Date.now() + wishLimit;
  live.wanted = null;

  const leave = live.subscribe(() => {
    const before = known;
    known = live.get();
    if (known.losses > before.losses) {
      // The login can have ended, which a refused connection does not tell.
      if (known.losses <= lossLimit || socket?.readyState === WebSocket.OPEN) return;
      stuck = true;
      draw();
      return;
    }
    if (known.all === before.all) return;
    if (known.returns !== before.returns) {
      stuck = false;
      // The connection to the task can have been lost without a word, too.
      if (task !== null && !over()) {
        const old = socket;
        failures = 0;
        connect();
        old?.close();
      }
    }
    follow();
    draw();
  });
  live.hurry();
  if (place === "task") enter(id);
  else follow();
  draw();

  return {
    start,
    finish: () => send({ return: true }),
    stop: () => send({ stop: true }),
    reopen: () => send({ open: true }),
    // A click on a screen that the page only shows.
    touch() {
      hinted = true;
      draw();
    },
    close() {
      leave();
      const old = socket;
      socket = null;
      old?.close();
      desk.clear();
    },
  };
}
