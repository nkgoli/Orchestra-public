/** Read-only Studio previews. Only app components render the parsed fields, never the exported pages or drawings. */
import { useEffect, useEffectEvent, useId, useMemo, useState } from "react";
import { parseStudioRecipe, type StudioRecipe } from "@orchestra/schemas/wire/artifact-review";
import "./studio-review.css";

type FileView = { bytes: ArrayBuffer; label: string };
type Args<T extends StudioRecipe["tool"]> = Extract<StudioRecipe, { tool: T }>["arguments"];
const kinds = {
  lesson_create: "Lesson", document_create: "Document", presentation_create: "Presentation",
  dashboard_create: "Dashboard", workflow_create: "Workflow", cad_create: "CAD",
};

/** Report readiness after every requested version parses. The inspector remounts this view on version changes. */
export default function StudioReview({ main, reference, onReady, onError }: {
  main: FileView; reference?: FileView; onReady: (recipe: StudioRecipe) => void; onError: () => void;
}) {
  const current = main.bytes, other = reference?.bytes;
  const pair = useMemo(() => {
    try {
      return {
        current: parseStudioRecipe(new Uint8Array(current)),
        other: other && parseStudioRecipe(new Uint8Array(other)),
      };
    } catch {
      // Keep validation errors and untrusted bytes out of the page. Never approve a partial comparison.
      return undefined;
    }
  }, [current, other]);
  const report = useEffectEvent(() => pair ? onReady(pair.current) : onError());
  useEffect(() => { report(); }, [pair]);

  if (!pair) return <p className="ar-warning" role="alert">The Studio recipe could not be opened. Ask for a new export.</p>;
  return <>
    <small className="sr-scope">You’re reviewing the editable recipe. Open Task Output to check the exported files.</small>
    <div className="ar-media-grid sr-panes">
      {reference && pair.other && <Pane label={reference.label} recipe={pair.other} />}
      <Pane label={main.label} recipe={pair.current} reviewing />
    </div>
  </>;
}

function Pane({ label, recipe, reviewing }: { label: string; recipe: StudioRecipe; reviewing?: boolean }) {
  const data = recipe.arguments;
  const publication = recipe.tool !== "cad_create" && recipe.tool !== "workflow_create" ? recipe.arguments : undefined;
  return <section className="sr-pane" aria-label={label} data-reviewing={reviewing} tabIndex={0}>
    <div className="sr-version ar-row"><strong>{label}</strong><span>{kinds[recipe.tool]}</span></div>
    <div className="sr-sheet" data-palette={publication?.theme ?? (publication && "indigo")}>
      <div className="sr-title">
        <h3>{data.title}</h3>
        {publication?.subtitle && <p>{publication.subtitle}</p>}
        {publication && <small>{publication.theme ?? "indigo"} · {publication.pdf ? "HTML + PDF" : "HTML"}</small>}
      </div>
      {recipe.tool === "document_create" && <Reader sections={recipe.arguments.sections} />}
      {recipe.tool === "lesson_create" && <>
        <Reader sections={recipe.arguments.sections} lesson />
        <Practice questions={recipe.arguments.questions} />
      </>}
      {recipe.tool === "presentation_create" && <Deck slides={recipe.arguments.slides} />}
      {recipe.tool === "dashboard_create" && <Dashboard data={recipe.arguments} />}
      {recipe.tool === "workflow_create" && <Workflow data={recipe.arguments} />}
      {recipe.tool === "cad_create" && <Drawing data={recipe.arguments} />}
    </div>
  </section>;
}

function Pager({ label, items, page, change }: {
  label: string; items: readonly { heading: string }[]; page: number; change: (index: number) => void;
}) {
  if (items.length === 1) return null;
  return <div className="sr-pager ar-row">
    <select aria-label={label} value={page} onChange={e => change(Number(e.target.value))}>
      {items.map((item, i) => <option key={i} value={i}>{i + 1}. {item.heading}</option>)}
    </select>
    <button type="button" title={"Previous " + label.toLowerCase()} disabled={!page} onClick={() => change(page - 1)}>Previous</button>
    <button type="button" title={"Next " + label.toLowerCase()} disabled={page + 1 === items.length} onClick={() => change(page + 1)}>Next</button>
  </div>;
}

function Reader({ sections, lesson }: Pick<Args<"document_create">, "sections"> & { lesson?: boolean }) {
  const [page, setPage] = useState(0);
  const [shown, setShown] = useState(0);
  const { heading, body, steps } = sections[page];
  const label = lesson ? "Section" : "Chapter";
  return <>
    <Pager label={label} items={sections} page={page} change={i => { setPage(i); setShown(0); }} />
    <div className="sr-copy">
      <small aria-live="polite">{label} {page + 1} of {sections.length}</small>
      <h4>{heading}</h4>
      <p>{body}</p>
      {steps && <>
        <ol aria-live="polite">{steps.slice(0, lesson ? shown : undefined).map((step, i) => <li key={i}>{step}</li>)}</ol>
        {lesson && <button type="button" title="Reveal the next step" disabled={shown === steps.length}
          onClick={() => setShown(n => n + 1)}>{shown === steps.length ? "All steps shown" : "Show next step"}</button>}
      </>}
    </div>
  </>;
}

