// The page where the owner looks at the browser of a task and can act in it.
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

let socket = null;
// Names this page while it acts. With it the page goes on by itself after a lost
// connection, unless another page acts by then.
let hand = null;
let typed = false;
// The screen in the frame. Another one needs a new connection of the frame.
let shown = null;
// Connections that failed since the last one that worked.
let failures = 0;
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
  else at("desk").src = `${location.pathname}/${path}/`;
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
  frame(ready ? `act/${hand}` : "look", screen);
}

function connect() {
  const origin = location.origin.replace("http", "ws");
  const next = new WebSocket(`${origin}${location.pathname}/live${hand ? `/${hand}` : ""}`);
  socket = next;
  next.addEventListener("message", ({ data }) => {
    const state = JSON.parse(data);
    failures = 0;
    over = Boolean(state.over);
    hand = state.hands?.hand ?? null;
    at("desk").inert = false;
    render(state);
  });
  next.addEventListener("close", ({ reason }) => {
    if (over) return;
    // The login has ended. The browser asks for a new one.
    if (reason === "login") return location.reload();
    // No input may go to a browser whose state this page does not know.
    at("desk").inert = true;
    at("ending").close();
    for (const id of ["start", "before", "finish", "lost"]) show(id, false);
    failures += 1;
    if (reason === "idle" || failures > 5) {
      at("status").textContent =
        reason === "idle" ? "ブラウザが止まっているので、接続を切りました。" : "接続できません。";
      at("start").textContent = "接続し直す";
      show("start", true);
      return;
    }
    at("status").textContent = "接続し直しています。";
    setTimeout(connect, 500 * 2 ** failures);
  });
}

at("start").addEventListener("click", () => {
  // The login can have ended, too.
  if (socket.readyState !== WebSocket.OPEN) return location.reload();
  send({ start: true });
});
at("open").addEventListener("click", () => send({ open: true }));
at("finish").addEventListener("click", () => {
  show("typed", typed);
  // Ending is the safe choice after the owner has typed something.
  at("end").classList.toggle("main", typed);
  at("return").classList.toggle("main", !typed);
  at("ending").showModal();
  at(typed ? "end" : "return").focus();
});
at("stay").addEventListener("click", () => at("ending").close());
at("end").addEventListener("click", () => send({ end: true }));
at("return").addEventListener("click", () => send({ return: true }));

connect();
