/** Compose semantic publications from validated text. Only fixed code and styles receive content-security hashes. */
import { createHash } from "node:crypto";
import { appearance } from "./appearance.mjs";
import { chartLayout, chartControls } from "./charts.mjs";
import { lessonControls, slideControls } from "./controls.mjs";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = text => text.replace(/[&<>"']/gu, code => entities[code]);
const index = i => String(i + 1).padStart(2, "0");
const label = { lesson: "Learn", document: "Document", presentation: "Presentation", dashboard: "Dashboard" };
const heading = text => `<h1 class="${text.length > 68 ? "compact" : ""}">${escape(text)}</h1>`;
const subtitle = text => text ? `<p class="subtitle">${escape(text)}</p>` : "";
const digest = text => "'sha256-" + createHash("sha256").update(text).digest("base64") + "'";

// A decoration drawn entirely from fixed geometry. It is omitted from the accessibility tree.
function printMark() {
  return `<svg class="print-mark" aria-hidden="true" viewBox="0 0 320 300" fill="none">
    <g transform="translate(160,150) rotate(-30)" stroke="currentColor" stroke-width="1.5">
    ${Array.from({ length: 18 }, (_, i) => `<ellipse rx="141" ry="49" transform="rotate(${i * 10})"/>`).join("")}
    </g><circle cx="160" cy="150" r="29" fill="currentColor"/></svg>`;
}

function cover(kind, args, description) {
  const dense = args.title.length > 42 || (args.subtitle?.length ?? 0) > 120;
  return `<header class="cover${dense ? " dense" : ""}"><div class="cover-text"><p class="kicker">${label[kind]} <span>/</span> ${description}</p>
    ${heading(args.title)}${subtitle(args.subtitle)}</div>${printMark()}</header>`;
}

function chapter(section, i, lesson) {
  const steps = section.steps?.map(step => `<li>${escape(step)}</li>`).join("") ?? "";
  const id = "steps-" + i;
  return `<section class="chapter" id="section-${i}" aria-labelledby="section-heading-${i}">
    <p class="kicker">${lesson ? "Lesson" : "Chapter"} ${index(i)}</p>
    <h2 id="section-heading-${i}">${escape(section.heading)}</h2>
    ${section.body.trim().split(/\r?\n\s*\r?\n/u).map(p => `<p class="prose">${escape(p)}</p>`).join("")}
    ${steps ? `<ol class="steps" id="${id}">${steps}</ol>` : ""}
    ${steps && lesson ? `<button class="step-button" hidden aria-controls="${id}">Show the next step</button>` : ""}
  </section>`;
}

function documentLayout(args) {
  return cover("document", args, args.sections.length + (args.sections.length === 1 ? " chapter" : " chapters")) +
    `<nav class="contents" aria-label="Contents"><h2>Contents</h2><ol>${args.sections.map((s, i) =>
      `<li><a href="#section-${i}"><span class="kicker">${index(i)}</span>${escape(s.heading)}</a></li>`).join("")}</ol></nav>` +
    args.sections.map((s, i) => chapter(s, i, false)).join("");
}

function lessonLayout(args) {
  return cover("lesson", args, args.questions.length + (args.questions.length === 1 ? " practice question" : " practice questions")) +
    args.sections.map((s, i) => chapter(s, i, true)).join("") +
    `<section class="practice" aria-labelledby="practice"><h2 id="practice">Check your understanding</h2>
    <form id="quiz" autocomplete="off">
      ${args.questions.map((q, i) => `<fieldset><legend><span class="kicker">Question ${index(i)}</span>${escape(q.prompt)}</legend>
        ${q.options.map((option, j) => `<label><input type="radio" name="q${i}" value="${j}" required>
          <span>${escape(option)}</span></label>`).join("")}
        <div class="feedback" data-answer="${q.answer}" hidden><strong></strong>
        <p>${escape(q.explanation)}</p></div></fieldset>`).join("")}
      <div class="actions"><button type="submit">Check answers</button><button type="reset" hidden>Try again</button>
      <output id="score" aria-live="polite"></output></div>
    </form></section><section class="answers"><h2>Answer key</h2><ol>${args.questions.map(q =>
      `<li><b>${escape(q.options[q.answer])}</b><p>${escape(q.explanation)}</p></li>`).join("")}</ol></section>`;
}

function slideLayout(args) {
  const total = args.slides.length + 1;
  return `<div class="deck" aria-label="Slide deck" role="region">
    <section class="slide title-slide" aria-label="1 of ${total}">
      ${cover("presentation", args, total + " slides")}
    </section>
    ${args.slides.map((s, i) => `<section class="slide" aria-label="${i + 2} of ${total}">
      <article><div class="slide-meta"><span class="kicker">${escape(args.title)}</span><span>${index(i + 1)}</span></div>
      <div class="slide-copy">
        <h2 class="${s.heading.length > 42 ? "compact" : ""}">${escape(s.heading)}</h2>
        <p class="prose${s.body.length > 180 ? " compact" : ""}">${escape(s.body)}</p>
      </div></article>${s.notes ? `<details><summary>Speaker notes</summary><p class="prose">${escape(s.notes)}</p></details>` : ""}
    </section>`).join("")}
    <nav id="controls" aria-label="Slides" hidden>
      <button id="prev" aria-keyshortcuts="ArrowLeft">Previous</button>
      <span role="status" aria-live="polite" aria-atomic="true" id="position"></span>
      <button id="next" aria-keyshortcuts="ArrowRight">Next</button>
    </nav></div>`;
}

const layouts = { lesson: lessonLayout, document: documentLayout, presentation: slideLayout,
  dashboard: args => `<header class="dash-heading"><p class="kicker">Data explorer</p>${heading(args.title)}${subtitle(args.subtitle)}</header>` +
    chartLayout(args, escape) };
const scripts = { lesson: lessonControls, presentation: slideControls, dashboard: chartControls };

/** Return a portable, single-file page. Free text never enters JavaScript, CSS, HTML attributes or addresses. */
export function publicationHtml(kind, args) {
  // Browser HTML parsing normalizes Windows line endings before hashing inline code.
  const css = appearance(kind).replaceAll("\r\n", "\n");
  const js = scripts[kind] ? "(" + scripts[kind].toString().replaceAll("\r\n", "\n") + ")();" : "";
  const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; style-src ${digest(css)}; script-src ${js ? digest(js) : "'none'"}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(args.title)}</title><style>${css}</style></head>
<body class="${kind} ${args.theme ?? "indigo"}"><main>${layouts[kind](args)}</main>
${js ? `<script>${js}</script>` : ""}</body></html>`;
}
