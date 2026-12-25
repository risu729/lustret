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
// Connections that failed since the last one that worked.
let failures = 0;
let size = null;
// The tab in the picture, and the one that was there before a lost connection.
let shown = "";
let current = "";
// The tab that the browser was asked for and has not shown yet.
let wanted = "";
// How many wishes for a tab this connection has sent.
let asked = 0;
let address = null;
// The title of the tab in which the agent asked.
let titled = null;
// Whether Selkies shows the browser. Then this page only frames it.
let desk = false;
// The owner asked for the page at address. Change to it once it is there.
let opening = false;
// The list or the picker of the site that the dialog shows.
let field = 0;
// What the pointer does. A finger clicks, or scrolls if it moves.
let pressed = false;
let finger = null;

const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};
// What the owner does in the picture.
const act = (message) => size && send(message);

function tell(text, start = null) {
  at("status").textContent = text;
  show("start", start !== null);
  if (start !== null) at("start").textContent = start;
}
// No input may go to a site that the owner does not see.
function clear() {
  at("frame").removeAttribute("src");
  size = null;
  pressed = false;
  finger = null;
}
// Nothing reaches the browser now. It dismisses a dialog of the site by itself.
function pause() {
  clear();
  shown = "";
  wanted = "";
  asked = 0;
  // The next connection drops a choice that comes before its first list.
  at("tabs").replaceChildren();
  at("acting").inert = true;
  for (const dialog of document.querySelectorAll("dialog")) dialog.close();
}
function leave(text, start) {
  acting = false;
  present(false);
  pause();
  show("acting", false);
  show("about", true);
  tell(text, start);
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
function begin(message) {
  ({ address, title: titled = null } = message);
  typed ||= message.typed;
  at("open").textContent = `${address} を開く`;
  acting = true;
  at("acting").inert = false;
  present(message.desk && !older);
  show("about", false);
  show("acting", true);
}
function change(message) {
  switch (message.state) {
    case "offered":
      return offered(message);
    case "starting":
      return tell("ブラウザを準備しています。");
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

// The owner can ask for the older view if Selkies shows nothing.
let older = false;
let listed = null;
function present(on) {
  desk = on;
  show("desk", on);
  show("fallback", on);
  show("older", !on);
  show("screen", !on);
  const place = `${location.pathname}/desk/`;
  // Its own connection survives a lost one of this page.
  if (on && at("desk").getAttribute("src") !== place) at("desk").src = place;
  if (!on) at("desk").removeAttribute("src");
}

// Change to a tab. No input goes out until its first frame, because it could
// reach a site that the owner does not see yet.
function look(tab) {
  wanted = tab;
  asked += 1;
  shown = "";
  at("origin").textContent = "";
  clear();
  send({ tab });
}
// The browser names its tabs in another way than the agent's tools do. The title
// can have changed since, but the origin rarely has. The browser shortens a long
// title.
function askedIn(tabs) {
  if (titled === null) return;
  const named = tabs.filter(({ title }) => title === [...titled].slice(0, 256).join(""));
  if (address === null) return named[0];
  const has = (tab) => tab.origin === new URL(address).origin;
  return named.find(has) ?? tabs.find(has);
}
// The browser sends this before the first frame of another tab, too. tab is empty
// while it changes. heard counts the wishes for a tab that it knew.
function list(message) {
  listed = message;
  const { tab, tabs, asked: heard } = message;
  const has = (one) => tabs.some(({ id }) => id === one);
  const web = tabs.find(({ origin }) => /^https?:/u.test(origin));
  // A later wish is still on its way.
  const now = heard === asked ? tab : "";
  if (now !== shown) clear();
  shown = now;
  if (shown) {
    current = shown;
    wanted = "";
  }
  if (!has(wanted)) wanted = "";
  if (desk) {
    if (web) opening = false;
    return show("lost", address !== null && !web);
  }
  if (opening && web) look(web.id);
  // A new connection shows no tab yet. Prefer the one that was there before, then
  // the one in which the agent asked, then the first one with a site.
  else if (!shown && !wanted && tabs.length > 0)
    look(has(current) ? current : (askedIn(tabs) ?? web ?? tabs[0]).id);
  if (web) opening = false;
  show("lost", address !== null && !web);
  at("tabs").replaceChildren(
    ...tabs.map(({ id, title, origin }) => {
      const option = new Option(`${title || "無題"} (${origin})`, id);
      option.selected = id === (wanted || shown);
      return option;
    }),
  );
  at("origin").textContent = tabs.find(({ id }) => id === shown)?.origin ?? "";
}

const visible = () =>
  new Promise((resolve) => {
    if (!document.hidden) return resolve();
    document.addEventListener("visibilitychange", resolve, { once: true });
  });
async function draw({ data, width, height }) {
  const from = socket;
  failures = 0;
  // A frame of the earlier tab can still arrive.
  if (shown) {
    const image = at("frame");
    image.src = `data:image/jpeg;base64,${data}`;
    size = { width, height };
    await image.decode().catch(() => {});
  }
  await visible();
  if (from === socket) send({ ack: true });
}

function question({ type, message, default: value }) {
  const dialog = at("asking");
  if (type === "") return dialog.close();
  at("question").textContent = type === "beforeunload" ? "このページを離れますか?" : message;
  show("answer", type === "prompt");
  show("dismiss", type !== "alert");
  at("answer").value = value;
  if (!dialog.open) dialog.showModal();
}

// A list or a picker of the site. The browser shows those outside its picture.
function choose({ turn, type, value, min, max, step, options }) {
  const dialog = at("field");
  if (type === "") return dialog.close();
  field = turn;
  const input = at("value");
  const fixed = type === "select";
  let group = "";
  at("options").replaceChildren(
    ...options.flatMap((option) => {
      const button = document.createElement("button");
      button.textContent = option.text || "(空欄)";
      button.disabled = option.off;
      button.ariaPressed = String(option.value === value);
      button.addEventListener("click", () => pick(option.value));
      if (option.group === group) return [button];
      ({ group } = option);
      const heading = document.createElement("strong");
      heading.textContent = group;
      return [heading, button];
    }),
  );
  show("options", fixed);
  show("value", !fixed);
  show("pick", !fixed);
  if (!fixed) Object.assign(input, { type, min, max, step, value });
  if (!dialog.open) dialog.showModal();
  (fixed ? dialog.querySelector('[aria-pressed="true"]') : input)?.focus();
}
function pick(value) {
  typed ||= value !== null;
  send({ pick: { turn: field, value } });
  at("field").close();
}

function hear({ data }) {
  const message = JSON.parse(data);
  if (message.state) change(message);
  if (message.list) list(message.list);
  if (message.frame) draw(message.frame);
  if (message.dialog) question(message.dialog);
  if (message.field) choose(message.field);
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
    at("origin").textContent = "接続し直しています。";
    setTimeout(connect, 500 * 2 ** failures);
  });
}

at("fallback").addEventListener("click", () => {
  older = true;
  present(false);
  if (listed) list(listed);
});
at("start").addEventListener("click", () => {
  // The login can have ended, too.
  if (socket.readyState !== WebSocket.OPEN) return location.reload();
  acting = true;
  send({ start: true });
});
at("tabs").addEventListener("change", ({ target }) => {
  look(target.value);
});
at("open").addEventListener("click", () => {
  opening = true;
  send({ open: true });
});
// Also without a picture, for a page that hangs.
at("back").addEventListener("click", () => shown && send({ go: "back" }));
at("reload").addEventListener("click", () => shown && send({ go: "reload" }));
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
const reply = (accept) => {
  const text = at("answer").value;
  typed ||= text !== "";
  send({ dialog: { accept, text } });
  at("asking").close();
};
at("accept").addEventListener("click", () => reply(true));
at("dismiss").addEventListener("click", () => reply(false));
at("asking").addEventListener("cancel", () => reply(false));

at("pick").addEventListener("click", () => {
  const input = at("value");
  // A date that is only half there has no value.
  if (input.validity.badInput) return input.reportValidity();
  pick(input.value);
});
at("skip").addEventListener("click", () => pick(null));
at("field").addEventListener("cancel", () => pick(null));

at("zoom").addEventListener("click", ({ target }) => {
  target.ariaPressed = String(at("screen").classList.toggle("zoomed"));
});

const frame = at("frame");
const place = ({ clientX, clientY }) => {
  const box = frame.getBoundingClientRect();
  return {
    x: ((clientX - box.x) * size.width) / box.width,
    y: ((clientY - box.y) * size.height) / box.height,
  };
};
let moved = 0;
// The last click, for the second one of a double click.
let last = { count: 0, at: 0, clientX: 0, clientY: 0 };
const press = (type, point) => act({ mouse: { type, ...point, count: last.count } });
function count({ timeStamp, clientX, clientY }) {
  const again =
    timeStamp - last.at < 500 && Math.hypot(clientX - last.clientX, clientY - last.clientY) < 8;
  last = { count: again ? last.count + 1 : 1, at: timeStamp, clientX, clientY };
}
frame.addEventListener("pointerdown", (event) => {
  if (!size || event.button !== 0) return;
  event.preventDefault();
  frame.setPointerCapture(event.pointerId);
  const { pointerId, clientX, clientY } = event;
  if (event.pointerType === "touch") finger ??= { pointerId, clientX, clientY, scrolled: false };
  else {
    pressed = true;
    count(event);
    press("down", place(event));
    at("keys").focus();
  }
});
frame.addEventListener("pointermove", (event) => {
  if (!size) return;
  const point = place(event);
  if (event.pointerType !== "touch") {
    if (event.timeStamp - moved < 50) return;
    moved = event.timeStamp;
    return press("move", point);
  }
  if (finger?.pointerId !== event.pointerId) return;
  const [dx, dy] = [finger.clientX - event.clientX, finger.clientY - event.clientY];
  if (!finger.scrolled && Math.hypot(dx, dy) < 8) return;
  Object.assign(finger, { clientX: event.clientX, clientY: event.clientY, scrolled: true });
  // First what this page hides of the frame, then the site.
  const view = at("screen");
  const { scrollLeft, scrollTop } = view;
  view.scrollBy(dx, dy);
  const scale = size.width / frame.getBoundingClientRect().width;
  const rest = {
    dx: (dx - view.scrollLeft + scrollLeft) * scale,
    dy: (dy - view.scrollTop + scrollTop) * scale,
  };
  if (Math.hypot(rest.dx, rest.dy) >= 1) act({ wheel: { ...point, ...rest } });
});
const release = (event) => {
  if (!size) return;
  const point = place(event);
  if (event.pointerType !== "touch") {
    if (pressed) press("up", point);
    pressed = false;
    return;
  }
  if (finger?.pointerId !== event.pointerId) return;
  if (event.type === "pointerup" && !finger.scrolled) {
    count(event);
    press("down", point);
    press("up", point);
  }
  finger = null;
};
frame.addEventListener("pointerup", release);
frame.addEventListener("pointercancel", release);
frame.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    if (size) act({ wheel: { ...place(event), dx: event.deltaX, dy: event.deltaY } });
  },
  { passive: false },
);

