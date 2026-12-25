// The screen of the browser: Selkies' page in a frame. It takes a while to show its
// first picture, so a new one loads behind the old one and then takes its place.
const patience = 8000;

// Selkies hides this line of text with its first picture.
const painted = ({ contentDocument }) =>
  contentDocument?.getElementById("status-display")?.classList.contains("hidden") ?? false;

const late = (since) => Date.now() - since > patience;

// place holds the frames, and changed is called when another one is in front.
export function screens(window, place, changed) {
  let front = null;
  let back = null;
  // Since when the browser has no screen. The old picture stays a moment, because
  // Selkies starts again after a takeover.
  let gone = null;
  let timer = null;

  function check() {
    if (back && (painted(back.frame) || late(back.since))) {
      front.frame.remove();
      front = back;
      back = null;
      changed();
    } else if (gone !== null && late(gone)) {
      gone = null;
      front.frame.remove();
      front = null;
      changed();
    }
    if (back || gone !== null) return;
    window.clearInterval(timer);
    timer = null;
  }
  function load(src, key, acts) {
    const frame = window.document.createElement("iframe");
    frame.title = "The browser";
    // Selkies reads the clipboard when it gets the focus.
    frame.allow = `${acts ? "clipboard-read; clipboard-write; " : ""}fullscreen`;
    frame.src = src;
    place.prepend(frame);
    return { frame, src, key, acts, since: Date.now() };
  }

  return {
    // number tells one start of Selkies from the next, and is null without one.
    show(src, number, acts) {
      if (number === null) {
        if (front) gone ??= Date.now();
      } else {
        gone = null;
        const key = `${src} ${number}`;
        if (back && back.key !== key) {
          back.frame.remove();
          back = null;
        }
        // Selkies lets one page act at a time, and the old frame connects again.
        if (front?.acts && front.src === src && front.key !== key) {
          front.frame.remove();
          front = null;
        }
        if (!front) front = load(src, key, acts);
        else if (front.key !== key) back ??= load(src, key, acts);
      }
      if (back || gone !== null) timer ??= window.setInterval(check, 100);
    },
    clear() {
      front?.frame.remove();
      back?.frame.remove();
      front = null;
      back = null;
      gone = null;
    },
    visible: () => front !== null,
    // Whether the frame in which the owner can act still loads.
    pending: () => back?.acts ?? false,
  };
}
