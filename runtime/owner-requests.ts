// What the owner's pages send to the objects. The public side has checked the login,
// but a page can still send anything.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const live = new RegExp(`^/task/${uuid}/live(?:/(?<hand>${uuid}))?$`, "u");
const desk = new RegExp(`^/task/${uuid}/(?:look|act/(?<hand>${uuid}))(?<path>/.*)$`, "u");

/**
 * What a path of a task asks for: the connection of its page, or something of Selkies.
 * hand is the one of a page that acts.
 */
export function pathOf(path: string) {
  const page = live.exec(path);
  if (page) return { kind: "live" as const, hand: page.groups?.["hand"] ?? null };
  const { hand = null, path: below } = desk.exec(path)?.groups ?? {};
  return below === undefined ? null : { kind: "desk" as const, hand, path: below };
}

/** When the login of a page ends, or null if the request does not say that. */
export function loginEnd(url: URL) {
  const until = Number(url.searchParams.get("until"));
  return Number.isFinite(until) && until > 0 ? until : null;
}

/** What the page of all tasks asks for: to stop one, or the statistics for its time zone. */
export function askedOf(text: string): { stop: string | null; statistics: number | null } {
  let asked: { stop?: unknown; statistics?: unknown };
  try {
    asked = Object(JSON.parse(text));
  } catch {
    asked = {};
  }
  const { stop, statistics: minutes } = asked;
  const valid = Number.isInteger(minutes) && Math.abs(Number(minutes)) < 24 * 60;
  return {
    stop: typeof stop === "string" ? stop : null,
    statistics: valid ? Number(minutes) : null,
  };
}
