/** A local report workflow. Only the reader can choose a file and start a timer. No services are registered. */
import { validateInput } from "../three-d/scene.mjs";

export const workflowTool = {
  name: "workflow_create",
  description: "Create an offline HTML report workflow. Group and aggregate rows on demand or every intervalMinutes while the page stays open. The reader can link a local JSON file and download report history. Does not schedule system jobs.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["title", "rows", "operation", "intervalMinutes"],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 120 },
      operation: { type: "string", enum: ["sum", "average", "count"], maxLength: 7 },
      minimum: { type: "number", minimum: -1e12, maximum: 1e12, description: "Include values at or above this threshold." },
      intervalMinutes: { type: "integer", minimum: 1, maximum: 1440 },
      rows: { type: "array", minItems: 1, maxItems: 500, items: {
        type: "object", additionalProperties: false, required: ["group", "value"],
        properties: { group: { type: "string", minLength: 1, maxLength: 64 }, value: { type: "number", minimum: -1e12, maximum: 1e12 } },
      } },
    },
  },
  annotations: { destructiveHint: false, openWorldHint: false },
};

/** This same deterministic transform runs during creation and inside the offline page. */
export function summarize({ operation, minimum }, rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) throw new Error("WORKFLOW_ROWS_INVALID");
  const groups = new Map();
  for (const row of rows) {
    if (!row || typeof row.group !== "string" || !row.group.trim() || [...row.group].length > 64 ||
        !Number.isFinite(row.value) || Math.abs(row.value) > 1e12) throw new Error("WORKFLOW_ROWS_INVALID");
    if (minimum !== undefined && row.value < minimum) continue;
    const group = row.group.trim();
    const summary = groups.get(group) ?? { group, total: 0, count: 0 };
    summary.count++;
    summary.total += row.value;
    groups.set(group, summary);
  }
  return Array.from(groups.values(), ({ group, total, count }) =>
    ({ group, count, result: operation === "sum" ? total : operation === "average" ? total / count : count }));
}

