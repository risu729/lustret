// The panel over the screen, which the owner can move. It keeps its place in this
// browser.
const key = "panel";
const step = 24;
const arrows: Record<string, [x: number, y: number]> = {
  ArrowLeft: [-step, 0],
  ArrowRight: [step, 0],
  ArrowUp: [0, -step],
  ArrowDown: [0, step],
};
const edges = ["left", "right", "top", "bottom"] as const;
type Spot = Record<(typeof edges)[number], number | null>;
interface Grab {
  // Where in the panel the pointer went down, and where on the page.
  x: number;
  y: number;
  clientX: number;
  clientY: number;
  target: EventTarget | null;
  moved: boolean;
}
// How far the pointer moves before this is no click any more.
const slack = 4;

// grip is the part to drag, handle the button in it for the arrow keys, and
// clicked gets the target of a pointer that has not moved.
// Returns what ends that.
export function movable(
  window: Window & typeof globalThis,
  {
    panel,
    grip,
    handle,
    clicked,
  }: {
    panel: HTMLElement;
    grip: HTMLElement;
    handle: HTMLElement;
    clicked: (target: EventTarget | null) => void;
  },
) {
  // The distances to the two nearer edges of the window, so that the panel opens
  // toward the middle.
  let spot: Spot | null = JSON.parse(window.localStorage.getItem(key) ?? "null");

  function put(x: number, y: number) {
    const { innerWidth, innerHeight } = window;
    const { width, height } = panel.getBoundingClientRect();
    // Selkies has its handle at the left edge, and its notices or, on a phone, its
    // keyboard button in the bottom right corner.
    const small = innerWidth < 600 || innerHeight < 480;
    const corner = small ? { width: 60, height: 60 } : { width: 380, height: 76 };
    const left = Math.max(20, Math.min(x, innerWidth - width - 8));
    const beside = left + width <= innerWidth - corner.width;
    const floor = innerHeight - (beside ? 8 : corner.height);
    const top = Math.max(8, Math.min(y, floor - height));
    const right = left + width / 2 > innerWidth / 2;
    const bottom = top + height / 2 > innerHeight / 2;
    const gaps: Spot = {
      left: right ? null : left,
      right: right ? innerWidth - left - width : null,
      top: bottom ? null : top,
      bottom: bottom ? innerHeight - top - height : null,
    };
    for (const edge of edges) panel.style[edge] = gaps[edge] === null ? "auto" : `${gaps[edge]}px`;
    return gaps;
  }
  // Below the address bar of the browser in the picture, which is 16:9.
  function first(width: number): [x: number, y: number] {
    const { innerWidth, innerHeight } = window;
    if (innerWidth < 600) return [20, 12];
    const picture = Math.min(innerHeight, (innerWidth * 9) / 16);
    const gap = innerHeight < 480 ? 8 : 24;
    return [innerWidth - width - gap, (innerHeight - picture) / 2 + picture * 0.088 + 8];
  }
  // Also after the window or the panel has changed its size.
  function restore() {
    const { width, height } = panel.getBoundingClientRect();
    if (width === 0) return;
    if (!spot) {
      put(...first(width));
      return;
    }
    const { left, right, top, bottom } = spot;
    put(
      left ?? window.innerWidth - (right ?? 0) - width,
      top ?? window.innerHeight - (bottom ?? 0) - height,
    );
  }
  function move(x: number, y: number) {
    spot = put(x, y);
    window.localStorage.setItem(key, JSON.stringify(spot));
  }

  let grab: Grab | null = null;
  function follow({ clientX, clientY }: PointerEvent, from: Grab) {
    from.moved ||= Math.hypot(clientX - from.clientX, clientY - from.clientY) > slack;
    if (from.moved) move(clientX - from.x, clientY - from.y);
  }
  const ends = new AbortController();
  const { signal } = ends;
  grip.addEventListener(
    "pointerdown",
    (event) => {
      const { x, y } = panel.getBoundingClientRect();
      const { clientX, clientY, target } = event;
      grab = { x: clientX - x, y: clientY - y, clientX, clientY, target, moved: false };
      grip.setPointerCapture(event.pointerId);
    },
    { signal },
  );
  grip.addEventListener("pointermove", (event) => grab && follow(event, grab), { signal });
  grip.addEventListener(
    "pointerup",
    (event) => {
      if (!grab) return;
      follow(event, grab);
      const { moved, target } = grab;
      grab = null;
      if (!moved) clicked(target);
    },
    { signal },
  );
  grip.addEventListener(
    "pointercancel",
    () => {
      grab = null;
    },
    { signal },
  );
  handle.addEventListener(
    "keydown",
    (event) => {
      const by = arrows[event.key];
      if (!by) return;
      event.preventDefault();
      const now = panel.getBoundingClientRect();
      move(now.x + by[0], now.y + by[1]);
    },
    { signal },
  );
  window.addEventListener("resize", restore, { signal });
  const observer = new window.ResizeObserver(restore);
  observer.observe(panel);
  return () => {
    ends.abort();
    observer.disconnect();
  };
}
