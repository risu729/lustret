// What the page of one browser looks like. stage.ts decides what it shows.
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { GripVertical, LayoutGrid, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Card as CardView, Panel as PanelView } from "./describe.ts";
import type { Live } from "./live.ts";
import { movable } from "./panel.ts";
import { Dot, useLive, useNow } from "./parts.tsx";
import { type Place, type Stage, type View, connecting, open } from "./stage.ts";
import { asking, lasted } from "./tasks.ts";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Card } from "./ui/card.tsx";

type Acts = Pick<Stage, "start" | "finish" | "stop" | "reopen">;

function Owner({ owner, since }: Pick<View, "owner" | "since">) {
  const now = useNow();
  return (
    <span className="flex text-xs text-muted-foreground">
      <span className="truncate">{owner}</span>
      {since !== null && (
        <span className="flex-none whitespace-pre">{`, ${lasted(now - since)}`}</span>
      )}
    </span>
  );
}

// The request takes the place of the state while the owner acts. A click with the
// pointer comes from the grip.
function Asked({ message, open: wide, flip }: { message: string; open: boolean; flip(): void }) {
  return (
    <button
      type="button"
      data-asked
      aria-expanded={wide}
      title={wide ? undefined : message}
      onClick={({ detail }) => detail === 0 && flip()}
      className="min-h-8 min-w-0 flex-1 cursor-[inherit] rounded-md px-1 text-start small:min-h-11"
    >
      <span
        className={cn(
          "wrap-anywhere",
          wide ? "block max-h-[50vh] overflow-auto whitespace-pre-wrap" : "line-clamp-2",
        )}
      >
        {message}
      </span>
    </button>
  );
}

function Profiles({ live, task }: { live: Live; task: string | null }) {
  const { all } = useLive(live);
  const others = asking(all?.tasks ?? []).filter((one) => one.task !== task).length;
  const label = others > 0 ? `Profiles, ${others} need${others > 1 ? "" : "s"} you` : "Profiles";
  return (
    <Link
      to="/"
      aria-label={label}
      title={label}
      className={cn(
        buttonVariants({ variant: "ghost", size: "icon" }),
        "relative text-muted-foreground",
      )}
    >
      <LayoutGrid aria-hidden />
      {others > 0 && (
        <span className="absolute top-[calc(50%-13px)] right-[calc(50%-13px)] size-2.5 rounded-full border-2 border-card bg-you" />
      )}
    </Link>
  );
}

export function PanelOver({
  live,
  view,
  shown,
  acts,
}: {
  live: Live;
  view: View;
  shown: PanelView;
  acts: Acts;
}) {
  const { message, lost, signIns, warned } = view;
  const { status, who, note, stops, start, ready = false, finish = false, stop = false } = shown;
  const panel = useRef<HTMLElement>(null);
  const grip = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const [wide, setWide] = useState(false);
  const inPlace = finish && message !== "";
  if (wide && !inPlace) setWide(false);
  const flip = () => setWide((now) => !now);
  useLayoutEffect(() => {
    if (!panel.current || !grip.current || !handle.current) return undefined;
    return movable(window, {
      panel: panel.current,
      grip: grip.current,
      handle: handle.current,
      clicked: (target) => target instanceof Element && target.closest("[data-asked]") && flip(),
    });
  }, []);
  const asks = !finish && message !== "";
  return (
    <section
      ref={panel}
      aria-label="Lustret"
      className={cn(
        "absolute w-75 max-w-[calc(100%-28px)] rounded-lg border bg-card text-[13px]/4.5 shadow-lg small:w-85",
        who === "you" && (finish || start === "main") && "border-you",
      )}
    >
      <div className="flex items-center gap-1 p-1">
        <div
          ref={grip}
          className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-1 select-none"
        >
          <button
            ref={handle}
            type="button"
            aria-label="Move"
            title="Drag to move"
            className="grid min-h-8 w-5 flex-none cursor-grab place-items-center rounded-md text-muted-foreground small:min-h-11"
          >
            <GripVertical aria-hidden size={16} />
          </button>
          {inPlace ? (
            <Asked message={message} open={wide} flip={flip} />
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <Dot who={who} active={shown.active} />
              <div className="flex min-w-0 flex-col">
                <span className="font-semibold">{status}</span>
                <Owner owner={view.owner} since={view.since} />
              </div>
            </div>
          )}
        </div>
        <Profiles live={live} task={view.task} />
        {start && (
          <Button
            variant={start === "main" ? "default" : "outline"}
            disabled={!ready}
            onClick={acts.start}
          >
            Take over
          </Button>
        )}
        {finish && (
          <Button variant="you" onClick={acts.finish}>
            Give back
          </Button>
        )}
      </div>
      {(asks || lost !== null || signIns.length > 0 || note || stops) && (
        <div className="flex max-h-[50vh] flex-col gap-1.5 overflow-auto border-t px-3 pt-2 pb-2.5">
          {asks && (
            <>
              <div className="text-sm wrap-anywhere whitespace-pre-wrap">{message}</div>
              <div className="text-xs text-muted-foreground">
                Written by the AI. Check the address first.
              </div>
            </>
          )}
          {lost !== null && (
            <Button
              variant="outline"
              className="h-auto min-h-8 shrink wrap-anywhere whitespace-normal small:h-auto small:min-h-11"
              onClick={acts.reopen}
            >
              Open {new URL(lost).host}
            </Button>
          )}
          {signIns.length > 0 && (
            <ul aria-label="Sign-in" className="flex flex-col gap-1">
              {[...new Set(signIns)].map((line) => (
                <li key={line} className="wrap-anywhere">
                  {line}
                </li>
              ))}
            </ul>
          )}
          {note && (
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1">{note}</span>
              {stop && (
                <Button variant="outline" disabled={!ready} onClick={acts.stop}>
                  Stop now
                </Button>
              )}
            </div>
          )}
          {stops && <div className="text-xs text-muted-foreground">{stops}</div>}
        </div>
      )}
      {warned && (
        <div className="flex items-center gap-1.5 rounded-b-lg bg-you-muted px-2.5 py-1.5 text-xs">
          <TriangleAlert aria-hidden size={14} className="flex-none text-you" />
          <span>{warned}</span>
        </div>
      )}
    </section>
  );
}

