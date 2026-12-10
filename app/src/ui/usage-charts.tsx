/** ADR-347/FR-COST-003: chart pieces for the usage views. They draw the service's numbers; every figure shown as text comes from the projection, and geometry is the only thing computed here. */
import { useId, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import "./usage-telemetry.css";

// ADR-352: the formatters live apart from the charts, so a view outside the usage pages can write a figure without their styles.
export { formatChange, formatCompact, formatCost, formatShare } from "./usage-format.js";

/** Text only screen readers announce. */
export function ScreenReaderText({ children }: { readonly children: ReactNode }) {
  return <span className="usage-sr">{children}</span>;
}

/** A tiny trend line; a null value breaks the line instead of drawing a false zero. */
export function Sparkline({ values, tone }: { readonly values: readonly (number | null)[]; readonly tone: string }) {
  const known = values.filter((value): value is number => value !== null);
  const peak = Math.max(0, ...known);
  if (values.length < 2 || known.length === 0) return <span className={`usage-spark usage-spark--flat usage-tone--${tone}`} aria-hidden="true" />;
  const x = (index: number) => (index / (values.length - 1)) * 100;
  const y = (value: number) => 30 - (peak === 0 ? 0 : (value / peak) * 26);
  const runs: { index: number; value: number }[][] = [];
  values.forEach((value, index) => {
    if (value === null) { runs.push([]); return; }
    if (runs.length === 0) runs.push([]);
    runs[runs.length - 1]!.push({ index, value });
  });
  const segments = runs.filter((run) => run.length > 0);
  return (
    <svg className={`usage-spark usage-tone--${tone}`} viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      {segments.map((run) => {
        const line = run.map(({ index, value }, at) => `${at === 0 ? "M" : "L"}${x(index).toFixed(2)},${y(value).toFixed(2)}`).join(" ");
        const area = `${line} L${x(run.at(-1)!.index).toFixed(2)},32 L${x(run[0]!.index).toFixed(2)},32 Z`;
        return (
          <g key={run[0]!.index}>
            <path className="usage-spark__area" d={area} />
            <path className="usage-spark__line" d={line} vectorEffect="non-scaling-stroke" />
          </g>
        );
      })}
    </svg>
  );
}

/** One stacked series of a column chart. */
export interface ColumnSeries {
  readonly key: string;
  readonly label: string;
  readonly tone: string;
}

/** One column: its values per series (null when unknown), axis label and readout rows. */
export interface ColumnDatum {
  readonly key: string;
  readonly axisLabel: string | null;
  readonly title: string;
  readonly values: readonly (number | null)[];
  readonly readout: readonly { readonly label: string; readonly value: string; readonly tone?: string }[];
  /** Colors a single-series column by group, such as the attempt a turn belongs to. */
  readonly tone?: string;
}

/** Round a chart's top up to a readable gridline value. */
export function niceTop(peak: number): { readonly top: number; readonly step: number } {
  if (!(peak > 0)) return { top: 1, step: 1 };
  const rough = peak / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= rough) ?? 10 * magnitude;
  return { top: Math.ceil(peak / step) * step, step };
}

/**
 * Stacked columns with gridlines, a hover and keyboard readout, and a screen-reader table of the
 * same figures. The frame is one tab stop; the arrow keys, Home and End move between columns.
 */
