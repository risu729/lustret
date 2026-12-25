// The panel over the screen, which the owner can move. It keeps its place in this
// browser.
const key = "panel";
const step = 24;
const arrows = {
  ArrowLeft: [-step, 0],
  ArrowRight: [step, 0],
  ArrowUp: [0, -step],
  ArrowDown: [0, step],
};
// How far the pointer moves before this is no click any more.
const slack = 4;

// grip is the part to drag, handle the button in it for the arrow keys, and
// clicked gets the target of a pointer that has not moved.
export function movable(window, { panel, grip, handle, clicked }) {
  // The distances to the two nearer edges of the window, so that the panel opens
  // toward the middle.
  let spot = JSON.parse(window.localStorage.getItem(key));

  function put(x, y) {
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
    const gaps = {
      left: right ? null : left,
      right: right ? innerWidth - left - width : null,
      top: bottom ? null : top,
      bottom: bottom ? innerHeight - top - height : null,
    };
    for (const [edge, gap] of Object.entries(gaps))
      panel.style[edge] = gap === null ? "auto" : `${gap}px`;
    return gaps;
  }
  // Below the address bar of the browser in the picture, which is 16:9.
  function first(width) {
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
    put(left ?? window.innerWidth - right - width, top ?? window.innerHeight - bottom - height);
  }
  function move(x, y) {
    spot = put(x, y);
    window.localStorage.setItem(key, JSON.stringify(spot));
  }

  let grab = null;
  grip.addEventListener("pointerdown", (event) => {
    const { x, y } = panel.getBoundingClientRect();
    const { clientX, clientY, target } = event;
    grab = { x: clientX - x, y: clientY - y, clientX, clientY, target, moved: false };
    grip.setPointerCapture(event.pointerId);
  });
  const follow = ({ clientX, clientY }) => {
    grab.moved ||= Math.hypot(clientX - grab.clientX, clientY - grab.clientY) > slack;
    if (grab.moved) move(clientX - grab.x, clientY - grab.y);
  };
  grip.addEventListener("pointermove", (event) => {
    if (grab) follow(event);
  });
  grip.addEventListener("pointerup", (event) => {
    if (!grab) return;
    follow(event);
    const { moved, target } = grab;
    grab = null;
    if (!moved) clicked(target);
  });
  grip.addEventListener("pointercancel", () => {
    grab = null;
  });
  handle.addEventListener("keydown", (event) => {
    const [x, y] = arrows[event.key] ?? [];
    if (x === undefined) return;
    event.preventDefault();
    const now = panel.getBoundingClientRect();
    move(now.x + x, now.y + y);
  });
  window.addEventListener("resize", restore);
  new window.ResizeObserver(restore).observe(panel);
}
