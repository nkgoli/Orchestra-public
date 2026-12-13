/** Describe and validate four offline publications. Only the Studio host writes returned files to Task Output. */
import { publicationHtml } from "./publications/layout.mjs";

const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const list = (items, minItems, maxItems) => ({ type: "array", items, minItems, maxItems });
const record = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const common = {
  title: text(140), subtitle: text(260),
  theme: { type: "string", enum: ["indigo", "forest", "ember"] },
  pdf: { type: "boolean", description: "Also print a PDF with local Chromium. The HTML always works offline." },
};
const section = record({
  heading: text(160), body: { ...text(12000), description: "Plain text. Separate paragraphs with a blank line." },
  steps: list(text(300), 1, 10),
}, ["heading", "body"]);
const question = record({
  prompt: text(400), options: { ...list(text(180), 2, 6), uniqueItems: true },
  answer: { type: "integer", minimum: 0, maximum: 5, description: "Zero-based index into this question's options." },
  explanation: text(800),
}, ["prompt", "options", "answer", "explanation"]);
const slide = record({
  heading: text(80), body: text(340),
  notes: { ...text(1200), description: "Speaker notes are included in the HTML but excluded from the PDF." },
}, ["heading", "body"]);
const series = record({
  name: text(60),
  values: { ...list({ type: "number", minimum: -1e12, maximum: 1e12 }, 2, 80), description: "One number per label, in the same order." },
}, ["name", "values"]);

function tool(name, description, properties, required) {
  return { name, description, inputSchema: record({ ...common, ...properties }, ["title", ...required]),
    annotations: { destructiveHint: false, openWorldHint: false } };
}

/** Closed schemas keep the content vocabulary separate from markup and the private renderer configuration. */
export const publicationTools = [
  tool("lesson_create", "Build an offline lesson with animated step reveals and a scored practice quiz. Each answer is a zero-based option index. A printable answer key is included.",
    { sections: list(section, 1, 24), questions: list(question, 1, 32) }, ["sections", "questions"]),
  tool("document_create", "Write a print-ready study guide, report or book with a cover, linked contents and chapters. Set pdf to true for an A4 copy.",
    { sections: list(section, 1, 80) }, ["sections"]),
  tool("presentation_create", "Create an offline slide deck with arrow key navigation and optional speaker notes. Set pdf to true for 16:9 slides without notes.",
    { slides: list(slide, 1, 60) }, ["slides"]),
  tool("dashboard_create", "Visualize numeric data as interactive bars and lines with summary statistics and a data table. Use unique labels and series names.",
    { labels: { ...list(text(48), 2, 80), uniqueItems: true }, series: list(series, 1, 6), unit: text(16), chart: { type: "string", enum: ["bar", "line"] } },
    ["labels", "series"]),
];

function invalid() {
  throw new Error("PUBLICATION_INVALID");
}

// This is the complete subset used by the schemas above. Do not trust the client to have run its own validation.
function check(value, schema) {
  if (schema.enum) {
    if (!schema.enum.includes(value)) invalid();
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
    for (const property of schema.required) if (!Object.hasOwn(value, property)) invalid();
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) invalid();
      check(value[key], schema.properties[key]);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
    for (const item of value) check(item, schema.items);
  } else if (schema.type === "string") {
    if (typeof value !== "string" || !value.trim() || [...value].length > schema.maxLength ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(value)) invalid();
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") invalid();
  } else if (schema.type === "number" || schema.type === "integer") {
    if (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum ||
        (schema.type === "integer" && !Number.isInteger(value))) invalid();
  } else invalid();
}

function distinct(items) {
  if (new Set(items.map(item => item.trim().normalize("NFC"))).size !== items.length) invalid();
}

/** Check the complete recipe, including cross-field constraints, without launching a browser or writing any files. */
export function validatePublication(name, args) {
  const tool = publicationTools.find(t => t.name === name);
  if (!tool) invalid();
  check(args, tool.inputSchema);
  if (Buffer.byteLength(JSON.stringify(args)) > 112 * 1024) invalid();
  if (name === "lesson_create") {
    for (const q of args.questions) {
      distinct(q.options);
      if (q.answer >= q.options.length) invalid();
    }
  }
  if (name === "dashboard_create") {
    distinct(args.labels);
    distinct(args.series.map(item => item.name));
    if (args.series.some(item => item.values.length !== args.labels.length)) invalid();
  }
  return args;
}

/** Render a self-contained interactive page. An optional PDF uses only the supplied private browser and respects cancellation. */
export async function renderPublication(name, args, context = {}) {
  context.signal?.throwIfAborted();
  validatePublication(name, args);
  const kind = name.slice(0, -"_create".length);
  const html = publicationHtml(kind, args);
  const files = { "index.html": html };
  if (args.pdf) {
    const { printPublication } = await import("./publications/print.mjs");
    files[kind + ".pdf"] = await printPublication(html, context);
  }
  context.signal?.throwIfAborted();
  const count = (items, label) => items.length + " " + label + (items.length === 1 ? "" : "s");
  const summary = {
    lesson: () => count(args.sections, "section") + " and " + count(args.questions, "practice question"),
    document: () => count(args.sections, "chapter") + " with linked contents",
    presentation: () => count(args.slides, "slide") + " plus a cover",
    dashboard: () => args.series.length + " series across " + args.labels.length + " labels",
  }[kind]();
  return { title: args.title, files, summary };
}
