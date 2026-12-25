// The page where the owner acts in the browser of a task. Everything that comes
// from the agent or a site is shown as text only. What the owner types goes to
// that browser and is kept nowhere.
const at = (id) => document.getElementById(id);
const show = (id, on) => {
  at(id).hidden = !on;
};

const reasons = {
  returned: "AI に戻しました。AI とのチャットに戻り、続けるように伝えてください。",
  ended: "タスクを終えました。このページは閉じてかまいません。",
  closed: "AI がこのタスクを終えました。",
  late: "しばらく操作がなかったので終えました。",
  lost: "画面を表示できなくなったので、タスクを終えました。",
  failed:
    "画面を表示できないので、操作を終えました。もう一度試すには、このページを読み込み直してください。",
  unneeded: "いま、このタスクに頼まれている操作はありません。",
  no_task: "このタスクは終わっているか、見つかりません。",
};
const refusals = {
  saving: "ブラウザを保存しています。数秒後にもう一度押してください。",
  profile_in_use: "別のタスクが同じプロファイルを使っています。",
  too_many_browsers: "ほかのタスクがブラウザをすべて使っています。あとでもう一度押してください。",
};
const closings = {
  replaced: "別の画面で操作を続けています。",
  idle: "しばらく使われなかったので接続を切りました。",
};

let socket = null;
// Whether this page has been the one that acts. It then goes on by itself after
// a lost connection.
let acting = false;
let over = false;
let typed = false;
// The screen in the frame. Another one needs a new connection of the frame.
let shown = null;
// Connections that failed since the last one that worked.
let failures = 0;

const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};
function tell(text, start = null) {
  at("status").textContent = text;
  show("start", start !== null);
  if (start !== null) at("start").textContent = start;
}
function pause() {
  at("acting").inert = true;
  at("ending").close();
}
function hide(text, start) {
  at("desk").removeAttribute("src");
  pause();
  show("acting", false);
  show("about", true);
  tell(text, start);
}
function leave(text, start) {
  acting = false;
  hide(text, start);
}

function offered({ message, running, refused, freeAt }) {
  failures = 0;
  at("message").textContent = message;
  show("asked", message !== "");
  if (refused) {
    const free = freeAt
      ? ` ${new Date(freeAt).toLocaleTimeString("ja")} ごろに空く見込みです。`
      : "";
    const why = refusals[refused] ?? "ブラウザを始められませんでした。";
    return leave(why + free, "もう一度試す");
  }
  leave(
    running
      ? "AI が、あなたの操作を待っています。"
      : "AI が、あなたの操作を待っています。ブラウザは止まっています。始めるとログインは戻りますが、開いていたページは閉じています。",
    "操作を始める",
  );
}
function begin({ address, typed: before, screen }) {
  failures = 0;
  typed ||= before;
  show("lost", address !== null);
  at("open").textContent = `${address} を開く`;
  acting = true;
  at("acting").inert = false;
  // Selkies' own connection survives a lost one of this page.
  if (screen !== shown || !at("desk").hasAttribute("src"))
    at("desk").src = `${location.pathname}/desk/`;
  shown = screen;
  show("connecting", false);
  show("about", false);
  show("acting", true);
}
function change(message) {
  switch (message.state) {
    case "offered":
      return offered(message);
    case "starting":
      return hide("ブラウザを準備しています。");
    case "held":
      if (acting) return send({ start: true });
      return tell("このタスクは、あなたが操作している途中です。", "操作を続ける");
    case "active":
      return begin(message);
    case "over":
      over = true;
      show("asked", false);
      leave(reasons[message.reason] ?? reasons.no_task);
  }
}

function hear({ data }) {
  const message = JSON.parse(data);
  if (message.state) change(message);
  // The runtime sees what goes to Selkies.
  if (message.typed) typed = true;
}

function connect() {
  const next = new WebSocket(`${location.origin.replace("http", "ws")}${location.pathname}/live`);
  socket = next;
  next.addEventListener("message", hear);
  next.addEventListener("close", ({ reason }) => {
    if (over || next !== socket) return;
    if (closings[reason]) return leave(closings[reason], "接続し直す");
    // The login has ended. The browser asks for a new one.
    if (reason === "login") return location.reload();
    failures += 1;
    if (failures > 5) return leave("接続できません。", "接続し直す");
    pause();
    tell("接続し直しています。");
    show("connecting", true);
    setTimeout(connect, 500 * 2 ** failures);
  });
}

at("start").addEventListener("click", () => {
  // The login can have ended, too.
  if (socket.readyState !== WebSocket.OPEN) return location.reload();
  acting = true;
  send({ start: true });
});
at("open").addEventListener("click", () => {
  show("lost", false);
  send({ open: true });
});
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
