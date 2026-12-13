/** Publication recipe and offline export contracts. No installed browser or access to an actual project is required. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  publicationTools, renderPublication, validatePublication,
} from "../../integrations/acp/browser-runtime/launchers/studio/publications.mjs";

const section = { heading: "Crystals", body: "One.\n\nTwo.", steps: ["Fold", "Cut"] };
const question = { prompt: "Which?", options: ["Ice", "Water"], answer: 0, explanation: "Ice is solid." };
const slide = { heading: "Snow", body: "See the flakes.", notes: "Wait for an answer." };
const recipes = {
  lesson_create: { title: "Weather", sections: [section], questions: [question] },
  document_create: { title: "Guide", sections: [section, { heading: "Lake", body: "Frozen." }] },
  presentation_create: { title: "Winter", slides: [slide] },
  dashboard_create: { title: "Frost", labels: ["Morning", "Afternoon"], series: [{ name: "Air", values: [-6, 0] }] },
};
const html = async (name, args) => (await renderPublication(name, args)).files["index.html"];

test("discover, reproduce and print each publication with no external dependencies in the page", async () => {
  assert.deepEqual(publicationTools.map(t => t.name), Object.keys(recipes));
  for (const { name, inputSchema } of publicationTools) {
    assert.equal(inputSchema.additionalProperties, false);
    const recipe = recipes[name];
    const { files, title, summary } = await renderPublication(name, recipe);
    assert.equal(title, recipe.title);
    assert.ok(summary.length);
    assert.deepEqual(Object.keys(files), ["index.html"]);
    const page = files["index.html"];
    assert.equal(page, await html(name, JSON.parse(JSON.stringify(recipe))));
    assert.match(page, /@media print/u);
    assert.match(page, /default-src 'none'; base-uri 'none'; form-action 'none'/u);
    assert.doesNotMatch(page, /(?:src|action)=|https?:|@import|url\(|innerHTML|eval\(/iu);
    for (const [, type, code] of page.matchAll(/<(script|style)>([\s\S]+?)<\/\1>/gu)) {
      const hash = createHash("sha256").update(code).digest("base64");
      assert.ok(page.includes(type + "-src 'sha256-" + hash + "'"));
    }
    assert.equal(page.includes("<script>"), name !== "document_create");
  }
  assert.match(await html("document_create", recipes.document_create), /href="#section-1"/u);
  assert.match(await html("lesson_create", recipes.lesson_create), /Answer key/u);
  assert.match(await html("presentation_create", recipes.presentation_create), /Speaker notes/u);
  assert.match(await html("dashboard_create", recipes.dashboard_create), /Source values/u);
});

test("markup and script delimiters remain literal content, including inside questions, options and chart labels", async () => {
  const hostile = `'"><svg onload="alert(1)"></svg></title></script><script>alert(2)</script>&`;
  for (const [name, recipe] of Object.entries(recipes)) {
    const args = { ...recipe, title: hostile, subtitle: hostile };
    if (args.sections) args.sections = [{ heading: hostile, body: hostile, steps: [hostile] }];
    if (args.questions) args.questions = [{ prompt: hostile, explanation: hostile, answer: 0, options: [hostile, "B"] }];
    if (args.slides) args.slides = [{ heading: hostile, body: hostile, notes: hostile }];
    if (args.labels) {
      args.labels = ["</option><script>bad()</script>", "B"];
      args.series = [{ name: "</option><script>bad()</script>", values: [0, 0] }];
      args.unit = "<svg onload=x>";
    }
    const page = await html(name, args);
    assert.doesNotMatch(page, /<svg onload|<script>(?:bad|alert)|NaN|Infinity/u);
    assert.ok(page.includes("&lt;script&gt;alert(2)&lt;/script&gt;&amp;"));
    assert.equal(page.split("<script>").length - 1, name === "document_create" ? 0 : 1);
  }
});

test("refuse malformed, ambiguous and oversized recipes before rendering", () => {
  function invalid(name, changes) {
    assert.throws(() => validatePublication(name, { ...recipes[name], ...changes }), /^Error: PUBLICATION_INVALID$/u);
  }
  invalid("unknown", {});
  for (const name of Object.keys(recipes)) {
    for (const change of [{ title: " " }, { title: "abc\0" }, { title: "\ud800" }, { title: "\u202ename" }, { theme: "red" }, { pdf: "true" },
      { title: "😀".repeat(141) }, { url: "external" }, { constructor: {} }, JSON.parse('{"__proto__":{}}')]) invalid(name, change);
  }
  for (const changes of [{ options: ["x", " x "] }, { answer: -1 }, { answer: 2 }, { answer: 0.5 }, { prompt: "" }]) {
    invalid("lesson_create", { questions: [{ ...question, ...changes }] });
  }
  invalid("document_create", { sections: [] });
  invalid("document_create", { sections: [{ ...section, script: "no" }] });
  invalid("document_create", { sections: Array(10).fill({ ...section, body: "a".repeat(12000) }) });
  invalid("presentation_create", { slides: [{ ...slide, body: "x".repeat(341) }] });
  invalid("dashboard_create", { labels: ["é", "e\u0301"] });
  invalid("dashboard_create", { series: Array(2).fill({ name: "air", values: [1, 2] }) });
  for (const values of [[0, NaN], [0, Infinity], [0, "1"], [0, 1e13], [1, 2, 3]]) {
    invalid("dashboard_create", { series: [{ name: "air", values }] });
  }
});

test("preserve cancellation and never silently omit a requested PDF", async () => {
  const recipe = { ...recipes.document_create, pdf: true };
  await assert.rejects(renderPublication("document_create", recipe), /PUBLICATION_BROWSER_UNAVAILABLE/u);
  const reason = new Error("stop");
  await assert.rejects(renderPublication("document_create", recipe, { signal: AbortSignal.abort(reason) }), err => err === reason);
});
