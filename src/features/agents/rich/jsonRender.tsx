/**
 * A ```spec fence from a reply, rendered with json-render.
 *
 * Loaded on demand: json-render and Recharts are only imported when a reply
 * actually contains a spec, so ordinary replies keep the small Markdown path.
 * The catalog is deliberately a compact TangWorks subset of json-render's
 * shadcn catalog: cards, stacks, grids, text, tables, badges and the charts an
 * agent needs for a result summary.
 */
import { Component, useMemo, type ReactNode } from "react";
import { defineCatalog } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer, type BaseComponentProps } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  PolarAngleAxis,
  PolarGrid,
  Radar,
  RadarChart,
  RadialBar,
  RadialBarChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";
import { z } from "zod";
import { renderableSpec } from "./jsonRenderSpec";
import styles from "./JsonRender.module.css";

const text = z.string();
const nullableText = z.string().nullable().optional();
const nullableBool = z.boolean().nullable().optional();
const nullableNumber = z.number().nullable().optional();
const data = z.array(z.record(z.string(), z.unknown()));
const series = z.array(z.object({ key: z.string(), label: z.string().nullable().optional() }));
const curve = z.enum(["natural", "linear", "step"]).nullable().optional();

const COLORS = [
  "var(--palette-blue, var(--accent))",
  "var(--palette-green, var(--success))",
  "var(--palette-orange, var(--warning))",
  "var(--palette-violet, var(--syn-builtin))",
  "var(--palette-cyan, var(--syn-number))",
  "var(--palette-red, var(--danger))",
];

