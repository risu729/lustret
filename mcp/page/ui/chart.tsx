// The Chart of shadcn/ui (base-nova, MIT), with the parts that the pages use. The
// page's policy allows no <style> element, so the color of a series is a property of
// the container and not a rule of its own.
import { cn } from "cn";
import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { ResponsiveContainer, Tooltip, type TooltipContentProps } from "recharts";

export type ChartConfig = Record<string, { label: string; color: string }>;

export function ChartContainer({
  className,
  config,
  style,
  children,
  ...props
}: ComponentProps<"div"> & {
  config: ChartConfig;
  children: ComponentProps<typeof ResponsiveContainer>["children"];
}) {
  const colors = Object.fromEntries(
    Object.entries(config).map(([key, { color }]) => [`--color-${key}`, color]),
  ) as CSSProperties;
  return (
    <div
      data-slot="chart"
      className={cn(
        "flex justify-center text-xs [&_.recharts-layer]:outline-hidden [&_.recharts-surface]:outline-hidden",
        className,
      )}
      style={{ ...colors, ...style }}
      {...props}
    >
      <ResponsiveContainer initialDimension={{ width: 270, height: 88 }}>
        {children}
      </ResponsiveContainer>
    </div>
  );
}

export const ChartTooltip = Tooltip;

// say gives the text for the point under the pointer.
export function ChartTooltipContent<Point>({
  active,
  payload,
  say,
}: Partial<Pick<TooltipContentProps, "active" | "payload">> & { say(point: Point): ReactNode }) {
  const [first] = payload ?? [];
  if (!active || !first) return null;
  return (
    <div className="rounded-lg border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-lg">
      {say(first.payload)}
    </div>
  );
}
