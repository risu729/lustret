// The page where the owner looks at the browser of a task and can act in it. The
// page of a profile stays open and shows whichever task uses that profile.
// Everything that comes from the agent or a site is shown as text only. What the
// owner types goes to that browser and is kept nowhere.
import { movable } from "./panel.js";
import { address, asking, choose, entitle, lasted, pause, watch } from "./tasks.js";

const lossLimit = 5;
// Until when a press of the start button counts that the page could not send at
// once. Nothing may start long after it.
const wishLimit = 10_000;

const ends = {
  returned: "Tell the AI to continue. The browser stops in 3 min.",
  late: "No input, so it went back to the AI. The browser stops in 3 min.",
  lost: "The screen was lost, so it went back to the AI. The browser stops in 3 min.",
};
const failed = "The screen did not load. Try again.";

const time = (at) =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function refusal({ refused, freeAt }, profile) {
  if (refused === "profile_in_use") {
    const free = freeAt ? ` Free at about ${time(freeAt)}.` : "";
    return ["Browser in use", `Another task uses "${profile}".${free}`];
  }
  if (refused === "too_many_browsers")
    return ["No browser is free", "Stop one of them in Profiles, or try again later."];
  if (refused === "logins_unavailable")
    return ["The logins did not load", "Nothing is lost. Try again in a minute."];
  if (refused === "saving") return ["Saving the browser", "Try again in a few seconds."];
  return ["The browser did not start", "Try again."];
}

// A card stands in the middle of a page that has no screen to show. button says
// what its button does, and urgent that the AI waits for that.
const card = (title, text, { button = null, urgent = false, ready = true } = {}) => ({
  title,
  text,
  button,
  urgent,
  ready,
});
const shows = (profile) => `The next use of "${profile}" shows here.`;
export const unused = (profile) => card("Not in use", shows(profile));

// What the page shows in one state of the runtime: a card, or the panel over the
// screen. who is the one that acts or has to. start is the start button, and ready
// whether it works now.
export function describe(state, profile) {
  const { over, browser, working, request, startable, control, hands, note } = state;
  if (over) return profile ? unused(profile) : card("Ended", "You can close this page.");
  if (browser === "saving") return card("Saving the browser", "Logins are kept.");
  if (browser === "starting")
    return card("Starting the browser", control ? "You can act when it is ready." : "");
  const button = "Take over";
  if (browser === "stopped" && note?.refused)
    return card(...refusal(note, profile), { button: "Retry", ready: startable });
  if (browser === "stopped")
    return request
      ? card("AI needs you", "The browser stopped. Logins come back, open pages do not.", {
          button,
          urgent: true,
          ready: startable,
        })
      : card("Browser stopped", profile ? shows(profile) : "The next script shows here.", {
          button,
          ready: startable,
        });
  if (control === "you") {
    if (!hands.ready) return { status: "Getting ready", who: "you" };
    return { status: "You are in control", who: "you", active: true, finish: true };
  }
  const start = { start: "plain", ready: true };
  if (control === "other") return { status: "On another screen", who: "you", ...start };
  if (control === "away") return { status: "You left", who: "you", ...start, start: "main" };
  start.ready = startable;
  if (working)
    return {
      status: "Script running",
      who: "ai",
      active: true,
      timed: true,
      hint: "View only. Take over when the script ends.",
      ...start,
    };
  const ended = note === "failed" ? failed : (ends[note] ?? null);
  if (request) return { status: "AI needs you", who: "you", note: ended, ...start, start: "main" };
  if (ends[note]) return { status: "Given back", who: "ai", note: ended, stop: true, ...start };
  return {
    status: "Waiting for AI",
    who: "ai",
    timed: true,
    note: ended,
    hint: "View only. Press Take over to use it.",
    ...start,
  };
}

function warning({ typed, sent }) {
  if (typed && sent) return "The AI can read text and files you leave here.";
  if (typed) return "The AI can read text you leave here.";
  return sent ? "The AI can read files you send here." : null;
}