function Practice({ questions }: Pick<Args<"lesson_create">, "questions">) {
  // Each pane needs its own radio groups, even when two versions have exactly the same questions.
  const prefix = useId();
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [checked, setChecked] = useState(false);
  const score = questions.filter((q, i) => answers[i] === q.answer).length;
  return <div className="sr-practice">
    <h4>Practice</h4>
    {questions.map((q, i) => <fieldset key={i} disabled={checked}>
      <legend>{i + 1}. {q.prompt}</legend>
      {q.options.map((option, j) => <label key={j}>
        <input type="radio" name={prefix + "-" + i} checked={answers[i] === j}
          onChange={() => setAnswers(previous => ({ ...previous, [i]: j }))} />
        {option}
      </label>)}
      {checked && <p><strong>{answers[i] === q.answer ? "Correct." : "Correct answer · " + q.options[q.answer]}</strong> {q.explanation}</p>}
    </fieldset>)}
    <div className="ar-row">
      {checked ? <button type="button" title="Reset practice answers" onClick={() => { setAnswers({}); setChecked(false); }}>Try again</button>
        : <button type="button" title="Check all answers" disabled={Object.keys(answers).length !== questions.length}
          onClick={() => setChecked(true)}>Check answers</button>}
      <output>{checked ? score + " of " + questions.length + " correct" : Object.keys(answers).length + " of " + questions.length + " answered"}</output>
    </div>
  </div>;
}

function Deck({ slides }: Pick<Args<"presentation_create">, "slides">) {
  const [page, setPage] = useState(0);
  const slide = slides[page];
  return <>
    <Pager label="Slide" items={slides} page={page} change={setPage} />
    <div className="sr-slide sr-copy" aria-live="polite">
      <small>Slide {page + 1} of {slides.length}</small>
      <h4>{slide.heading}</h4><p>{slide.body}</p>
    </div>
    {slide.notes && <details><summary>Speaker notes</summary><p>{slide.notes}</p></details>}
  </>;
}

