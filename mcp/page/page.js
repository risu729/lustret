// The page where the owner looks at the browser of a task and can act in it. The
// page of a profile stays open and shows whichever task uses that profile. The
// first page lists them all.
// Everything that comes from the agent or a site is shown as text only. What the
// owner types goes to that browser and is kept nowhere.
const at = (id) => document.getElementById(id);
const show = (id, on) => {
  at(id).hidden = !on;
};

const notes = {
  returned: "AI に戻しました。AI とのチャットに戻り、続けるように伝えてください。",
  late: "しばらく操作がなかったので、操作を終えました。",
  failed: "画面を表示できないので、操作を終えました。もう一度試せます。",
  ended: "タスクを終えました。このページは閉じてかまいません。",
  lost: "画面を表示できなくなったので、タスクを終えました。",
  no_task: "このタスクは終わっているか、見つかりません。",
};
const refusals = {
  saving: "ブラウザを保存しています。数秒後にもう一度押してください。",
  profile_in_use: "別のタスクが同じプロファイルを使っています。",
  too_many_browsers: "ほかのタスクがブラウザをすべて使っています。あとでもう一度押してください。",
};

function noted({ reason, refused, freeAt }) {
  if (!refused) return notes[reason] ?? "";
  const free = freeAt ? ` ${new Date(freeAt).toLocaleTimeString("ja")} ごろに空く見込みです。` : "";
  return (refusals[refused] ?? "ブラウザを始められませんでした。") + free;
}

// What the page says and offers in one state of the runtime.
function describe({ over, browser, working, request, startable, control, hands, note }) {
  const noteText = note ? noted(typeof note === "string" ? { reason: note } : note) : "";
  if (over) {
    if (note === "lost") return { status: notes.lost };
    return { status: [note === "late" && notes.late, notes[over]].filter(Boolean).join(" ") };
  }
  if (control === "you")
    return { status: hands.ready ? "あなたが操作しています。" : "操作の準備をしています。" };
  if (control === "other")
    return { status: "別の画面で操作しています。", start: "この画面で操作する" };
  if (control === "away") return { status: "あなたの操作が途中です。", start: "操作を続ける" };
  const start = startable ? "操作を始める" : null;
  const say = (text) => ({ status: [noteText, text].filter(Boolean).join(" "), start });
  if (browser === "saving") return say("ブラウザを保存しています。");
  if (working) return say("AI が操作しています。その間は見るだけです。");
  if (request)
    return say(
      browser === "stopped"
        ? "AI が、あなたの操作を待っています。ブラウザは止まっています。始めるとログインは戻りますが、開いていたページは閉じています。"
        : "AI が、あなたの操作を待っています。",
    );
  if (browser === "stopped")
    return say("ブラウザは止まっています。AI が使い始めると、ここに映ります。");
  // Nothing can start until the last takeover has come to its end.
  return say(startable ? "AI は操作していません。" : "操作を終えています。");
}

const states = {
  working: "AI が操作しています",
  owner: "あなたが操作しています",
  away: "あなたの操作が途中です",
  asking: "あなたの操作を待っています",
  idle: "AI は操作していません",
};

// The task whose browser a page of this profile shows: the one that runs, the one
// that the page shows already, or the last one that waits for its owner.
const choose = ({ tasks }, profile, now = null) => {
  const own = tasks.filter((one) => one.profile === profile);
  const running = own.find((one) => one.running);
  return running ?? own.find((one) => one.task === now) ?? own.at(0) ?? null;
};

let [, place, name] = /^\/(?:(task|profile)\/([^/]*))?/u.exec(location.pathname);
let profile = place === "profile" ? name : null;
// What the runtime last told of all tasks.
let all = { profiles: [], tasks: [] };
// The task that this page is connected to.
let task = null;
let socket = null;
// Names this page while it acts. With it the page goes on by itself after a lost
// connection, unless another page acts by then.
let hand = null;
// What the list said of the task when the runtime closed the connection, because
// its browser had stopped for long. The page still shows the last state then.
let asleep = null;
// Until when the start button that the owner pressed on such a page counts. Nothing
// may start long after that.
let wish = 0;
const wishLimit = 10_000;
// Tasks that are over. The list can still have them for a while.
const ended = new Set();
// The last state of the task in this page.
let last = null;
// The start button loads the page again, for example to log in.
let stuck = false;
let typed = false;
let sent = false;
// The screen in the frame. Another one needs a new connection of the frame.
let shown = null;
// Connections that failed since the last one that worked.
let failures = 0;
const lossLimit = 5;
let over = false;

