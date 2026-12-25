// The page that lists every profile and every task without one, with statistics.
// It shows no site and nothing that the AI wrote.
import { choose, entitle, lasted, watch } from "./tasks.js";

const hour = 60 * 60_000;
const day = 24 * hour;
// In US dollars, by Cloudflare's prices of 2026-12 for a browser that waits.
const price = 0.04;

const dated = (at, month = "short") =>
  new Date(at).toLocaleDateString("en-US", { month, day: "numeric" });
export function hours(time) {
  if (time === 0) return "0 h";
  return time < 0.05 * hour ? "<0.1 h" : `${(time / hour).toFixed(1)} h`;
}

// The text of a state, who has to do something, what the owner can do, and since
// when it is like that.
const since = (time) => `For ${time}`;
const states = {
  starting: ["Starting", "you", "Open", () => "You can act when it is ready"],
  asking: ["AI needs you", "you", "Open", (time) => `${time} ago`],
  away: ["You left", "you", "Take over"],
  owner: ["You are in control", "you", "Open", since],
  working: ["Script running", "ai", "Watch", since],
  idle: ["Waiting for AI", "ai", "Watch", since],
  saving: ["Stopping", "nobody", "Open", () => "Logins are being saved"],
};
const order = ["asking", "away", "starting", "owner", "working", "idle", "saving"];

function detail(task, now) {
  if (task.state === "away") {
    const left = task.until - now;
    return left > 0 ? `Back to the AI in ${lasted(left)}` : "Back to the AI soon";
  }
  return task.since ? states[task.state][3](lasted(now - task.since)) : "";
}
function login(profile, running) {
  if (profile && running) return "In use";
  return profile?.keptUntil > Date.now() ? dated(profile.keptUntil) : "Not kept";
}

const rank = ({ task }) => (task ? order.indexOf(task.state) : order.length);

// What the list shows. A profile has one row, also while several tasks want it.
export function rows({ profiles, tasks }) {
  const unnamed = tasks.filter(({ profile }) => profile === null).map((task) => ({ task }));
  const named = profiles.map((profile) => ({ profile, task: choose(tasks, profile.name) }));
  return [...named, ...unnamed]
    .toSorted((one, other) => rank(one) - rank(other))
    .map(({ profile, task }) => {
      const name = profile?.name ?? "Unnamed";
      const running = task?.running === true;
      const [state, who, action] = states[task?.state] ?? ["Not in use", "nobody", "Open"];
      return {
        id: profile ? name : task.task,
        name,
        state,
        who,
        active: task?.state === "working",
        detail: (now) => (task ? detail(task, now) : `Last used ${dated(profile.lastUsed)}`),
        login: login(profile, running),
        action,
        urgent: ["asking", "away"].includes(task?.state),
        href: profile ? `/profile/${name}` : `/task/${task.task}`,
        // The task whose browser the owner can stop, once no script runs in it.
        stops: running && task.state !== "saving" ? task.task : null,
        busy: task?.state === "working",
      };
    });
}

const seconds = (time) => (time < 60_000 ? `${(time / 1000).toFixed(1)} s` : lasted(time));
export function facts({ tasks, scripts, scriptTime, asked, taken, owner }) {
  return [
    ["Tasks", tasks],
    ["Scripts", scripts],
    ["Average script time", scripts === 0 ? "–" : seconds(scriptTime / scripts)],
    ["Times the AI asked you", asked],
    ["Times you took over", taken],
    ["Time in your control", owner < hour ? lasted(owner) : hours(owner)],
  ].map(([name, value]) => [name, String(value)]);
}