export function CardOver({
  view: { owner, message },
  shown: { title, text, button, urgent, ready },
  start,
}: {
  view: View;
  shown: CardView;
  start(): void;
}) {
  return (
    <Card
      className={cn(
        "absolute top-1/2 left-1/2 max-h-[calc(100%-32px)] w-[min(480px,calc(100%-32px))] -translate-1/2 overflow-auto px-6 [--card-spacing:--spacing(6)]",
        urgent && "ring-you",
      )}
    >
      <div>
        <h1 className="text-xl/7 font-semibold">{title}</h1>
        <div className="wrap-anywhere text-muted-foreground">{owner}</div>
      </div>
      {urgent && message !== "" && (
        <div className="wrap-anywhere whitespace-pre-wrap">{message}</div>
      )}
      {text !== "" && <div className="text-muted-foreground">{text}</div>}
      {button !== null && (
        <Button
          variant={urgent ? "default" : "outline"}
          className="h-11"
          disabled={!ready}
          onClick={start}
        >
          {button}
        </Button>
      )}
      <Link
        to="/"
        className="flex h-11 flex-none items-center self-start font-semibold text-primary"
      >
        Profiles
      </Link>
    </Card>
  );
}

// The layers from the back to the front: the screen, what keeps clicks from it, and
// what the page says.
function Layers({ view, desk, children }: { view: View; desk: ReactNode; children: ReactNode }) {
  const { shown } = view;
  const panel = "status" in shown ? shown : null;
  const words = "status" in shown ? [shown.status, shown.note] : [shown.title, shown.text];
  return (
    <main className="relative h-dvh min-h-80 overflow-hidden">
      <p role="status" className="sr-only">
        {words.filter(Boolean).join(". ")}
      </p>
      <div
        hidden={!panel || !view.screen}
        inert={!panel?.finish}
        className={cn("absolute inset-0", panel?.faded && "opacity-35")}
      >
        {desk}
      </div>
      {children}
    </main>
  );
}

// The key of this component has to change with place and id.
export function StagePage({ live, place, id }: { live: Live; place: Place; id: string }) {
  const navigate = useNavigate();
  const desk = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage>(null);
  const [view, draw] = useState(connecting);
  useEffect(() => {
    if (!desk.current) return undefined;
    const moved = (profile: string) =>
      void navigate({ to: "/profile/$profile", params: { profile }, replace: true });
    const next = open(window, { live, place, id, desk: desk.current, draw, moved });
    stage.current = next;
    return next.close;
  }, [live, place, id, navigate]);
  const acts = {
    start: () => stage.current?.start(),
    finish: () => stage.current?.finish(),
    stop: () => stage.current?.stop(),
    reopen: () => stage.current?.reopen(),
  };
  const { shown } = view;
  return (
    <Layers
      view={view}
      desk={<div ref={desk} className="size-full *:absolute *:inset-0 *:size-full" />}
    >
      {"status" in shown ? (
        <>
          {shown.finish ? (
            <div className="pointer-events-none absolute inset-0 border-3 border-you" />
          ) : (
            <button
              type="button"
              aria-label="Browser screen, view only"
              className="absolute inset-0 cursor-default"
              onClick={() => stage.current?.touch()}
            />
          )}
          <PanelOver live={live} view={view} shown={shown} acts={acts} />
        </>
      ) : (
        <CardOver view={view} shown={shown} start={acts.start} />
      )}
    </Layers>
  );
}
