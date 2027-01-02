// What the page of a task shows in each state that the runtime can tell.
import { clock } from "./tasks.ts";

export interface Refusal {
  refused: string;
  freeAt?: number;
}
export interface Hands {
  ready: boolean;
  typed: boolean;
  sent: boolean;
  // The address of a page that the owner had open before the browser stopped.
  lost: string | null;
  // Names this page while it acts. With it the page goes on by itself after a lost
  // connection, unless another page acts by then.
  hand: string;
}
// Why the sign-in of one tab waits or has ended without success.
export interface SignIn {
  site: string;
  state: string;
  reason: string | null;
}
// The state of a task as the runtime tells it. After over nothing else counts.
export interface State {
  over?: boolean;
  profile?: string | null;
  browser?: "starting" | "running" | "saving" | "stopped";
  working?: boolean;
  since?: number | null;
  // When the browser stops if nobody uses it before.
  until?: number | null;
  request?: { message: string } | null;
  startable?: boolean;
  control?: "you" | "other" | "away" | null;
  hands?: Hands;
  // Which start of Selkies shows the browser.
  screen?: number | null;
  // The page that a stopped browser had open. The owner can open it again.
  lost?: string;
  note?: string | Refusal | null;
  signIns?: SignIn[];
}

// A card stands in the middle of a page that has no screen to show. button says
// what its button does, and urgent that the AI waits for that.
export interface Card {
  title: string;
  text: string;
  button: string | null;
  urgent: boolean;
  ready: boolean;
}
export type Who = "you" | "ai" | "nobody";
// The panel is over the screen. who is the one that acts or has to. start is the
// start button, and ready whether the buttons work now.
export interface Panel {
  status: string;
  who: Who;
  active?: boolean;
  timed?: boolean;
  hint?: string;
  note?: string | null;
  stops?: string | null;
  start?: "plain" | "main";
  ready?: boolean;
  finish?: boolean;
  stop?: boolean;
  faded?: boolean;
}

const ends: Record<string, string> = {
  returned: "Tell the AI to continue.",
  late: "No input, so it went back to the AI.",
  lost: "The screen was lost, so it went back to the AI.",
};
const failed = "The screen did not load. Try again.";

function refusal({ refused, freeAt }: Refusal, name: string | null): [string, string] {
  if (refused === "profile_in_use") {
    const free = freeAt ? ` Free at about ${clock(freeAt)}.` : "";
    return ["Browser in use", `Another task uses "${name}".${free}`];
  }
  if (refused === "too_many_browsers")
    return ["No browser is free", "Stop one of them in Profiles, or try again later."];
  if (refused === "logins_unavailable")
    return ["The logins did not load", "Nothing is lost. Try again in a minute."];
  if (refused === "unknown_profile")
    return ["This profile is gone", "The AI can start again with another one."];
  if (refused === "saving") return ["Saving the browser", "Try again in a few seconds."];
  return ["The browser did not start", "Try again."];
}

const signInTexts: Record<string, string> = {
  choose_account: "several accounts match, and the AI has to name one",
  unknown_account: "the AI named an account that cannot be used",
  rejected: "the site refused the saved login",
  stopped: "sign-in stopped",
  paused: "automatic sign-in is paused",
  running: "sign-in waits for a person",
  failed: "sign-in failed",
  not_started: "sign-in did not start",
  signed_in: "signed in",
};
// One line for each tab whose sign-in needs something or has ended.
export const signInLines = ({ signIns = [] }: State) =>
  signIns.map(({ site, state, reason }) => {
    // Pateat may still give it by itself.
    if (state === "running" && reason === "challenge")
      return `${site}: the site asks for more, such as a passkey or a code`;
    const text = signInTexts[state] ?? "sign-in stopped";
    return `${site}: ${text}${reason === null ? "" : ` (${reason})`}`;
  });

export const card = (
  title: string,
  text: string,
  { button = null, urgent = false, ready = true }: Partial<Card> = {},
): Card => ({ title, text, button, urgent, ready });
const comesBack = "Logins come back, open pages do not.";
const shows = (name: string) => `The next use of "${name}" shows here.`;
export const unused = (name: string) => card("Not in use", shows(name));

// name is that of the profile, if the task has one that is kept.
export function describe(state: State, name: string | null): Card | Panel {
  const { over, browser, working, request, startable = false, control, hands, note, lost } = state;
  const { until } = state;
  if (over) return name ? unused(name) : card("Ended", "You can close this page.");
  if (browser === "saving") return card("Saving the browser", "Logins are kept.");
  if (browser === "starting")
    return card("Starting the browser", control ? "You can act when it is ready." : "");
  const button = "Take over";
  if (browser === "stopped") {
    if (note && typeof note === "object")
      return card(...refusal(note, name), { button: "Retry", ready: startable });
    if (request)
      return card("AI needs you", `The browser stopped. ${comesBack}`, {
        button,
        urgent: true,
        ready: startable,
      });
    const next = name ? shows(name) : "The next script shows here.";
    const text = lost ? `Last page: ${new URL(lost).host}. ${comesBack}` : next;
    return card("Browser stopped", text, { button, ready: startable });
  }
  if (control === "you") {
    if (!hands?.ready) return { status: "Getting ready", who: "you" };
    return { status: "You are in control", who: "you", active: true, finish: true };
  }
  if (control === "other")
    return { status: "On another screen", who: "you", start: "plain", ready: true };
  if (control === "away") return { status: "You left", who: "you", start: "main", ready: true };
  const start = { start: "plain", ready: startable } as const;
  if (working)
    return {
      status: "Script running",
      who: "ai",
      active: true,
      timed: true,
      hint: "View only. Take over when the script ends.",
      ...start,
    };
  const end = typeof note === "string" ? (ends[note] ?? null) : null;
  const ended = note === "failed" ? failed : end;
  const stops = until ? `The browser stops at ${clock(until)}. Logins are kept.` : null;
  if (request)
    return {
      status: "AI needs you",
      who: "you",
      note: ended,
      stops,
      stop: end !== null,
      ...start,
      start: "main",
    };
  if (end)
    return {
      status: "Given back",
      who: "ai",
      timed: startable,
      note: end,
      stops,
      stop: true,
      ...start,
    };
  return {
    status: "Waiting for AI",
    who: "ai",
    timed: true,
    note: ended,
    stops,
    hint: "View only. Press Take over to use it.",
    ...start,
  };
}

export function warning({ typed, sent }: Hands) {
  if (typed && sent) return "The AI can read text and files you leave here.";
  if (typed) return "The AI can read text you leave here.";
  return sent ? "The AI can read files you send here." : null;
}