const chartDefinitions = {
  AreaChart: {
    props: z.object({
      data,
      xKey: text,
      series,
      stacked: nullableBool,
      curve,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Area chart over categories. data is one object per point; xKey labels each point; series lists the numeric fields to plot.",
  },
  BarChart: {
    props: z.object({
      data,
      xKey: text,
      series,
      stacked: nullableBool,
      horizontal: nullableBool,
      labels: nullableBool,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Bar chart over categories. data, xKey and series as for AreaChart; horizontal lays the bars sideways.",
  },
  LineChart: {
    props: z.object({
      data,
      xKey: text,
      series,
      curve,
      dots: nullableBool,
      labels: nullableBool,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Line chart over categories, for trends. data, xKey and series as for AreaChart; dots marks each point.",
  },
  PieChart: {
    props: z.object({
      data,
      nameKey: text,
      valueKey: text,
      donut: nullableBool,
      centerLabel: nullableText,
      labels: nullableBool,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Pie chart of the parts of a whole. data is one object per slice; nameKey names it; valueKey is its number.",
  },
  RadarChart: {
    props: z.object({
      data,
      xKey: text,
      series,
      grid: z.enum(["polygon", "circle"]).nullable().optional(),
      filled: nullableBool,
      dots: nullableBool,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description: "Radar chart comparing values across several axes. data, xKey and series as for AreaChart.",
  },
  RadialChart: {
    props: z.object({
      data,
      nameKey: text,
      valueKey: text,
      centerLabel: nullableText,
      labels: nullableBool,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Radial bar chart: one ring per row, as long as its value. data, nameKey and valueKey as for PieChart.",
  },
  ScatterChart: {
    props: z.object({
      data,
      xKey: text,
      yKey: text,
      nameKey: nullableText,
      legend: nullableBool,
      height: nullableNumber,
    }),
    description:
      "Scatter plot of points placed by two numeric fields. data is one object per point; xKey and yKey are the numbers.",
  },
};

export const jsonRenderCatalog = defineCatalog(schema, {
  components: {
    Card: {
      props: z.object({ title: nullableText, description: nullableText }),
      slots: ["default"],
      description: "A rounded card with an optional title and description; put the card's content inside it.",
    },
    CardHeader: { props: z.object({}), slots: ["default"], description: "The header area of a Card." },
    CardTitle: { props: z.object({ text: nullableText }), slots: ["default"], description: "A Card's title." },
    CardDescription: {
      props: z.object({ text: nullableText }),
      slots: ["default"],
      description: "Muted text under a Card title.",
    },
    CardContent: { props: z.object({}), slots: ["default"], description: "The body of a Card." },
    CardFooter: { props: z.object({}), slots: ["default"], description: "The footer area of a Card." },
    Stack: {
      props: z.object({
        direction: z.enum(["row", "column"]).nullable().optional(),
        gap: nullableNumber,
        align: nullableText,
        justify: nullableText,
        wrap: nullableBool,
      }),
      slots: ["default"],
      description: "Lays its children out in a row or column with a small gap.",
    },
    Grid: {
      props: z.object({ columns: nullableNumber, gap: nullableNumber }),
      slots: ["default"],
      description: "Lays its children out in a grid.",
    },
    Heading: {
      props: z.object({ text: nullableText, level: nullableNumber }),
      slots: ["default"],
      description: "A section heading.",
    },
    Text: {
      props: z.object({ text: nullableText, muted: nullableBool, size: nullableText }),
      slots: ["default"],
      description: "Body text; muted for secondary information.",
    },
    Badge: {
      props: z.object({ text: nullableText, label: nullableText, variant: nullableText }),
      description: "A small status pill.",
    },
    Separator: { props: z.object({}), description: "A thin horizontal rule." },
    Button: {
      props: z.object({ label: nullableText, text: nullableText, variant: nullableText, disabled: nullableBool }),
      description: "A button. It is inert inside a reply.",
    },
    Link: {
      props: z.object({ label: text, href: text }),
      description: "A link; opens the same way as a Markdown link.",
    },
    Table: {
      props: z.object({ columns: z.array(text), rows: z.array(z.array(z.unknown())), caption: nullableText }),
      description: "A table of columns and rows.",
    },
    Alert: {
      props: z.object({ title: nullableText, description: nullableText, variant: nullableText }),
      description: "A highlighted note, warning or success.",
    },
    Progress: {
      props: z.object({ value: nullableNumber, max: nullableNumber, label: nullableText }),
      description: "A progress bar between 0 and max.",
    },
    ...chartDefinitions,
  },
  actions: {},
});

function number(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function label(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function rowsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row),
      )
    : [];
}

function chartSeries(value: unknown, rows: Record<string, unknown>[], xKey: string): { key: string; label: string }[] {
  if (Array.isArray(value)) {
    const listed = value.flatMap((item) => {
      if (typeof item === "string" && item) return [{ key: item, label: item }];
      if (typeof item !== "object" || item === null) return [];
      const entry = item as Record<string, unknown>;
      return typeof entry.key === "string" && entry.key
        ? [{ key: entry.key, label: typeof entry.label === "string" && entry.label ? entry.label : entry.key }]
        : [];
    });
    if (listed.length) return listed;
  }
  return Object.keys(rows[0] ?? {})
    .filter((key) => key !== xKey && Number.isFinite(Number((rows[0] ?? {})[key])))
    .map((key) => ({ key, label: key }));
}

function seriesRows(rows: Record<string, unknown>[], xKey: string, fields: { key: string }[]) {
  return rows.map((row) => {
    const out: Record<string, string | number> = { category: label(row[xKey]) };
    for (const field of fields) out[field.key] = number(row[field.key]);
    return out;
  });
}

function height(props: { height?: unknown }, fallback = 240): number {
  return Math.min(1200, Math.max(80, number(props.height, fallback)));
}

function ChartFrame({ children, box }: { children: ReactNode; box: number }) {
  return (
    <div className={styles.chart} style={{ height: box }}>
      <ResponsiveContainer width="100%" height="100%">
        {children as never}
      </ResponsiveContainer>
    </div>
  );
}

function SeriesChart({ kind, props }: { kind: "area" | "bar" | "line" | "radar"; props: Record<string, unknown> }) {
  const rows = rowsOf(props.data);
  const xKey = typeof props.xKey === "string" ? props.xKey : "category";
  const fields = chartSeries(props.series, rows, xKey);
  const data = seriesRows(rows, xKey, fields);
  const box = height(props);
  const common = (
    <>
      {props.legend === true && <Legend />}
      <Tooltip />
    </>
  );
  if (kind === "area") {
    return (
      <ChartFrame box={box}>
        <AreaChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis dataKey="category" tick={{ fontSize: 11 }} />
          <YAxis tick={{ fontSize: 11 }} />
          {common}
          {fields.map((field, i) => (
            <Area
              key={field.key}
              dataKey={field.key}
              name={field.label}
              stackId={props.stacked === true ? "stack" : undefined}
              stroke={COLORS[i % COLORS.length]}
              fill={COLORS[i % COLORS.length]}
              fillOpacity={0.18}
              type={props.curve === "linear" ? "linear" : props.curve === "step" ? "step" : "monotone"}
            />
          ))}
        </AreaChart>
      </ChartFrame>
    );
  }
  if (kind === "bar") {
    return (
      <ChartFrame box={box}>
        <BarChart data={data} layout={props.horizontal === true ? "vertical" : "horizontal"}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          {props.horizontal === true ? (
            <>
              <XAxis type="number" tick={{ fontSize: 11 }} />
              <YAxis type="category" dataKey="category" tick={{ fontSize: 11 }} />
            </>
          ) : (
            <>
              <XAxis dataKey="category" tick={{ fontSize: 11 }} />
              <YAxis type="number" tick={{ fontSize: 11 }} />
            </>
          )}
          {common}
          {fields.map((field, i) => (
            <Bar
              key={field.key}
              dataKey={field.key}
              name={field.label}
              stackId={props.stacked === true ? "stack" : undefined}
              fill={COLORS[i % COLORS.length]}
              radius={[3, 3, 0, 0]}
            />
          ))}
        </BarChart>
      </ChartFrame>
    );
  }
  if (kind === "line") {
    return (
      <ChartFrame box={box}>
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis dataKey="category" tick={{ fontSize: 11 }} />
          <YAxis tick={{ fontSize: 11 }} />
          {common}
          {fields.map((field, i) => (
            <Line
              key={field.key}
              dataKey={field.key}
              name={field.label}
              stroke={COLORS[i % COLORS.length]}
              strokeWidth={2}
              dot={props.dots === true}
              type={props.curve === "linear" ? "linear" : props.curve === "step" ? "step" : "monotone"}
            />
          ))}
        </LineChart>
      </ChartFrame>
    );
  }
  return (
    <ChartFrame box={box}>
      <RadarChart data={data} outerRadius="72%">
        <PolarGrid gridType={props.grid === "circle" ? "circle" : "polygon"} stroke="var(--border)" />
        <PolarAngleAxis dataKey="category" tick={{ fontSize: 11 }} />
        {common}
        {fields.map((field, i) => (
          <Radar
            key={field.key}
            dataKey={field.key}
            name={field.label}
            stroke={COLORS[i % COLORS.length]}
            fill={COLORS[i % COLORS.length]}
            fillOpacity={props.filled === false ? 0 : 0.18}
            dot={props.dots === true}
          />
        ))}
      </RadarChart>
    </ChartFrame>
  );
}

function PieLike({ props, radial }: { props: Record<string, unknown>; radial: boolean }) {
  const rows = rowsOf(props.data);
  const nameKey = typeof props.nameKey === "string" ? props.nameKey : "name";
  const valueKey = typeof props.valueKey === "string" ? props.valueKey : "value";
  const data = rows.map((row, i) => ({
    name: label(row[nameKey]),
    value: number(row[valueKey]),
    fill: COLORS[i % COLORS.length],
  }));
  const box = height(props) + (props.legend === true ? 40 : 0);
  const labelText = typeof props.centerLabel === "string" ? props.centerLabel : "";
  const total = data.reduce((sum, row) => sum + row.value, 0);
  if (radial) {
    return (
      <ChartFrame box={box}>
        <RadialBarChart data={data} innerRadius="28%" outerRadius="92%">
          <RadialBar dataKey="value" background label={props.labels === true ? { fill: "var(--fg)" } : false} />
          <Tooltip />
          {props.legend === true && <Legend />}
        </RadialBarChart>
      </ChartFrame>
    );
  }
  return (
    <div className={styles.pieWrap} style={{ height: box }}>
      <ChartFrame box={box}>
        <PieChart>
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius={props.donut === true ? "55%" : 0}
            outerRadius="82%"
            label={props.labels === true}
          >
            {data.map((row) => (
              <Cell key={row.name} fill={row.fill} />
            ))}
          </Pie>
          <Tooltip />
          {props.legend === true && <Legend />}
        </PieChart>
      </ChartFrame>
      {labelText && (
        <div className={styles.pieCenter}>
          <strong>{total}</strong>
          <span>{labelText}</span>
        </div>
      )}
    </div>
  );
}

function keyedValues(values: unknown[]): { key: string; value: unknown }[] {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const base = String(value);
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { key: `${base}\u0000${occurrence}`, value };
  });
}

function safeHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  try {
    // No base URL: relative links would otherwise resolve differently in the web build and
    // in `tauri://localhost`, and could point at the app shell.
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? trimmed : null;
  } catch {
    return null;
  }
}

const { registry } = defineRegistry(jsonRenderCatalog, {
  components: {
    Card: ({ props, children }) => (
      <section className={styles.card}>
        {props.title && <h3 className={styles.cardTitle}>{props.title}</h3>}
        {props.description && <p className={styles.cardDescription}>{props.description}</p>}
        {children}
      </section>
    ),
    CardHeader: ({ children }) => <div className={styles.cardHeader}>{children}</div>,
    CardTitle: ({ props, children }) => <h3 className={styles.cardTitle}>{props.text ?? children}</h3>,
    CardDescription: ({ props, children }) => <p className={styles.cardDescription}>{props.text ?? children}</p>,
    CardContent: ({ children }) => <div className={styles.cardContent}>{children}</div>,
    CardFooter: ({ children }) => <div className={styles.cardFooter}>{children}</div>,
    Stack: ({ props, children }) => (
      <div
        className={styles.stack}
        style={{
          flexDirection: props.direction === "row" ? "row" : "column",
          gap: props.gap == null ? undefined : props.gap,
          alignItems: props.align ?? undefined,
          justifyContent: props.justify ?? undefined,
          flexWrap: props.wrap === true ? "wrap" : undefined,
        }}
      >
        {children}
      </div>
    ),
    Grid: ({ props, children }) => (
      <div
        className={styles.grid}
        style={{
          gridTemplateColumns: `repeat(${Math.min(12, Math.max(1, number(props.columns, 2)))}, minmax(0, 1fr))`,
          gap: props.gap == null ? undefined : props.gap,
        }}
      >
        {children}
      </div>
    ),
    Heading: ({ props, children }) => {
      const level = Math.min(6, Math.max(1, Math.round(number(props.level, 3))));
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      return <Tag className={styles.heading}>{props.text ?? children}</Tag>;
    },
    Text: ({ props, children }) => (
      <p className={styles.text} data-muted={props.muted === true ? "" : undefined} data-size={props.size ?? undefined}>
        {props.text ?? children}
      </p>
    ),
    Badge: ({ props }) => (
      <span className={styles.badge} data-variant={props.variant ?? "secondary"}>
        {props.text ?? props.label}
      </span>
    ),
    Separator: () => <hr className={styles.separator} />,
    Button: ({ props }) => (
      <button type="button" className={styles.button} disabled={props.disabled === true}>
        {props.label ?? props.text}
      </button>
    ),
    Link: ({ props }) => {
      const href = safeHref(props.href);
      if (!href) return <span className={styles.link}>{props.label}</span>;
      return (
        <a className={styles.link} href={href} target="_blank" rel="noreferrer">
          {props.label}
        </a>
      );
    },
    Table: ({ props }) => {
      const columns = Array.isArray(props.columns) ? props.columns : [];
      const rows = Array.isArray(props.rows) ? props.rows : [];
      return (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            {props.caption && <caption>{props.caption}</caption>}
            <thead>
              <tr>
                {keyedValues(columns).map(({ key, value }) => (
                  <th key={key}>{String(value ?? "")}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keyedValues(rows).map(({ key: rowKey, value: row }) => {
                const cells = Array.isArray(row) ? row : [];
                return (
                  <tr key={rowKey}>
                    {keyedValues(cells).map(({ key, value: cell }) => (
                      <td key={`${rowKey}:${key}`}>{cell == null ? "" : String(cell)}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    },
    Alert: ({ props }) => (
      <div className={styles.alert} data-variant={props.variant ?? "info"}>
        {props.title && <strong>{props.title}</strong>}
        {props.description && <span>{props.description}</span>}
      </div>
    ),
    Progress: ({ props }) => {
      const max = Math.max(1, number(props.max, 100));
      const value = Math.min(max, Math.max(0, number(props.value, 0)));
      return (
        <div className={styles.progress}>
          {props.label && <span>{props.label}</span>}
          <div className={styles.progressTrack}>
            <div className={styles.progressFill} style={{ width: `${(value / max) * 100}%` }} />
          </div>
        </div>
      );
    },
    AreaChart: ({ props }) => <SeriesChart kind="area" props={props} />,
    BarChart: ({ props }) => <SeriesChart kind="bar" props={props} />,
    LineChart: ({ props }) => <SeriesChart kind="line" props={props} />,
    RadarChart: ({ props }) => <SeriesChart kind="radar" props={props} />,
    PieChart: ({ props }) => <PieLike props={props} radial={false} />,
    RadialChart: ({ props }) => <PieLike props={props} radial />,
    ScatterChart: ({ props }) => {
      const rows = rowsOf(props.data);
      const xKey = typeof props.xKey === "string" ? props.xKey : "x";
      const yKey = typeof props.yKey === "string" ? props.yKey : "y";
      const groups = new Map<string, { x: number; y: number }[]>();
      for (const row of rows) {
        const name = typeof props.nameKey === "string" ? label(row[props.nameKey]) : "";
        const list = groups.get(name) ?? [];
        list.push({ x: number(row[xKey]), y: number(row[yKey]) });
        groups.set(name, list);
      }
      return (
        <ChartFrame box={height(props)}>
          <ScatterChart>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis type="number" dataKey="x" tick={{ fontSize: 11 }} />
            <YAxis type="number" dataKey="y" tick={{ fontSize: 11 }} />
            <ZAxis range={[45, 45]} />
            <Tooltip />
            {[...groups.entries()].map(([name, points], i) => (
              <Scatter key={name || i} name={name || "Points"} data={points} fill={COLORS[i % COLORS.length]} />
            ))}
          </ScatterChart>
        </ChartFrame>
      );
    },
  },
});

class RenderErrorBoundary extends Component<{ source: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <pre className={styles.sourceFallback}>{this.props.source}</pre> : this.props.children;
  }
}

export function JsonRenderBlock({ source }: { source: string }) {
  const spec = useMemo(() => renderableSpec(source), [source]);
  if (!spec) {
    return <pre className={styles.sourceFallback}>{source}</pre>;
  }
  return (
    <div className={styles.jsonRender} data-json-render="">
      <RenderErrorBoundary key={source} source={source}>
        <JSONUIProvider registry={registry} initialState={spec.state ?? {}}>
          <Renderer spec={spec} registry={registry} />
        </JSONUIProvider>
      </RenderErrorBoundary>
    </div>
  );
}

export type { BaseComponentProps };