export function ColumnChart({ label, series, data, formatAxis, table }: {
  readonly label: string;
  readonly series: readonly ColumnSeries[];
  readonly data: readonly ColumnDatum[];
  readonly formatAxis: (value: number) => string;
  readonly table: { readonly caption: string; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] };
}) {
  const [active, setActive] = useState<number>();
  const readoutId = useId();
  const totals = data.map(({ values }) => values.reduce<number>((sum, value) => sum + (value ?? 0), 0));
  const { top, step } = niceTop(Math.max(0, ...totals));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);
  const current = active === undefined ? undefined : data[active];
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (data.length === 0) return;
    const next = event.key === "ArrowRight" ? Math.min(data.length - 1, (active ?? -1) + 1)
      : event.key === "ArrowLeft" ? Math.max(0, (active ?? data.length) - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? data.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
  };
  const edge = active === undefined ? "center" : active < data.length / 4 ? "start" : active >= (data.length * 3) / 4 ? "end" : "center";
  return (
    <figure className="usage-chart">
      <div
        className="usage-chart__frame"
        tabIndex={0}
        role="group"
        aria-label={`${label}. Use the left and right arrow keys to read each interval.`}
        aria-describedby={readoutId}
        onKeyDown={move}
        onBlur={() => setActive(undefined)}
        onMouseLeave={() => setActive(undefined)}
      >
        <div className="usage-chart__ticks" aria-hidden="true">
          {ticks.map((tick) => (
            <div className="usage-chart__tick" key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>
              <span>{formatAxis(tick)}</span>
            </div>
          ))}
        </div>
        <ol className="usage-chart__columns" aria-hidden="true">
          {data.map((datum, index) => {
            const total = totals[index]!;
            return (
              <li
                key={datum.key}
                className="usage-chart__column"
                data-active={active === index ? "true" : undefined}
                onMouseEnter={() => setActive(index)}
              >
                <span className="usage-chart__bar" style={{ height: total > 0 ? `max(2px, ${(total / top) * 100}%)` : "0" }}>
                  {datum.values.map((value, seriesIndex) => value !== null && value > 0 ? (
                    <span
                      key={series[seriesIndex]!.key}
                      className={`usage-chart__segment usage-tone--${datum.tone ?? series[seriesIndex]!.tone}`}
                      style={{ flexGrow: value }}
                    />
                  ) : null)}
                </span>
              </li>
            );
          })}
        </ol>
        {current !== undefined && (
          <div className="usage-chart__readout" data-edge={edge} aria-hidden="true"
            style={{ "--usage-x": `${((active! + 0.5) / data.length) * 100}%` } as CSSProperties}>
            <strong>{current.title}</strong>
            <dl>
              {current.readout.map((row) => (
                <div key={row.label}>
                  <dt>{row.tone !== undefined && <span className={`usage-swatch usage-tone--${row.tone}`} />}{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>
      <ol className="usage-chart__axis" aria-hidden="true">
        {data.flatMap((datum, index) => datum.axisLabel === null ? [] : [{ datum, index }]).map(({ datum, index }, order, labels) => (
          // Every other label steps aside in a narrow pane; the newest always stays.
          <li key={datum.key} data-minor={(labels.length - 1 - order) % 2 === 1 ? "true" : undefined}
            style={{ left: `${((index + 0.5) / data.length) * 100}%` }}>{datum.axisLabel}</li>
        ))}
      </ol>
      <p className="usage-sr" id={readoutId} aria-live="polite">
        {current === undefined ? "" : `${current.title}: ${current.readout.map(({ label: name, value }) => `${name} ${value}`).join(", ")}`}
      </p>
      <table className="usage-sr">
        <caption>{table.caption}</caption>
        <thead><tr>{table.columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{table.rows.map((row, index) => <tr key={data[index]?.key ?? index}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </figure>
  );
}

/** One part of a share bar or donut. */
export interface ShareSegment {
  readonly key: string;
  readonly value: number;
  readonly tone: string;
}

/** A horizontal bar split by parts; its legend carries the figures. */
export function ShareBar({ segments, className }: { readonly segments: readonly ShareSegment[]; readonly className?: string }) {
  const total = segments.reduce((sum, { value }) => sum + Math.max(0, value), 0);
  return (
    <span className={`usage-share${className === undefined ? "" : ` ${className}`}`} aria-hidden="true">
      {total > 0 && segments.map(({ key, value, tone }) => value > 0 ? (
        <span key={key} className={`usage-share__part usage-tone--${tone}`} style={{ flexGrow: value }} />
      ) : null)}
    </span>
  );
}

/** A ring split by parts with its center label; its legend carries the figures. */
export function Donut({ segments, children }: { readonly segments: readonly ShareSegment[]; readonly children?: ReactNode }) {
  const total = segments.reduce((sum, { value }) => sum + Math.max(0, value), 0);
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <div className="usage-donut">
      <svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
        <circle className="usage-donut__track" cx="50" cy="50" r={radius} />
        {total > 0 && segments.map(({ key, value, tone }) => {
          const length = (Math.max(0, value) / total) * circumference;
          const gap = segments.length > 1 && length > 2 ? 1.2 : 0;
          const arc = (
            <circle key={key} className={`usage-donut__arc usage-tone--${tone}`} cx="50" cy="50" r={radius}
              strokeDasharray={`${Math.max(0, length - gap)} ${circumference}`} strokeDashoffset={-offset} />
          );
          offset += length;
          return arc;
        })}
      </svg>
      {children !== undefined && <div className="usage-donut__center">{children}</div>}
    </div>
  );
}

/** A filled bar for a part of a known whole, such as a spending limit. */
export function Meter({ fraction, tone }: { readonly fraction: number; readonly tone: string }) {
  const width = Math.min(1, Math.max(0, fraction));
  return (
    <span className="usage-meter" aria-hidden="true">
      <span className={`usage-meter__fill usage-tone--${tone}`} style={{ width: `${width * 100}%` }} />
    </span>
  );
}

/** A circular gauge with its label in the middle. */
export function Ring({ fraction, tone, children }: { readonly fraction: number | null; readonly tone: string; readonly children?: ReactNode }) {
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const filled = fraction === null ? 0 : Math.min(1, Math.max(0, fraction)) * circumference;
  return (
    <div className="usage-ring">
      <svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
        <circle className="usage-ring__track" cx="50" cy="50" r={radius} />
        {filled > 0 && <circle className={`usage-ring__fill usage-tone--${tone}`} cx="50" cy="50" r={radius}
          strokeDasharray={`${filled} ${circumference}`} />}
      </svg>
      <div className="usage-ring__center">{children}</div>
    </div>
  );
}

/** The color a provider keeps across every usage chart. */
export function providerTone(provider: string): string {
  return ["claude", "codex", "openrouter", "ollama", "copilot", "gemini", "qwen", "muse", "grok", "nvidia", "custom"].includes(provider) ? provider : "custom";
}
