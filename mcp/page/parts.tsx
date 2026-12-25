// What both pages show.
import { cn } from "cn";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Who } from "./describe.ts";
import type { Live } from "./live.ts";

export const useLive = (live: Live) => useSyncExternalStore(live.subscribe, live.get, live.get);

// The time, each second.
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

const rings = {
  you: "border-you",
  ai: "border-primary",
  nobody: "border-input",
};
const fills = { you: "bg-you", ai: "bg-primary", nobody: "bg-input" };

// Filled while a script or the owner acts.
export function Dot({ who, active = false }: { who: Who; active?: boolean | undefined }) {
  return (
    <span
      aria-hidden
      className={cn("size-2.5 flex-none rounded-full border-2", rings[who], active && fills[who])}
    />
  );
}