export function list(window) {
  const { document, sessionStorage } = window;
  const at = (id) => document.getElementById(id);
  const make = (tag, properties, ...children) => {
    const element = Object.assign(document.createElement(tag), properties);
    element.append(...children);
    return element;
  };
  // Sends a message to the runtime, from the moment the page is connected.
  let send;

  // The elements of each row stay, so that a button keeps the focus.
  let present = new Map();
  let shown = [];
  let uses = new Map();
  // The tasks whose browser this page has asked to stop. A script that began
  // before that goes on.
  let stopping = [];

  function created() {
    const parts = {
      name: make("span", { className: "name" }),
      dot: make("span", { ariaHidden: "true" }),
      state: make("span", { className: "state" }),
      detail: make("span", { className: "small" }),
      login: make("span", { className: "wide quiet" }),
      hours: make("span", { className: "wide number" }),
      stop: make("button", { type: "button", textContent: "Stop" }),
      open: make("a", { className: "button" }),
    };
    parts.stop.addEventListener("click", () => {
      if (!send({ stop: parts.stops })) return;
      stopping.push(parts.stops);
      parts.stop.disabled = true;
    });
    parts.open.addEventListener("click", ({ ctrlKey, metaKey, shiftKey }) => {
      // The next page goes on with the takeover by itself, but not one in another tab.
      const goes = !ctrlKey && !metaKey && !shiftKey;
      if (goes && parts.open.textContent === "Take over")
        sessionStorage.setItem("take", parts.href);
      else sessionStorage.removeItem("take");
    });
    const text = make("span", { className: "lines" }, parts.state, parts.detail);
    parts.row = make(
      "li",
      {},
      parts.name,
      make("span", { className: "status" }, parts.dot, text),
      parts.login,
      parts.hours,
      make("span", { className: "actions" }, parts.stop, parts.open),
    );
    return parts;
  }
  function fill(parts, row) {
    parts.href = row.href;
    parts.stops = row.stops;
    parts.row.className = row.urgent ? "urgent" : "";
    parts.name.textContent = row.name;
    parts.dot.className = ["dot", row.who, row.active && "active"].filter(Boolean).join(" ");
    parts.state.textContent = row.state;
    parts.login.textContent = row.login;
    parts.stop.hidden = row.stops === null;
    parts.stop.disabled = row.busy || stopping.includes(row.stops);
    parts.stop.ariaLabel = `Stop the browser: ${row.name}`;
    parts.open.textContent = row.action;
    parts.open.href = row.href;
    parts.open.ariaLabel = `${row.action}: ${row.name}`;
    parts.open.classList.toggle("main", row.urgent);
  }

  function tick() {
    const now = Date.now();
    for (const row of shown) present.get(row.id).detail.textContent = row.detail(now);
  }
  function measure() {
    for (const { id } of shown) present.get(id).hours.textContent = hours(uses.get(id) ?? 0);
  }
  function draw(all) {
    const running = all.tasks.filter((task) => task.running);
    const rests = running.filter(({ state }) => state !== "working");
    shown = rows(all);
    stopping = stopping.filter((id) => rests.some(({ task }) => task === id));
    present = new Map(shown.map(({ id }) => [id, present.get(id) ?? created()]));
    for (const row of shown) fill(present.get(row.id), row);
    const elements = [...present.values()].map(({ row }) => row);
    const before = [...at("rows").children];
    if (elements.length !== before.length || elements.some((row, index) => row !== before[index]))
      at("rows").replaceChildren(...elements);
    at("running").textContent = `${running.length} of ${all.browsers} browsers running`;
    at("empty").hidden = shown.length > 0;
    at("filled").hidden = shown.length === 0;
    tick();
    measure();
  }

  let days = [];
  function count({ start, days: times, uses: used, ...all }) {
    uses = new Map(used);
    measure();
    const total = times.reduce((sum, time) => sum + time, 0);
    const most = Math.max(...times);
    at("total").textContent = hours(total);
    at("cost").textContent = `Browser time, about $${((total / hour) * price).toFixed(2)}`;
    // From noon of the last day, because a day in between can have 23 or 25 hours.
    days = times.map((time, index) => {
      const date = new Date(start + (times.length - 0.5) * day);
      date.setDate(date.getDate() - (times.length - 1 - index));
      return [date, time];
    });
    const bars = times.map((time) => {
      const bar = make("span", {});
      bar.style.height = time === 0 ? "0" : `max(3px, ${(time / most) * 100}%)`;
      return make("span", {}, bar);
    });
    at("chart").replaceChildren(...bars);
    const [best] = days[times.indexOf(most)];
    at("chart").ariaLabel =
      most === 0
        ? "No browser has run"
        : `Browser hours a day, highest ${hours(most)} on ${dated(best, "long")}`;
    at("from").textContent = dated(days[0][0]);
    at("to").textContent = dated(days.at(-1)[0]);
    const lines = facts(all).flatMap(([name, value]) => [
      make("dt", { textContent: name }),
      make("dd", { textContent: value }),
    ]);
    at("facts").replaceChildren(...lines);
  }
  function point({ clientX }) {
    if (days.length === 0) return;
    const { left, width } = at("chart").getBoundingClientRect();
    const index = Math.floor(((clientX - left) / width) * days.length);
    const [date, time] = days[Math.max(0, Math.min(index, days.length - 1))];
    at("day").textContent = `${dated(date)}: ${hours(time)}`;
  }
  at("chart").addEventListener("pointermove", point);
  at("chart").addEventListener("pointerdown", point);
  at("chart").addEventListener("pointerleave", () => {
    at("day").textContent = "Hours a day";
  });

  at("list").hidden = false;
  window.setInterval(tick, 1000);
  send = watch(window, {
    told({ statistics, ...all }) {
      at("offline").hidden = true;
      if (statistics) {
        count(statistics);
        return;
      }
      entitle(document, all.tasks);
      draw(all);
      send({ statistics: new Date().getTimezoneOffset() });
    },
    lost() {
      stopping = [];
      at("offline").hidden = false;
    },
  });
}