// The only executable content is this fixed program. File selections, labels and data stay in the page.
function controls(settings) {
  const get = id => document.getElementById(id);
  const history = [];
  let source, timer, running = false, next;
  const minutes = settings.intervalMinutes;
  get("title").textContent = document.title = settings.title;
  get("rule").textContent = settings.operation + " by group" +
    (settings.minimum === undefined ? "" : "  ·  values ≥ " + settings.minimum);
  get("interval").textContent = "Every " + minutes + (minutes === 1 ? " minute" : " minutes") + " while this page is open";
  const setStatus = message => { get("status").textContent = message; };
  function stop() {
    clearInterval(timer);
    timer = undefined;
    get("toggle").textContent = "Start schedule";
    get("toggle").setAttribute("aria-pressed", "false");
  }
  async function refresh() {
    if (running) return;
    running = true;
    get("run").disabled = get("choose").disabled = true;
    try {
      let rows = settings.rows;
      if (source) {
        const file = await source.getFile();
        if (file.size > 512 * 1024) throw new Error();
        rows = JSON.parse(await file.text());
      }
      const results = summarize(settings, rows);
      const now = new Date();
      const entry = { at: now.toISOString(), source: source ? source.name : "Embedded rows", results };
      history.unshift(entry);
      if (history.length > 32) history.pop();
      get("runs").textContent = history.length + " saved in this tab";
      get("source").textContent = entry.source;
      const fragment = document.createDocumentFragment();
      for (const values of results) {
        const tr = document.createElement("tr");
        for (const value of [values.group, values.count, values.result.toLocaleString(undefined, { maximumFractionDigits: 6 })]) {
          const cell = document.createElement("td");
          cell.textContent = value;
          tr.append(cell);
        }
        fragment.append(tr);
      }
      get("results").replaceChildren(fragment);
      get("empty").hidden = results.length > 0;
      if (timer) next = Date.now() + minutes * 60000;
      setStatus("Updated " + now.toLocaleTimeString() + (timer ? " · Next run at " + new Date(next).toLocaleTimeString() : ""));
    } catch {
      stop();
      setStatus("Stopped. The last successful report is still shown. Choose a valid JSON file with up to 500 rows (512 KiB).");
    } finally {
      get("run").disabled = get("choose").disabled = false;
      running = false;
    }
  }
  get("run").onclick = refresh;
  get("toggle").onclick = () => {
    if (timer) { stop(); setStatus("Schedule paused"); return; }
    next = Date.now() + minutes * 60000;
    timer = setInterval(() => { if (Date.now() >= next) void refresh(); }, 1000);
    get("toggle").setAttribute("aria-pressed", "true");
    get("toggle").textContent = "Pause schedule";
    setStatus("Next run at " + new Date(next).toLocaleTimeString());
  };
  get("choose").hidden = !window.showOpenFilePicker;
  get("choose").onclick = async () => {
    stop();
    setStatus("Schedule paused");
    try {
      const [file] = await window.showOpenFilePicker({ types: [{ description: "Report data", accept: { "application/json": [".json"] } }] });
      source = file;
      await refresh();
    } catch { setStatus("No file connected. Schedule paused."); }
  };
  get("save").onclick = () => {
    const a = document.createElement("a");
    const url = URL.createObjectURL(new Blob([JSON.stringify(history, null, 2)], { type: "application/json" }));
    a.download = "reports.json";
    a.href = url;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  get("print").onclick = () => window.print();
  void refresh();
}

export function renderWorkflow(args) {
  validateInput(workflowTool.inputSchema, args);
  const groups = summarize(args, args.rows).length;
  const data = JSON.stringify(args).replaceAll("<", "\\u003c");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Local report</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f4ef;color:#18352d;font:16px/1.5 system-ui,sans-serif}main{max-width:920px;padding:clamp(20px,6vw,64px) 6%;margin:auto;overflow-wrap:anywhere}
header,footer,nav{display:flex;align-items:center;flex-wrap:wrap;gap:10px 16px}header,footer{justify-content:space-between;font-size:14px}header{padding-bottom:16px;border-bottom:1px solid #bac8c0}
h1{font:normal clamp(36px,6vw,64px)/1.1 Georgia,serif;letter-spacing:-.025em;margin:32px 0 12px}b{font-size:13px;letter-spacing:.12em;color:#136248}
p{color:#39594e;margin:0 0 20px}nav{margin:28px 0 12px}button{padding:11px 15px;border:1px solid #9cb5a9;color:inherit;background:white;border-radius:9px;font:600 15px system-ui;cursor:pointer}
button:hover{border-color:#136248}button:first-child,button[aria-pressed=true]{background:#10583f;color:white}button:focus-visible{outline:3px solid #176bc1;outline-offset:3px}
table{width:100%;border-collapse:collapse;background:white;margin:22px 0 12px;font-variant-numeric:tabular-nums}td,th{text-align:right;padding:12px;border-bottom:1px solid #dce4de}th{background:#dbe9e0}td:first-child,th:first-child{text-align:left}
small{display:block;margin:26px 0;color:#466156}code{white-space:normal}@media print{nav,small{display:none}}@media(max-width:500px){td,th{padding:8px}}
</style><main><header><b>LOCAL REPORT</b><span id="source"></span></header><h1 id="title"></h1><p id="rule"></p>
<nav><button id="run">Run now</button><button id="toggle" aria-pressed="false">Start schedule</button><button id="choose" hidden>Connect JSON file</button></nav>
<div id="interval"></div><div id="status" role="status"></div>
<table><thead><tr><th>Group</th><th>Rows</th><th>Result</th></tr></thead><tbody id="results"></tbody></table>
<p id="empty" hidden>No values match the filter.</p>
<footer><span id="runs"></span><nav><button id="save">Save history</button><button id="print">Print</button></nav></footer>
<small>The last 32 reports stay in this tab until you close or refresh it. A sleeping device or inactive tab can delay a run.
On supported browsers, connect a JSON file to reread its rows each time, for example <code>[{"group":"Books","value":4}]</code>.</small>
</main><script>${summarize.toString()}\n(${controls.toString()})(${data})</script></html>`;
  return { title: args.title, files: { "index.html": html }, summary: groups + " groups. Open the report to start scheduling." };
}