const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

function frame(path, screen) {
  const key = screen === null ? null : `${path} ${screen}`;
  if (key === shown) return;
  shown = key;
  // Selkies reads the clipboard when it gets the focus.
  at("desk").allow = `${path === "look" ? "" : "clipboard-read; clipboard-write; "}fullscreen`;
  if (key === null) at("desk").removeAttribute("src");
  else at("desk").src = `/task/${task}/${path}/`;
  show("desk", key !== null);
}

function render(state) {
  const { status, start = null } = describe(state);
  const { screen = null, request, control, hands } = state;
  const ready = control === "you" && hands.ready;
  at("status").textContent = status;
  show("start", start !== null);
  show("before", start !== null);
  at("start").textContent = start ?? "";
  show("asked", Boolean(request?.message));
  at("message").textContent = request?.message ?? "";
  show("finish", ready);
  show("lost", ready && hands.lost !== null);
  at("open").textContent = `${hands?.lost} を開く`;
  if (!ready) at("ending").close();
  typed = ready && hands.typed;
  sent = ready && hands.sent;
  frame(ready ? `act/${hand}` : "look", screen);
}

const address = (path) => `${location.origin.replace("http", "ws")}${path}`;

// What can give a page with a closed connection a reason to ask again.
const listed = () => {
  const own = all.tasks.filter((one) => one.profile === profile && profile !== null);
  const ids = own.map((one) => one.task).toSorted();
  return JSON.stringify([all.tasks.find((one) => one.task === task), ids]);
};

// No input may go to a browser whose state this page does not know.
function lock() {
  at("desk").inert = true;
  at("ending").close();
  for (const id of ["start", "before", "finish", "lost"]) show(id, false);
}
function give(up) {
  stuck = up;
  if (!up) return;
  lock();
  at("status").textContent = "接続できません。";
  at("start").textContent = "接続し直す";
  show("start", true);
}

function connect() {
  asleep = null;
  give(false);
  lock();
  const next = new WebSocket(address(`/task/${task}/live${hand ? `/${hand}` : ""}`));
  socket = next;
  next.addEventListener("message", ({ data }) => {
    if (next !== socket) return;
    const state = JSON.parse(data);
    last = state;
    failures = 0;
    over = Boolean(state.over);
    hand = state.hands?.hand ?? null;
    profile ??= state.profile ?? null;
    at("desk").inert = false;
    render(state);
    if (Date.now() < wish && state.startable) send({ start: true });
    wish = 0;
    if (over) ended.add(task);
    if (over && profile !== null && place === "task") {
      // From now on this is the page of the profile, also after a reload.
      place = "profile";
      name = profile;
      history.replaceState(null, "", `/profile/${profile}`);
    }
    follow();
  });
  next.addEventListener("close", ({ reason }) => {
    if (next !== socket || over) return;
    // The login has ended. The browser asks for a new one.
    if (reason === "login") return location.reload();
    // The list tells when there is something new to see.
    if (reason === "idle") {
      asleep = listed();
      return;
    }
    lock();
    wish = 0;
    failures += 1;
    if (failures > lossLimit) return give(true);
    at("status").textContent = "接続し直しています。";
    setTimeout(() => next === socket && connect(), 500 * 2 ** failures);
  });
}

function enter(id) {
  const old = socket;
  task = id;
  hand = null;
  over = false;
  wish = 0;
  last = null;
  failures = 0;
  frame("look", null);
  show("asked", false);
  at("status").textContent = "接続しています。";
  connect();
  old?.close();
}

