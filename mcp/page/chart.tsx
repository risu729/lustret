// The chart of the statistics, in a file of its own because Recharts is large.
import { Bar, BarChart, XAxis } from "recharts";
import { type Day, dated, hours } from "./rows.ts";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "./ui/chart.tsx";

const config = { time: { label: "Browser time", color: "var(--primary)" } };
const say = ({ at, time }: Day) => `${dated(at)}: ${hours(time)}`;

// The default export is what React's lazy() loads.
export default function Days({ days, label }: { days: Day[]; label: string }) {
  const ends = [days.at(0), days.at(-1)].flatMap((day) => (day ? [day.at] : []));
  return (
    <ChartContainer config={config} role="img" aria-label={label} className="h-28 w-full">
      <BarChart data={days} margin={{ top: 4, right: 0, bottom: 0, left: 0 }} barCategoryGap={1}>
        <XAxis
          dataKey="at"
          ticks={ends}
          tickFormatter={(at: number) => dated(at)}
          interval="preserveStartEnd"
          tick={{ fill: "var(--muted-foreground)" }}
          tickLine={false}
          axisLine={{ stroke: "var(--input)" }}
        />
        <ChartTooltip
          content={<ChartTooltipContent say={say} />}
          cursor={{ fill: "var(--border)", stroke: "none" }}
          isAnimationActive={false}
        />
        <Bar
          dataKey="time"
          fill="var(--color-time)"
          radius={[3, 3, 0, 0]}
          minPointSize={(time) => (time ? 3 : 0)}
          isAnimationActive={false}
        />
      </BarChart>
    </ChartContainer>
  );
}
