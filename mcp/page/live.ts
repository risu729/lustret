// The list of all tasks. One connection to it stays open while the owner goes from
// one page to another, so that the next page knows at once what runs.
import { type Statistics, type Tasks, address, asking, pause } from "./tasks.ts";

export interface Known {
  // What the runtime last told, and null before that.
  all: Tasks | null;
  statistics: Statistics | null;
  // How often in a row the connection was lost.
  losses: number;
  // How often it came back.
  returns: number;
}
type Message = { stop: string } | { statistics: number };
export type Live = ReturnType<typeof watch>;

export function watch(window: Window & typeof globalThis) {
  const { document, WebSocket } = window;
  const listeners = new Set<() => void>();
  let known: Known = { all: null, statistics: null, losses: 0, returns: 0 };
  let socket: WebSocket;
  // The timer of the next try.
  let waiting: number | null = null;

  function change(news: Partial<Known>) {
    known = { ...known, ...news };
    for (const listener of listeners) listener();
  }
  function open() {
    waiting = null;
    const next = new WebSocket(address(window.location, "/live"));
    socket = next;
    let answered = true;
    let closed = false;
    function end(reason?: string) {
      if (closed) return;
      closed = true;
      window.clearInterval(timer);
      // The login has ended. The browser asks for a new one.
      if (reason === "login") {
        window.location.reload();
        return;
      }
      change({ losses: known.losses + 1 });
      waiting = window.setTimeout(open, pause(known.losses));
    }
    // A connection can be lost without a word, for example while a phone sleeps.
    const timer = window.setInterval(() => {
      if (!answered) {
        next.close();
        end();
      } else if (next.readyState === WebSocket.OPEN) {
        answered = false;
        next.send("ping");
      }
    }, 20_000);
    next.addEventListener("message", ({ data }) => {
      answered = true;
      if (data === "pong") return;
      const { statistics, ...all } = JSON.parse(data);
      if (statistics) {
        change({ statistics });
        return;
      }
      // Also seen while the page is behind another one.
      document.title = asking(all.tasks).length > 0 ? "AI needs you – Lustret" : "Lustret";
      change({ all, losses: 0, returns: known.returns + (known.losses > 0 ? 1 : 0) });
    });
    next.addEventListener("close", ({ reason }) => end(reason));
  }
  // The next try can be a minute away.
  function hurry() {
    if (waiting === null) return;
    window.clearTimeout(waiting);
    open();
  }
  open();
  window.addEventListener("online", hurry);

  return {
    hurry,
    get: () => known,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    // Says whether the message was sent.
    send(message: Message) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    // Tasks that are over. The list can still have them for a while.
    ended: new Set<string>(),
    // The path of the page that the owner opens to go on with a takeover.
    wanted: null as string | null,
  };
}
