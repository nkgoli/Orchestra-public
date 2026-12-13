/** Test Studio's file boundary, repeatability, aggregation and printable topology without a browser. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseStudioRecipe, STUDIO_RECIPE_BYTES, studioFiles, studioRecipeForFile } from "../../schemas/wire/studio-recipe.mjs";
import { createStudioTools, studioTools } from "../../integrations/acp/browser-runtime/launchers/studio/tools.mjs";
import { renderCad } from "../../integrations/acp/browser-runtime/launchers/studio/cad.mjs";
import { renderWorkflow, summarize } from "../../integrations/acp/browser-runtime/launchers/studio/workflow.mjs";

const plate = { title: "Mount", shape: "plate", width: 72, depth: 32, height: 6, holes: { columns: 3, rows: 2, diameter: 6 } };
const flow = { title: "Quarterly update", rows: [{ group: "North", value: 4 }, { group: "North", value: 8 }, { group: "West", value: -3 }],
  intervalMinutes: 15, operation: "average" };

test("Studio requires a local writable Output, rejects scripts and never accepts a path", async () => {
  const readOnly = createStudioTools({});
  assert.equal(studioTools.length, 7);
  for (const { name } of studioTools.filter(t => t.name !== "studio_get"))
    assert.equal((await readOnly(name, {})).code, "STUDIO_TASK_OUTPUT_REQUIRED");
  const call = createStudioTools({ outputRoot: tmpdir() });
  for (const [name, args] of [["cad_create", { ...plate, path: "../bad" }], ["workflow_create", { ...flow, script: "example" }],
    ["unknown", {}], ["document_create", { title: "Short", sections: [] }], ["studio_get", { path: "." }]])
    assert.equal((await call(name, args)).code, "STUDIO_INPUT_INVALID");
  assert.equal((await call("cad_create", { ...plate, width: 4 })).code, "CAD_DIMENSIONS_INVALID");
  assert.equal((await call("workflow_create", flow, AbortSignal.abort())).code, "STUDIO_CANCELLED");
  assert.deepEqual((await call("studio_get")).recent, []);
});

test("All files and the editable recipe publish together with stable receipt and exact checksums", async t => {
  const root = await mkdtemp(join(tmpdir(), "studio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = createStudioTools({ outputRoot: root });
  const first = run("cad_create", plate);
  const same = run("cad_create", plate);
  assert.equal((await run("workflow_create", flow)).code, "STUDIO_BUSY");
  const receipt = await first;
  assert.equal(receipt.state, "completed");
  assert.deepEqual(await same, receipt);
  assert.deepEqual(await run("cad_create", plate), receipt);
  assert.equal((await readdir(join(root, "studio"))).length, 1);
  assert.equal(receipt.files.length, 3);
  for (const file of receipt.files) {
    assert.match(file.path, /^output\/studio\/[a-f0-9-]{36}\/(?:model.stl|drawing.svg|recipe.json)$/u);
    const bytes = await readFile(join(root, file.path.slice(7)));
    assert.equal(bytes.length, file.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    if (file.path.endsWith(".json")) assert.deepEqual(JSON.parse(bytes), { tool: "cad_create", arguments: plate });
  }
  assert.deepEqual((await run("studio_get")).recent, [receipt]);
  const other = await mkdtemp(join(tmpdir(), "studio-denied-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  await writeFile(join(other, "studio"), "preserve");
  assert.equal((await createStudioTools({ outputRoot: other })("cad_create", plate)).code, "STUDIO_SAVE_FAILED");
  assert.equal(await readFile(join(other, "studio"), "utf8"), "preserve");
});

test("Scheduled summaries filter first and isolate labels from markup", () => {
  assert.deepEqual(summarize(flow, flow.rows), [{ group: "North", count: 2, result: 6 }, { group: "West", count: 1, result: -3 }]);
  assert.deepEqual(summarize({ minimum: 5, operation: "sum" }, flow.rows), [{ group: "North", count: 1, result: 8 }]);
  assert.deepEqual(summarize({ minimum: 5, operation: "count" }, flow.rows), [{ group: "North", count: 1, result: 1 }]);
  assert.throws(() => summarize(flow, [{ group: "", value: 4 }]), /ROWS_INVALID/);
  const html = renderWorkflow({ ...flow, title: "</script><b>hello</b>" }).files["index.html"];
  assert.equal(html.split("</script>").length, 2);
  assert.ok(!html.includes("<b>hello</b>"));
});

// Every edge must occur twice with opposite orientation. The signed volume detects inverted shells.
function verifyStl(bytes) {
  const count = bytes.readUInt32LE(80), edges = new Set();
  let volume = 0;
  assert.equal(bytes.length, 84 + count * 50);
  for (let i = 0; i < count; i++) {
    const points = Array.from({ length: 3 }, (_, p) => Array.from({ length: 3 },
      (_, j) => bytes.readFloatLE(96 + i * 50 + p * 12 + j * 4)));
    for (let p = 0; p < 3; p++) {
      const a = points[p], b = points[(p + 1) % 3];
      const edge = a + "/" + b;
      assert.ok(!edges.has(edge));
      if (!edges.delete(b + "/" + a)) edges.add(edge);
    }
    const [[a, b, c], [d, e, f], [g, h, k]] = points;
    volume += (a * (e*k - f*h) + b * (f*g - d*k) + c * (d*h - e*g)) / 6;
  }
  assert.equal(edges.size, 0);
  return volume;
}

test("Printable mesh has closed outward faces, consistent units and real holes", () => {
  for (const [args, volume] of [
    [plate, (72 * 32 - 6 * Math.PI * 9) * 6],
    [{ ...plate, holes: undefined }, 72 * 32 * 6],
    [{ ...plate, width: 32, shape: "cylinder", holes: { diameter: 8 } }, 6 * Math.PI * (16**2 - 4**2)],
    [{ ...plate, width: 500, depth: 4, holes: { diameter: 2 } }, (500 * 4 - Math.PI) * 6],
  ]) {
    const { files } = renderCad(JSON.parse(JSON.stringify({ ...args, title: "a<b & c" })));
    assert.ok(files["drawing.svg"].includes("a&lt;b &amp; c"));
    const measured = verifyStl(files["model.stl"]);
    assert.ok(Math.abs(measured - volume) < volume * 0.002);
  }
});

test("UI-160 Studio review accepts only bounded recipes and exact export paths", () => {
  const folder = "studio/01234567-89ab-4cde-8fab-0123456789ab/";
  const path = folder + "recipe.json";
  for (const name of ["recipe.json", "index.html", "dashboard.pdf", "drawing.svg", "model.stl"])
    assert.equal(studioRecipeForFile(folder + name), path);
  for (const other of [path + "\n", path + ".old", folder + "media.mp4", "recipe.json", "other/" + path, folder + "../recipe.json"])
    assert.equal(studioRecipeForFile(other), undefined);
  const parse = (tool, args) => parseStudioRecipe(Buffer.from(JSON.stringify({ tool, arguments: args })));
  const lesson = { title: "Halves", sections: [{ heading: "Try it", body: "Share\n\nequally." }],
    questions: [{ prompt: "Half of two?", options: ["1", "2"], answer: 0, explanation: "A pair makes two." }], pdf: true };
  assert.deepEqual(studioFiles(parse("lesson_create", lesson)), ["index.html", "lesson.pdf"]);
  assert.deepEqual(studioFiles(parse("workflow_create", flow)), ["index.html"]);
  assert.deepEqual(studioFiles(parse("cad_create", plate)), ["model.stl", "drawing.svg"]);
  const dashboard = { title: "Count", labels: ["One", "Two"], series: [{ name: "Total", values: [1, 2] }] };
  assert.deepEqual(parse("dashboard_create", dashboard).arguments, dashboard);
  for (const [tool, args] of [
    ["studio_get", {}], ["workflow_create", { ...flow, script: "untrusted" }],
    ["workflow_create", { ...flow, title: "Two\nlines" }], ["lesson_create", { ...lesson, title: " " }],
    ["lesson_create", { ...lesson, subtitle: "\u202e" }], ["lesson_create", { ...lesson, questions: [{ ...lesson.questions[0], answer: 2 }] }],
    ["lesson_create", { ...lesson, questions: [{ ...lesson.questions[0], options: ["é", " e\u0301"] }] }],
    ["cad_create", { ...plate, shape: "cylinder" }], ["cad_create", { ...plate, holes: { columns: 3, rows: 2, diameter: 16 } }],
    ["dashboard_create", { ...dashboard, labels: ["One", "Two", "Three"] }],
    ["dashboard_create", { ...dashboard, labels: ["One", " One "] }],
  ]) assert.throws(() => parse(tool, args), /STUDIO_RECIPE_INVALID/u);
  for (const bytes of [new Uint8Array(), Buffer.from([255]), Buffer.from("{"), Buffer.alloc(STUDIO_RECIPE_BYTES + 1)])
    assert.throws(() => parseStudioRecipe(bytes), /STUDIO_RECIPE_INVALID/u);
});
