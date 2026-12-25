// The screen of the browser: Selkies' page in a frame. It takes a while to show its
// first picture, so a new one loads behind the old one and then takes its place.
const patience = 8000;

interface Loaded {
  frame: HTMLIFrameElement | HTMLCanvasElement;
  // Null for the last picture of a Selkies that has ended.
  src: string | null;
  // Null while nobody has said which start of Selkies this is.
  number: number | null;
  acts: boolean;
  since: number;
}
export type Screens = ReturnType<typeof screens>;

// Selkies hides this line of text with its first picture.
const painted = (frame: Loaded["frame"]) =>
  "contentDocument" in frame &&
  frame.contentDocument?.getElementById("status-display")?.classList.contains("hidden") === true;

const late = (since: number) => Date.now() - since > patience;

// place holds the frames, and changed is called when another one is in front.
export function screens(window: Window, place: HTMLElement, changed: () => void) {
  let front: Loaded | null = null;
  let back: Loaded | null = null;
  // Since when the browser has no screen. The old picture stays a moment, because
  // Selkies starts again after a takeover.
  let gone: number | null = null;
  let timer: number | null = null;

  function check() {
    if (back && (painted(back.frame) || late(back.since))) {
      front?.frame.remove();
      front = back;
      back = null;
      changed();
    } else if (gone !== null && late(gone)) {
      gone = null;
      front?.frame.remove();
      front = null;
      changed();
    }
    if (back || gone !== null || timer === null) return;
    window.clearInterval(timer);
    timer = null;
  }
  function load(src: string, number: number | null, acts: boolean): Loaded {
    const frame = window.document.createElement("iframe");
    frame.title = "The browser";
    // Selkies reads the clipboard when it gets the focus.
    frame.allow = `${acts ? "clipboard-read; clipboard-write; " : ""}fullscreen`;
    frame.src = src;
    place.prepend(frame);
    return { frame, src, number, acts, since: Date.now() };
  }
  // Selkies removes its picture soon after its connection has ended, and then loads
  // its page again. A copy of the picture stays instead.
  function freeze({ frame, number, since }: Loaded): Loaded {
    const still = window.document.createElement("canvas");
    still.width = frame.clientWidth * window.devicePixelRatio;
    still.height = frame.clientHeight * window.devicePixelRatio;
    const context = still.getContext("2d");
    context?.scale(window.devicePixelRatio, window.devicePixelRatio);
    const inside = "contentDocument" in frame ? frame.contentDocument : null;
    if (context) context.fillStyle = "black";
    context?.fillRect(0, 0, frame.clientWidth, frame.clientHeight);
    // Selkies has several of these. Which one shows the picture depends on how the
    // picture is encoded.
    const pictures = inside?.querySelectorAll<HTMLCanvasElement | HTMLVideoElement>(
      "canvas, video",
    );
    for (const one of pictures ?? []) {
      const { x, y, width, height } = one.getBoundingClientRect();
      if (width > 0 && height > 0) context?.drawImage(one, x, y, width, height);
    }
    frame.replaceWith(still);
    return { frame: still, src: null, number, acts: false, since };
  }
  function clear() {
    front?.frame.remove();
    back?.frame.remove();
    front = null;
    back = null;
    gone = null;
  }

  return {
    // Load the screen of a browser that seems to run, before its state is known. It
    // stays hidden until then, because the browser can still be starting.
    expect(src: string) {
      if (front?.src === src) return;
      clear();
      front = load(src, null, false);
      front.frame.style.visibility = "hidden";
    },
    // number tells one start of Selkies from the next, and is null without one.
    show(src: string, number: number | null, acts: boolean) {
      if (number === null) {
        // What was loaded before the state was known is of no use: Selkies starts later.
        if (front?.number === null) clear();
        else if (front && gone === null) {
          gone = Date.now();
          // This one can end before its first picture, with the copy still in front.
          if (front.src !== null) front = freeze(front);
        }
      } else {
        if (front?.src === src && front.number === null) {
          front.number = number;
          front.frame.style.visibility = "";
        }
        gone = null;
        const fits = (one: Loaded | null) => one?.src === src && one.number === number;
        if (back && !fits(back)) {
          back.frame.remove();
          back = null;
        }
        // Selkies lets one page act at a time, and the old frame connects again.
        if (front?.acts && front.src === src && !fits(front)) {
          front.frame.remove();
          front = null;
        }
        if (!front) front = load(src, number, acts);
        else if (!fits(front)) back ??= load(src, number, acts);
      }
      if (back || gone !== null) timer ??= window.setInterval(check, 100);
    },
    clear,
    visible: () => front !== null,
    // Whether the frame in which the owner can act still loads.
    pending: () => back?.acts ?? false,
  };
}
