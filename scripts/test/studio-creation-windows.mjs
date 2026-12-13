/** Verify all six tools through the packaged Studio MCP and Orchestra's authenticated discovery and call path. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { withCreativeFixture } from "./creative-fixture.mjs";
import { verifyStudioReview } from "./studio-review-fixture.mjs";

const sections = [
  { heading: "Read the route", body: "Frostlight Post carries letters from the station to three cabins. Each sled holds four letters.",
    steps: ["Count the twelve letters.", "Group them into sets of four.", "Match one full sled to each cabin."] },
  { heading: "Verify your count", body: "Three sleds carry four letters each. Multiplying 3 × 4 brings us back to all twelve letters." },
];
const cases = {
  lesson_create: { title: "How many sleds?", sections, questions: [
    { prompt: "How many sleds can carry 12 letters?", options: ["2", "3", "4"], answer: 1, explanation: "Each sled carries four, so divide twelve by four." },
  ] },
  document_create: { title: "The winter route", subtitle: "A field guide for Frostlight Post", theme: "forest", sections, pdf: true },
  presentation_create: { title: "A morning at Frostlight Post", theme: "ember", slides: sections.map(({ heading, body }) => ({ heading, body })) },
  dashboard_create: { title: "Letter deliveries", labels: ["Station", "Grove", "Ridge"], series: [
    { name: "Morning", values: [2, 5, 7] }, { name: "Evening", values: [6, 3, 2] },
  ] },
  workflow_create: { title: "Frostlight Post · Route report", rows: [
    { group: "Station", value: 2 }, { group: "Station", value: 6 }, { group: "Ridge", value: 7 },
  ], intervalMinutes: 5, operation: "sum" },
  cad_create: { title: "Sled rack mounting plate", shape: "plate", width: 90, depth: 42, height: 5, holes: { diameter: 4, rows: 2, columns: 3 } },
};

test("FR-TOOL-001: Studio delivers six offline exports and its workflow schedules only while open", async t => {
  await withCreativeFixture(async ({ mcp, run, output, stages }) => {
    const { builtinComponents } = await mcp("connections");
    const [{ component, connectionId }] = builtinComponents;
    assert.equal(component, "studio-creation");
    const list = await mcp("tools", { component, connectionId });
    assert.ok(list.guidance.includes("studio_get"));
    const call = (name, args) => mcp("call", { name, component, connectionId, revision: list.revision, arguments: args });
    const pages = [], receipts = [];
    for (const [tool, args] of Object.entries(cases)) {
      const receipt = await call(tool, args);
      assert.equal(receipt.state, "completed");
      assert.equal(receipt.title, args.title);
      receipts.push(receipt);
      assert.ok(stages.includes("liveMcp." + tool));
      for (const { path, sha256 } of receipt.files) {
        assert.match(path, /^output\/studio\/[0-9a-f-]{36}\//u);
        const file = join(run, "task", path);
        const bytes = await readFile(file);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
        if (file.endsWith(".json")) assert.deepEqual(JSON.parse(bytes), { tool, arguments: args });
        if (file.endsWith(".pdf")) assert.equal(bytes.toString("ascii", 0, 5), "%PDF-");
        if (file.endsWith(".html") || file.endsWith(".svg")) pages.push({ file, tool });
      }
    }
    assert.equal((await call("studio_get", {})).recent.length, 6);
    assert.equal(pages.length, 6);
    const runtime = resolve(import.meta.dirname, "../../app/src-tauri/resources/agent-runtime");
    const { chromium } = createRequire(import.meta.url)(join(runtime, "node_modules/playwright-core"));
    const lock = JSON.parse(await readFile(join(runtime, "browser-runtime/browser-runtime.lock.json"), "utf8"));
    const browser = await chromium.launch({ executablePath: join(runtime, "browser-runtime", lock.browser.executable), headless: true });
    try {
      const page = await browser.newPage({ offline: true, serviceWorkers: "block", viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => { if (/^https?:/u.test(request.url())) errors.push("network"); });
      await page.clock.install();
      for (const { file, tool } of pages) {
        await page.goto(pathToFileURL(file).href);
        assert.equal(await page.evaluate(() => document.querySelector("parsererror") === null), true);
        if (tool === "workflow_create") {
          assert.equal(await page.locator("#runs").innerText(), "1 saved in this tab");
          assert.equal(await page.locator("#results tr").first().innerText(), "Station\t2\t8");
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          await page.getByRole("button", { name: "Start schedule" }).click();
          await page.clock.fastForward(301000);
          assert.equal(await page.locator("#runs").innerText(), "2 saved in this tab");
          await page.getByRole("button", { name: "Pause schedule" }).click();
          await page.clock.fastForward(301000);
          assert.equal(await page.locator("#runs").innerText(), "2 saved in this tab");
          await page.getByRole("button", { name: "Run now" }).click();
          assert.equal(await page.locator("#runs").innerText(), "3 saved in this tab");
        }
      }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
    await t.test("Studio revisions keep the exact approved recipe and feedback across Task handoffs", () =>
      verifyStudioReview({ run, output, receipts, call }));
  }, ["bundled:studio-creation"]);
});
