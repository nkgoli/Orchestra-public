/** Build offline chart geometry from bounded values. Exact data stays available as text even with scripting disabled. */

const number = value => value.toLocaleString("en-US", { maximumSignificantDigits: 17 });
const compact = value => Math.abs(value) < 0.001 && value !== 0 ? value.toExponential(2)
  : value.toLocaleString("en-US", { maximumSignificantDigits: 4, notation: "compact" });

function graph(values) {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const range = max - min || 1;
  const width = 700 / values.length;
  const x = i => (i + 0.5) * width;
  const y = value => 246 - ((value - min) / range) * 220;
  const zero = y(0);
  const levels = Array.from(new Set([max, 0, min]));
  const ticks = levels.map(value => `<line x1="0" x2="700" y1="${y(value)}" y2="${y(value)}" class="${value === 0 ? "zero" : "guide"}"/>`);
  // Keep zero legible even when an extreme value falls at nearly the same height.
  const axis = levels.filter(value => value === 0 || Math.abs(y(value) - zero) > 31).map(value =>
    `<text x="-12" y="${y(value)}" text-anchor="end" dominant-baseline="middle">${compact(value)}</text>`);
  const bars = values.map((v, i) => {
    const size = Math.min(94, width * 0.74);
    return `<rect x="${x(i) - size / 2}" y="${Math.min(y(v), zero)}" width="${size}" height="${Math.abs(y(v) - zero)}" rx="${Math.min(size / 6, 7)}"/>`;
  });
  const path = values.map((v, i) => x(i) + "," + y(v)).join(" ");
  const dots = values.map((v, i) => `<circle cx="${x(i)}" cy="${y(v)}" r="${Math.min(width / 4, 5)}"/>`);
  // Transparent hit regions span the full height even for zero and negative values.
  const regions = values.map((v, i) => `<g class="point"><rect x="${width * i}" y="0" width="${width}" height="268"/>
    <circle cx="${x(i)}" cy="${y(v)}" r="6"/></g>`);
  return `<svg viewBox="-120 0 820 268" aria-hidden="true" class="chart">
    ${ticks.join("")}<g class="axis">${axis.join("")}</g><g class="bars">${bars.join("")}</g>
    <g class="lines"><polyline points="${path}"/>${dots.join("")}</g>${regions.join("")}</svg>`;
}

/** Render a series selector, interactive plot and complete values table for each series. All authored text uses the emitter's escaper. */
export function chartLayout(args, escape) {
  const labels = args.labels.map(escape);
  const unit = args.unit ? " " + escape(args.unit) : "";
  const caption = labels.length <= 8 && args.labels.every(text => text.length <= 6)
    ? `<figcaption class="all-labels">${labels.map(label => `<span>${label}</span>`).join("")}</figcaption>`
    : `<figcaption><span>${labels[0]}</span><span>${labels.at(-1)}</span></figcaption>`;
  const chart = args.chart ?? "bar";
  const options = args.series.map((item, i) => `<option value="${i}">${escape(item.name)}</option>`);
  const toolbar = `<div class="toolbar" hidden>
    ${options.length > 1 ? `<label>Series <select id="series">${options.join("")}</select></label>` : ""}
    <label>Chart <select id="chart"><option value="bar">Bars</option><option value="line"${chart === "line" ? " selected" : ""}>Line</option></select></label>
  </div>`;
  return toolbar + args.series.map(({ name, values }, i) => {
    const minimum = Math.min(...values);
    const maximum = Math.max(...values);
    const mean = values.reduce((sum, n) => sum + n, 0) / values.length;
    const metrics = [["Minimum", minimum], ["Mean", mean], ["Maximum", maximum]];
    const stats = metrics.map(([term, value]) => `<div><dt>${term}</dt><dd>${compact(value)}<small>${unit}</small></dd></div>`);
    const rows = values.map((value, j) => `<tr><th scope="row">${labels[j]}</th><td>${number(value)}${unit}</td></tr>`);
    return `<section class="series" aria-labelledby="series-${i}" data-chart="${chart}">
      <h2 id="series-${i}">${escape(name)}</h2><dl>${stats.join("")}</dl>
      <figure>${graph(values)}${caption}
        <div class="inspect" hidden>
          <label for="sample-${i}">Explore values</label>
          <input id="sample-${i}" type="range" min="0" max="${values.length - 1}" step="1" value="${values.length - 1}">
          <output for="sample-${i}"></output>
        </div>
      </figure>
      <table><caption>Source values</caption><thead><tr><th scope="col">Label</th><th scope="col">Value</th></tr></thead>
      <tbody>${rows.join("")}</tbody></table></section>`;
  }).join("");
}

/** Attach local chart controls. The accessible slider and pointer share the same readout from the visible table. */
export function chartControls() {
  const panels = document.querySelectorAll(".series");
  const series = document.getElementById("series");
  const chart = document.getElementById("chart");
  function choose() {
    panels.forEach((panel, i) => {
      panel.hidden = i !== Number(series?.value ?? 0);
      panel.dataset.chart = chart.value;
    });
  }
  series?.addEventListener("change", choose);
  chart.addEventListener("change", choose);
  document.querySelector(".toolbar").hidden = false;
  for (const panel of panels) {
    const points = panel.querySelectorAll(".point");
    const rows = panel.querySelectorAll("tbody tr");
    const input = panel.querySelector("input");
    const output = panel.querySelector("output");
    let selected = 0;
    function inspect(index) {
      points[selected].classList.remove("active");
      rows[selected].classList.remove("active");
      selected = index;
      points[index].classList.add("active");
      rows[index].classList.add("active");
      input.value = String(index);
      const [label, value] = rows[index].cells;
      output.textContent = label.textContent + " — " + value.textContent;
      input.setAttribute("aria-valuetext", output.textContent);
    }
    points.forEach((point, i) => {
      point.addEventListener("pointerenter", () => inspect(i));
      point.addEventListener("click", () => inspect(i));
    });
    input.addEventListener("input", () => inspect(input.valueAsNumber));
    panel.querySelector(".inspect").hidden = false;
    inspect(points.length - 1);
  }
  choose();
}
