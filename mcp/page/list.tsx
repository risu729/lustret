// The page that lists every profile and every task without one, with statistics.
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type MouseEvent, Suspense, lazy, useEffect, useState } from "react";
import type { Live } from "./live.ts";
import { Dot, useLive, useNow } from "./parts.tsx";
import { type Row, browserTime, facts, hours, rows } from "./rows.ts";
import type { Statistics } from "./tasks.ts";
import { Button, buttonVariants } from "./ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx";

// Its file can be gone after a release. Everything else has to stay then.
const NoChart = () => (
  <p className="h-28 text-muted-foreground">The chart did not load. Reload the page.</p>
);
const Days = lazy(() => import("./chart.tsx").catch(() => ({ default: NoChart })));

const columns =
  "grid items-center gap-x-4 gap-y-1 px-4 py-2.5 grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_100px_52px_168px] max-[720px]:grid-cols-[minmax(0,1fr)_auto]";
// What only a wide page shows.
const wide = "max-[720px]:hidden";

function Line({
  row,
  now,
  used,
  connected,
  stopping,
  stop,
  take,
}: {
  row: Row;
  now: number;
  // Null while the statistics are not there yet.
  used: number | null;
  connected: boolean;
  stopping: boolean;
  stop(): void;
  take(event: MouseEvent<HTMLAnchorElement>): void;
}) {
  const name = [row.name, row.mark].filter(Boolean).join(" ");
  const link = {
    "aria-label": `${row.action}: ${name}`,
    className: cn(
      buttonVariants({ variant: row.urgent ? "default" : "outline" }),
      "min-w-23 max-[720px]:h-11",
    ),
    onClick: take,
  };
  return (
    <li
      className={cn(
        columns,
        "min-h-15 border-t",
        row.urgent && "shadow-[inset_3px_0_0_var(--you)]",
      )}
    >
      <span className="text-[15px] font-semibold wrap-anywhere">
        {row.name}
        {row.mark !== null && (
          <span className="block text-xs font-normal text-muted-foreground">{row.mark}</span>
        )}
      </span>
      <span className="flex min-w-0 items-center gap-2.5">
        <Dot who={row.who} active={row.active} />
        <span className="flex min-w-0 flex-col">
          <span className={cn("font-semibold", row.urgent && "text-you")}>{row.state}</span>
          <span className="text-xs text-muted-foreground">{row.detail(now)}</span>
        </span>
      </span>
      <span className={cn(wide, "text-muted-foreground")}>{row.login}</span>
      <span className={cn(wide, "text-end tabular-nums")}>{used !== null && hours(used)}</span>
      <span className="flex gap-2 justify-self-end max-[720px]:[grid-area:1/2/3]">
        {row.stops !== null && (
          <Button
            variant="outline"
            className="max-[720px]:h-11"
            aria-label={`Stop the browser: ${name}`}
            disabled={row.busy || stopping || !connected}
            onClick={stop}
          >
            Stop
          </Button>
        )}
        {row.kept ? (
          <Link to="/profile/$profile" params={{ profile: row.id }} {...link}>
            {row.action}
          </Link>
        ) : (
          <Link to="/task/$task" params={{ task: row.id }} {...link}>
            {row.action}
          </Link>
        )}
      </span>
    </li>
  );
}

export function Month({ statistics }: { statistics: Statistics }) {
  const { total, cost, days, label } = browserTime(statistics);
  return (
    <>
      <CardContent>
        <div className="text-[28px]/9 font-semibold">{total}</div>
        <CardDescription>{cost}</CardDescription>
      </CardContent>
      <CardContent>
        <div className="text-xs text-muted-foreground">Hours a day</div>
        <Suspense fallback={<div className="h-28" />}>
          <Days days={days} label={label} />
        </Suspense>
      </CardContent>
      <CardContent>
        <dl className="grid grid-cols-[1fr_auto] *:border-t *:py-2">
          {facts(statistics).flatMap(([name, value]) => [
            <dt key={name} className="text-muted-foreground">
              {name}
            </dt>,
            <dd key={`${name} value`} className="text-end font-semibold tabular-nums">
              {value}
            </dd>,
          ])}
        </dl>
      </CardContent>
    </>
  );
}

export function ListPage({ live }: { live: Live }) {
  const { all, statistics, connected, losses } = useLive(live);
  const now = useNow();
  // The tasks whose browser this page has asked to stop. A script that began
  // before that goes on.
  const [stopping, setStopping] = useState<string[]>([]);
  const lost = losses > 0;
  useEffect(() => {
    if (all && connected) live.send({ statistics: new Date().getTimezoneOffset() });
    const rests = (all?.tasks ?? []).filter(({ running, state }) => running && state !== "working");
    setStopping((before) =>
      lost ? [] : before.filter((id) => rests.some(({ task }) => task === id)),
    );
  }, [all, live, connected, lost]);
  const lines = all ? rows(all) : [];
  const uses = new Map(statistics?.uses);
  const running = all?.tasks.filter((task) => task.running).length;
  return (
    <main className="mx-auto flex max-w-[1168px] flex-col gap-6 px-6 py-8 text-sm max-[720px]:px-4 max-[720px]:py-5">
      <header className="flex items-baseline justify-between gap-4">
        <h1 className="text-2xl font-bold">Profiles</h1>
        <span className="text-muted-foreground">
          {all && `${running} of ${all.browsers} browsers running`}
        </span>
      </header>
      <p role="status" className="empty:hidden">
        {lost && "Reconnecting"}
      </p>
      {all && lines.length === 0 && (
        <Card>
          <CardHeader>
            <CardTitle>No profiles yet</CardTitle>
            <CardDescription>
              A profile appears here when the AI first opens a browser.
            </CardDescription>
          </CardHeader>
        </Card>
      )}
      {lines.length > 0 && (
        <div className="grid grid-cols-[minmax(0,1fr)_304px] items-start gap-6 max-[1000px]:grid-cols-1">
          <Card className="gap-0 py-0">
            <nav aria-label="Profiles">
              <div aria-hidden className={cn(columns, wide, "text-xs text-muted-foreground")}>
                <span>Profile</span>
                <span>Status</span>
                <span>Login kept until</span>
                <span className="text-end">30 days</span>
              </div>
              <ul>
                {lines.map((row) => (
                  <Line
                    key={row.id}
                    row={row}
                    now={now}
                    used={statistics && (uses.get(row.id) ?? 0)}
                    connected={connected}
                    stopping={stopping.includes(row.stops ?? "")}
                    stop={() => {
                      const { stops } = row;
                      if (stops !== null && live.send({ stop: stops }))
                        setStopping((before) => [...before, stops]);
                    }}
                    take={({ ctrlKey, metaKey, shiftKey, currentTarget }) => {
                      // The next page goes on with the takeover by itself, but not
                      // one in another tab.
                      const goes = !ctrlKey && !metaKey && !shiftKey;
                      live.wanted =
                        goes && row.action === "Take over" ? currentTarget.pathname : null;
                    }}
                  />
                ))}
              </ul>
            </nav>
          </Card>
          <Card aria-label="Last 30 days">
            <CardHeader>
              <CardTitle>Last 30 days</CardTitle>
            </CardHeader>
            {statistics && <Month statistics={statistics} />}
          </Card>
        </div>
      )}
    </main>
  );
}