// The keyboard. The owner's own input method composes the text in a field that
// nobody sees. It always holds one character, because a phone reports no
// deletion in an empty field.
const keys = at("keys");
const reset = () => {
  keys.value = " ";
  keys.setSelectionRange(1, 1);
};
const type = (text) => {
  typed ||= size !== null;
  // The runtime refuses a longer message.
  for (let start = 0; start < text.length; start += 10_000)
    act({ text: text.slice(start, start + 10_000) });
};
const special = new Set([
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "PageUp",
  "PageDown",
  "End",
  "Home",
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "Delete",
]);
at("keyboard").addEventListener("click", () => keys.focus());
keys.addEventListener("focus", reset);
keys.addEventListener("keydown", (event) => {
  // Safari reports the key that ended a composition after it, with code 229.
  if (event.isComposing || event.keyCode === 229) return;
  const name = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && ["a", "z"].includes(name)) {
    event.preventDefault();
    return act({ key: { name, ctrl: true } });
  }
  if (!special.has(event.key)) return;
  event.preventDefault();
  act({ key: { name: event.key, shift: event.shiftKey } });
});
const edits = { deleteContentBackward: "Backspace", insertLineBreak: "Enter" };
keys.addEventListener("beforeinput", (event) => {
  if (event.isComposing || event.inputType.includes("Composition")) return;
  event.preventDefault();
  const name = edits[event.inputType];
  if (name) return act({ key: { name, shift: false } });
  const text = event.data ?? event.dataTransfer?.getData("text/plain");
  // Date fields and some sites want real keys.
  if (/^[ -~]$/u.test(text ?? "")) {
    typed ||= size !== null;
    act({ key: { name: text } });
  } else if (text) type(text);
});
keys.addEventListener("compositionupdate", ({ data }) => {
  typed ||= size !== null;
  act({ compose: data });
});
keys.addEventListener("compositionend", ({ data }) => {
  if (data) type(data);
  else act({ compose: "" });
  // The browser still writes the text into the field after this event.
  setTimeout(reset);
});

connect();