function Metrics({ items }: { items: [string, string | number][] }) {
  return <dl className="sr-facts">{items.map(([term, value]) =>
    <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>;
}

function Dashboard({ data }: { data: Args<"dashboard_create"> }) {
  const [series, setSeries] = useState(0);
  const [line, setLine] = useState(data.chart === "line");
  const [point, setPoint] = useState(0);
  const { labels, unit } = data;
  const { name, values } = data.series[series];
  const min = Math.min(...values), max = Math.max(...values);
  const mean = values.reduce((sum, n) => sum + n, 0) / values.length;
  // Keep zero in view, including for entirely negative data. Scale before multiplying for tiny numbers.
  const low = Math.min(min, 0), range = Math.max(max, 0) - low || 1;
  const step = 400 / values.length;
  const x = (i: number) => (i + .5) * step;
  const y = (value: number) => 136 - ((value - low) / range) * 128;
  const zero = y(0), width = Math.min(60, step * .68);
  const reading = labels[point] + " · " + values[point] + (unit ? " " + unit : "");
  return <>
    <div className="ar-row">
      {data.series.length > 1 && <label>Series <select aria-label="Series" value={series} onChange={e => setSeries(Number(e.target.value))}>
        {data.series.map((s, i) => <option value={i} key={i}>{s.name}</option>)}
      </select></label>}
      <label>Chart <select aria-label="Chart" value={line ? "line" : "bar"} onChange={e => setLine(e.target.value === "line")}>
        <option value="bar">Bars</option><option value="line">Line</option>
      </select></label>
    </div>
    <h4>{name}{unit && <small> · {unit}</small>}</h4>
    <Metrics items={[["Minimum", min], ["Mean", Number(mean.toPrecision(6))], ["Maximum", max]]} />
    <div className="sr-plot">
      <svg viewBox="0 0 400 144" aria-hidden="true">
        <path d={"M0 " + zero + "h400"} stroke="var(--o-line-strong)" />
        {line && <polyline points={values.map((n, i) => x(i) + "," + y(n)).join(" ")}
          fill="none" stroke="currentColor" strokeWidth="2.5" />}
        {values.map((n, i) => <g key={i} fill={point === i ? "var(--o-ink)" : "currentColor"}>
          {line ? <circle cx={x(i)} cy={y(n)} r={Math.min(step / 3, point === i ? 5 : 3)} />
            : <rect x={x(i) - width / 2} width={width} y={Math.min(y(n), zero)} height={Math.abs(y(n) - zero)} />}
          <rect x={i * step} width={step} height={144} fill="transparent" onPointerEnter={() => setPoint(i)} />
        </g>)}
      </svg>
      <div><span>{labels[0]}</span><span>{labels.at(-1)}</span></div>
      <input type="range" aria-label="Explore values" min="0" max={values.length - 1} value={point} aria-valuetext={reading}
        onChange={e => setPoint(e.target.valueAsNumber)} />
      <output>{reading}</output>
    </div>
    <table aria-label="Source values">
      <thead><tr><th scope="col">Label</th><th scope="col">Value{unit && " · " + unit}</th></tr></thead>
      <tbody>{values.map((n, i) => <tr key={i} aria-current={point === i}>
        <th scope="row">{labels[i]}</th><td>{n}</td>
      </tr>)}</tbody>
    </table>
  </>;
}

function Workflow({ data }: { data: Args<"workflow_create"> }) {
  const { operation, minimum, rows, intervalMinutes } = data;
  // Match Studio's summarize: trim group names and retain order of first inclusion after filtering.
  const groups = new Map<string, { count: number; total: number }>();
  for (const { group, value } of rows) {
    if (minimum !== undefined && value < minimum) continue;
    const name = group.trim(), current = groups.get(name) ?? { count: 0, total: 0 };
    groups.set(name, { count: current.count + 1, total: current.total + value });
  }
  const rule = { sum: "Sum", count: "Count", average: "Average" }[operation];
  return <>
    <h4>{rule} by group{minimum !== undefined && " · values ≥ " + minimum}</h4>
    <small>Report interval · {intervalMinutes} min. Scheduling is off in review.</small>
    {groups.size ? <table aria-label="Grouped results">
      <thead><tr><th scope="col">Group</th><th scope="col">Rows</th><th scope="col">Result</th></tr></thead>
      <tbody>{Array.from(groups, ([name, { count, total }]) => <tr key={name}>
        <th scope="row">{name}</th><td>{count}</td>
        <td>{operation === "sum" ? total : operation === "average" ? total / count : count}</td>
      </tr>)}</tbody>
    </table> : <p>No values match the filter.</p>}
    <details><summary>Source rows</summary>
      <table aria-label="Embedded rows">
        <thead><tr><th scope="col">Group</th><th scope="col">Value</th><th scope="col">Included</th></tr></thead>
        <tbody>{rows.map(({ group, value }, i) => <tr key={i}>
          <th scope="row">{group}</th><td>{value}</td><td>{minimum === undefined || value >= minimum ? "Yes" : "No"}</td>
        </tr>)}</tbody>
      </table>
    </details>
  </>;
}

function Drawing({ data }: { data: Args<"cad_create"> }) {
  const [front, setFront] = useState(false);
  const { shape, width, depth, height, holes } = data;
  const rows = holes?.rows ?? 1, cols = holes?.columns ?? 1;
  const vertical = front ? height : depth;
  const scale = Math.min(400 / width, 220 / vertical);
  const w = width * scale, h = vertical * scale;
  // Each bore is centered in its cell. Rows overlap in front projection, where hidden edges are dashed.
  const diameter = (holes?.diameter ?? 0) * scale;
  return <>
    <div className="ar-row">
      <h4 className="ar-grow">{shape === "plate" ? "Plate" : "Cylinder"}</h4>
      <button type="button" title="Show width and depth" aria-pressed={!front} onClick={() => setFront(false)}>Top view</button>
      <button type="button" title="Show width and height" aria-pressed={front} onClick={() => setFront(true)}>Front view</button>
    </div>
    <svg className="sr-plan" viewBox="-220 -130 440 260" role="img" aria-label={front ? "Front view" : "Top view"}>
      <g transform={"translate(" + -w / 2 + " " + -h / 2 + ")"} stroke="currentColor" strokeWidth="1.3" fill="var(--ar-tint)">
        {!front && shape === "cylinder" ? <circle cx={w / 2} cy={h / 2} r={w / 2} /> : <rect width={w} height={h} />}
        {holes && Array.from({ length: cols * (front ? 1 : rows) }, (_, i) => {
          const x = (i % cols + .5) * w / cols, y = (Math.floor(i / cols) + .5) * h / rows;
          return front ? <path key={i} d={"M" + (x - diameter / 2) + " 0v" + h + "m" + diameter + " 0v" + -h} strokeDasharray="4 3" />
            : <circle key={i} cx={x} cy={y} r={diameter / 2} fill="var(--o-surface)" />;
        })}
      </g>
    </svg>
    <Metrics items={[["Width", width + " mm"], ["Depth", depth + " mm"], ["Height", height + " mm"]]} />
    <p>{holes ? cols * rows + " × Ø" + holes.diameter + " mm through · " + cols + " across × " + rows + " deep" : "Solid"}</p>
  </>;
}