export function page(window, place, name) {
  const { document, location, history, sessionStorage, WebSocket } = window;
  const at = (id) => document.getElementById(id);
  const show = (id, on) => {
    at(id).hidden = !on;
  };
  const say = (id, text) => {
    // A new text is read out, so change it only then.
    if (at(id).textContent !== text) at(id).textContent = text;
    show(id, text !== "");
  };

  let byProfile = place === "profile";
  let profile = byProfile ? name : null;
  // What the runtime last told of all tasks.
  let tasks = [];
  // The task that this page is connected to, and its last state here.
  let task = null;
  let last = null;
  let socket = null;
  // Whether the page shows how things are now.
  let current = false;
  // Names this page while it acts. With it the page goes on by itself after a lost
  // connection, unless another page acts by then.
  let hand = null;
  // What the list said of the task when the runtime closed the connection, because
  // its browser had stopped for long. The page still shows the last state then.
  let asleep = null;
  let wish = 0;
  // Tasks that are over. The list can still have them for a while.
  const ended = new Set();
  // Only loading the page again can help, for example to log in.
  let stuck = false;
  // The screen in the frame. Another one needs a new connection of the frame.
  let shown = null;
  // Connections that failed since the last one that worked.
  let failures = 0;
  // The owner has clicked on the screen, which this page only shows.
  let hinted = false;
  let expanded = false;

  const over = () => Boolean(last?.over);
  const send = (message) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  function frame() {
    const { screen = null, control, hands } = last ?? {};
    const path = control === "you" && hands.ready ? `act/${hand}` : "look";
    const next = screen === null ? null : `${path} ${screen}`;
    if (next === shown) return;
    shown = next;
    // Selkies reads the clipboard when it gets the focus.
    at("desk").allow = `${path === "look" ? "" : "clipboard-read; clipboard-write; "}fullscreen`;
    if (next === null) at("desk").removeAttribute("src");
    else at("desk").src = `/task/${task}/${path}/`;
  }

  function what() {
    if (stuck)
      return card("No connection", "Check the network, then try again.", { button: "Reload" });
    if (task === null) return byProfile && !name ? unused("") : unused(profile);
    if (last) {
      const view = describe(last, profile);
      if (current || (over() && !view.status)) return view;
      if (view.status)
        return {
          status: "Reconnecting",
          who: "nobody",
          note: last.control === "you" ? "Input is off until it reconnects." : null,
        };
    }
    return card("Connecting", "");
  }
  const owner = () => profile ?? "Unnamed";
  function tick() {
    const { timed } = what();
    const since = timed ? last.since : null;
    at("owner").textContent = since ? `${owner()}, ${lasted(Date.now() - since)}` : owner();
  }
  function draw() {
    const view = what();
    const { status, who, note, hint } = view;
    const panel = status !== undefined;
    const acts = Boolean(view.finish);
    const message = last?.request?.message ?? "";
    const lost = acts ? last.hands.lost : null;
    frame();
    show("desk", panel && shown !== null);
    at("desk").inert = !acts;
    at("stage").classList.toggle("lost", who === "nobody");
    show("cover", panel && !acts);
    show("border", acts);
    show("panel", panel);
    show("card", !panel);
    if (!panel) {
      const { title, text, button, urgent, ready } = view;
      say("title", title);
      say("text", text);
      show("place", task !== null || byProfile);
      at("place").textContent = owner();
      say("told", urgent ? message : "");
      show("boot", button !== null);
      at("boot").textContent = button ?? "";
      at("boot").disabled = !ready;
      at("boot").classList.toggle("main", urgent);
      at("card").classList.toggle("urgent", urgent);
      return;
    }
    if (!acts) expanded = false;
    at("panel").classList.toggle("urgent", who === "you" && (acts || view.start === "main"));
    at("dot").className = ["dot", who, view.active && "active"].filter(Boolean).join(" ");
    say("status", status);
    // The request takes the place of the state while the owner acts.
    show("about", !(acts && message));
    show("task", acts && message !== "");
    at("task").ariaExpanded = String(expanded);
    at("asked").textContent = message;
    at("asked").title = expanded ? "" : message;
    show("start", Boolean(view.start));
    at("start").disabled = !view.ready;
    at("start").classList.toggle("main", view.start === "main");
    show("finish", acts);
    say("message", acts || !last?.request ? "" : message);
    show("source", !at("message").hidden);
    show("open", lost !== null);
    at("open").textContent = lost === null ? "" : `Open ${new URL(lost).host}`;
    say("note", note ?? (hinted ? hint : null) ?? "");
    show("stop", Boolean(view.stop));
    at("stop").disabled = !view.ready;
    show("noted", !at("note").hidden);
    show(
      "more",
      ["source", "open", "noted"].some((id) => !at(id).hidden),
    );
    say("warned", (acts && warning(last.hands)) || "");
    show("warning", !at("warned").hidden);
    tick();
  }

  // What can give a page with a closed connection a reason to ask again.
  const listed = () => {
    const own = tasks.filter((one) => one.profile === profile && profile !== null);
    const now = tasks.find((one) => one.task === task);
    return JSON.stringify([now?.state, now?.running, own.map((one) => one.task).toSorted()]);
  };

  function connect() {
    asleep = null;
    stuck = false;
    current = false;
    const path = `/task/${task}/live${hand ? `/${hand}` : ""}`;
    const next = new WebSocket(address(window, path));
    socket = next;
    next.addEventListener("message", ({ data }) => {
      if (next !== socket) return;
      const before = last;
      last = JSON.parse(data);
      current = true;
      failures = 0;
      hand = last.hands?.hand ?? null;
      profile ??= last.profile ?? null;
      if (before?.working !== last.working || before?.control !== last.control) hinted = false;
      if (Date.now() < wish && (last.startable || last.control === "away")) send({ start: true });
      wish = 0;
      if (last.over) ended.add(task);
      if (last.over && profile !== null && !byProfile) {
        // From now on this is the page of the profile, also after a reload.
        byProfile = true;
        history.replaceState(null, "", `/profile/${profile}`);
      }
      draw();
      follow();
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

  function enter(id) {
    const old = socket;
    task = id;
    hand = null;
    last = null;
    failures = 0;
    hinted = false;
    connect();
    old?.close();
  }

  // Go on to the task that this page should show now.
  function follow() {
    // The owner acts, or can still go on with that.
    if (hand) return;
    const left = tasks.filter((one) => !ended.has(one.task));
    const chosen = byProfile ? choose(left, profile, task) : left.find((one) => one.task === name);
    if (chosen && chosen.task !== task) enter(chosen.task);
    else if (asleep !== null && asleep !== listed()) connect();
  }

  function start() {
    if (asleep === null) {
      send({ start: true });
      return;
    }
    wish = Date.now() + wishLimit;
    connect();
  }

  at("start").addEventListener("click", start);
  at("boot").addEventListener("click", () => (stuck ? location.reload() : start()));
  at("finish").addEventListener("click", () => send({ return: true }));
  at("stop").addEventListener("click", () => send({ stop: true }));
  at("open").addEventListener("click", () => send({ open: true }));
  at("cover").addEventListener("click", () => {
    hinted = true;
    draw();
  });
  function expand() {
    expanded = !expanded;
    draw();
  }
  // A click with the pointer comes from the grip.
  at("task").addEventListener("click", ({ detail }) => detail === 0 && expand());
  movable(window, {
    panel: at("panel"),
    grip: at("grip"),
    handle: at("move"),
    clicked: (target) => at("task").contains(target) && expand(),
  });

  // The list has a button to go on with a takeover.
  if (sessionStorage.getItem("take") === location.pathname) wish = Date.now() + wishLimit;
  sessionStorage.removeItem("take");

  show("stage", true);
  if (byProfile) draw();
  else enter(name);
  window.setInterval(tick, 1000);
  watch(window, {
    told(all, again) {
      ({ tasks } = all);
      entitle(document, tasks);
      const others = asking(tasks).filter((one) => one.task !== task).length;
      show("mark", others > 0);
      const label =
        others > 0 ? `Profiles, ${others} need${others > 1 ? "" : "s"} you` : "Profiles";
      at("all").ariaLabel = label;
      at("all").title = label;
      if (again) {
        stuck = false;
        // The connection to the task can have been lost without a word, too.
        if (task !== null && !over()) {
          const old = socket;
          failures = 0;
          connect();
          old.close();
        }
      }
      follow();
      draw();
    },
    lost(times) {
      // The login can have ended, which a refused connection does not tell.
      if (times <= lossLimit || socket?.readyState === WebSocket.OPEN) return;
      stuck = true;
      draw();
    },
  });
}