// Go on to the task that this page should show now.
function follow() {
  // The owner acts, or can still go on with that.
  if (hand) return;
  const tasks = all.tasks.filter((one) => !ended.has(one.task));
  const chosen =
    place === "task" ? tasks.find((one) => one.task === name) : choose({ tasks }, profile, task);
  if (chosen && chosen.task !== task) enter(chosen.task);
  else if (asleep !== null && asleep !== listed()) connect();
}

function link(href, text) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.textContent = text;
  return anchor;
}
function row(href, text, one) {
  const item = document.createElement("li");
  item.append(link(href, text), ` ${one ? states[one.state] : "使われていません"}`);
  return item;
}
function list() {
  const { profiles, tasks } = all;
  const own = tasks.filter((one) => one.profile === null);
  at("profiles").replaceChildren(
    ...profiles.map((one) => row(`/profile/${one}`, one, choose(all, one))),
  );
  at("unnamed").replaceChildren(
    ...own.map((one) => row(`/task/${one.task}`, one.task.slice(0, 8), one)),
  );
  const asking = tasks.filter(({ state }) => state === "asking");
  const others = asking.filter((one) => one.task !== task);
  at("others").replaceChildren(
    "AI がほかの画面でも操作を待っています：",
    ...others.flatMap((one) => [
      " ",
      link(`/task/${one.task}`, one.profile ?? one.task.slice(0, 8)),
    ]),
  );
  show("others", place !== undefined && others.length > 0);
  // Also seen while this page is behind another one.
  document.title = asking.length > 0 ? "操作待ち – Lustret" : "Lustret";
}

// What the page says while it has no connection to a task.
function rest() {
  if (last) return render(last);
  show("start", false);
  if (task !== null) at("status").textContent = "接続しています。";
  else
    at("status").textContent =
      place === "profile"
        ? "このプロファイルを使っているタスクはありません。AI が使い始めると、ここに映ります。"
        : "";
}

// The list of all tasks. It stays connected for as long as the page is open.
let losses = 0;
function watch() {
  const next = new WebSocket(address("/live"));
  let answered = true;
  let closed = false;
  let timer;
  const end = (reason) => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (reason === "login") return location.reload();
    losses += 1;
    // The login can have ended, which a refused connection does not tell.
    if (losses > lossLimit && socket?.readyState !== WebSocket.OPEN) give(true);
    else if (!place) at("status").textContent = "接続し直しています。";
    setTimeout(watch, Math.min(60_000, 500 * 2 ** losses));
  };
  // A connection can be lost without a word, for example while a phone sleeps.
  timer = setInterval(() => {
    if (!answered) {
      next.close();
      return end();
    }
    if (next.readyState !== WebSocket.OPEN) return;
    answered = false;
    next.send("ping");
  }, 20_000);
  next.addEventListener("message", ({ data }) => {
    answered = true;
    if (data === "pong") return;
    all = JSON.parse(data);
    if (losses > 0) {
      losses = 0;
      give(false);
      rest();
      // The connection to the task can have been lost without a word, too.
      if (task !== null && !over) {
        const old = socket;
        failures = 0;
        connect();
        old.close();
      }
    }
    if (place) follow();
    else rest();
    list();
  });
  next.addEventListener("close", ({ reason }) => end(reason));
}

at("start").addEventListener("click", () => {
  // The login can have ended, too.
  if (stuck) return location.reload();
  if (asleep === null) return send({ start: true });
  wish = Date.now() + wishLimit;
  at("status").textContent = "接続しています。";
  connect();
});
at("open").addEventListener("click", () => send({ open: true }));
at("finish").addEventListener("click", () => {
  show("typed", typed);
  show("sent", sent);
  // Ending is the safe choice after the owner has typed something.
  at("end").classList.toggle("main", typed);
  at("return").classList.toggle("main", !typed);
  at("ending").showModal();
  at(typed ? "end" : "return").focus();
});
at("stay").addEventListener("click", () => at("ending").close());
at("end").addEventListener("click", () => send({ end: true }));
at("return").addEventListener("click", () => send({ return: true }));

show("list", !place);
show("all", Boolean(place));
if (place === "profile") rest();
if (place === "task") enter(name);
watch();
