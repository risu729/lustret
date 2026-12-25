// What the owner's pages share: the list of all tasks and how to speak of time.
const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

export function lasted(time) {
  if (time < minute) return `${Math.max(0, Math.floor(time / second))} s`;
  if (time < hour) return `${Math.floor(time / minute)} min`;
  if (time < 2 * day) return `${Math.floor(time / hour)} h`;
  return `${Math.floor(time / day)} days`;
}

// The task whose browser a page of this profile shows: the one that runs, the one
// that the page shows already, or the last one that waits for its owner.
export function choose(tasks, profile, now = null) {
  const own = tasks.filter((one) => one.profile === profile);
  const running = own.find((one) => one.running);
  return running ?? own.find((one) => one.task === now) ?? own.at(0) ?? null;
}

export const asking = (tasks) => tasks.filter(({ state }) => state === "asking");

// Also seen while the page is behind another one.
export function entitle(document, tasks) {
  document.title = asking(tasks).length > 0 ? "AI needs you – Lustret" : "Lustret";
}

export const address = ({ location }, path) => `${location.origin.replace("http", "ws")}${path}`;

// How long to wait before the next try after some failed ones.
export const pause = (failures) => Math.min(minute, 500 * 2 ** failures);

// Stay connected to the list for as long as the page is open. told gets each
// message and whether the connection was lost before it, and lost how often in a
// row that has happened. Returns what sends a message, and says whether it did.
export function watch(window, { told, lost }) {
  const { WebSocket } = window;
  let losses = 0;
  let socket;
  function open() {
    const next = new WebSocket(address(window, "/live"));
    socket = next;
    let answered = true;
    let closed = false;
    let timer;
    function end(reason) {
      if (closed) return;
      closed = true;
      window.clearInterval(timer);
      // The login has ended. The browser asks for a new one.
      if (reason === "login") {
        window.location.reload();
        return;
      }
      losses += 1;
      lost(losses);
      window.setTimeout(open, pause(losses));
    }
    // A connection can be lost without a word, for example while a phone sleeps.
    timer = window.setInterval(() => {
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
      const again = losses > 0;
      losses = 0;
      told(JSON.parse(data), again);
    });
    next.addEventListener("close", ({ reason }) => end(reason));
  }
  open();
  return (message) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  };
}
