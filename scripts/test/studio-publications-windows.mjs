/** Optional end-to-end checks against the prepared Windows browser pack. Every publication is opened from a temporary local file. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { renderPublication } from "../../integrations/acp/browser-runtime/launchers/studio/publications.mjs";

const sections = [
  { heading: "Check the thermometer", body: "The morning began below freezing.", steps: ["Read the scale", "Compare it to zero"] },
  { heading: "Compare the readings", body: "By afternoon the ice was gone." },
];
const lesson = { title: "Winter observations", theme: "forest", sections, questions: [
  { prompt: "When was it warmer?", options: ["Morning", "Afternoon"], answer: 1, explanation: "The ice had melted." },
  { prompt: "What did you use?", options: ["A thermometer", "A clock"], answer: 0, explanation: "We measured temperature." },
] };
const slides = { title: "Field notes", slides: [
  { heading: "Morning", body: "Frost on the windows", notes: "Discuss the photograph." },
  { heading: "Afternoon", body: "The sun has melted the frost." },
] };
const dashboard = { title: "Winter temperatures", theme: "ember", labels: ["Morning", "Noon", "Evening"], unit: "°C",
  series: [{ name: "Air", values: [-6, 2, 0] }, { name: "Water", values: [0, 0, 0] }] };

test("offline HTML interactions, page navigation, responsive layouts and printable tagged PDF files", async () => {
  const root = resolve(import.meta.dirname, "../..");
  const pack = join(root, "integrations/acp/browser-runtime");
  const lock = JSON.parse(await readFile(join(pack, "browser-runtime.lock.json"), "utf8"));
  const chrome = join(pack, ".prepared", lock.browser.executable);
  const playwrightCore = join(root, "app/src-tauri/resources/agent-runtime/node_modules/playwright-core");
  const { chromium } = createRequire(import.meta.url)(playwrightCore);
  const scratch = await mkdtemp(join(tmpdir(), "orchestra-publications-"));
  const errors = [];
  let browser;
  try {
    browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--disable-background-networking"] });
    const page = await browser.newPage({ offline: true, acceptDownloads: false, serviceWorkers: "block" });
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => errors.push(error.name));
    page.on("console", message => { if (message.type() === "error") errors.push(message.type()); });
    page.on("request", request => { if (!request.url().startsWith("file:")) errors.push("unexpected request"); });
    const visible = selector => page.locator(selector + ":visible").count();
    async function open(kind, args, pages) {
      const { files } = await renderPublication(kind + "_create", { ...args, pdf: true },
        { signal: AbortSignal.timeout(60000), scratch, chrome, playwrightCore });
      const bytes = files[kind + ".pdf"];
      assert.ok(Buffer.isBuffer(bytes));
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
      const pdf = bytes.toString("latin1");
      assert.match(pdf, /\/StructTreeRoot/u);
      const count = pdf.match(/\/Type\s*\/Page\b/gu)?.length;
      assert.equal(count, pages, kind + " PDF pagination");
      const path = join(scratch, kind + ".html");
      await writeFile(path, files["index.html"]);
      await page.emulateMedia({ media: "screen" });
      await page.goto(pathToFileURL(path).href);
      assert.equal(await page.title(), args.title);
      assert.equal(await page.locator("h1").innerText(), args.title);
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 800 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, kind + " layout");
      }
      assert.deepEqual(errors, []);
    }

    const title = "Weather </title><script>throw Error(1)</script>";
    await open("document", { title, sections }, 4);
    await page.locator(".contents a").last().click();
    assert.equal(new URL(page.url()).hash, "#section-1");
    await open("lesson", lesson, 3);
    assert.equal(await visible(".steps li"), 1);
    await page.locator(".step-button").click();
    assert.equal(await visible(".steps li"), 2);
    await page.locator(".step-button").click();
    await page.locator('[type="submit"]').click();
    assert.equal(await visible(".feedback"), 0);
    await page.locator('[name="q0"]').first().check();
    await page.locator('[name="q1"]').first().check();
    await page.locator('[type="submit"]').click();
    assert.equal(await page.locator("#score").innerText(), "1 of 2 correct");
    assert.match(await page.locator(".feedback").first().innerText(), /Afternoon/u);
    await page.locator('[type="reset"]').click();
    assert.equal(await page.locator("input:checked").count(), 0);
    assert.equal(await visible(".feedback"), 0);
    await page.emulateMedia({ media: "print" });
    assert.equal(await visible(".steps li"), 2);
    assert.equal(await visible(".answers"), 1);

    await open("presentation", slides, 3);
    assert.equal(await visible(".slide"), 1);
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator("#position").innerText(), "Slide 2 of 3");
    await page.locator("summary").click();
    assert.match(await page.locator("details").innerText(), /photograph/u);
    await page.locator("#next").click();
    assert.equal(await page.locator("#next").isDisabled(), true);
    await page.keyboard.press("Home");
    assert.equal(await visible("h1"), 1);
    await page.emulateMedia({ media: "print" });
    assert.equal(await visible(".slide"), 3);
    assert.equal(await visible("details"), 0);

    // Wide glyphs exercise the dense print layout at the schema limits. Each slide must still fit one 16:9 page.
    await open("presentation", { title: "💧".repeat(140), subtitle: "💧".repeat(260),
      slides: [{ heading: "雪".repeat(80), body: "雪".repeat(340) }] }, 2);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.emulateMedia({ media: "print" });
    assert.ok(await page.locator(".slide .cover, .slide article").evaluateAll(items => items.every(item =>
      item.scrollWidth <= item.clientWidth && item.scrollHeight <= item.clientHeight)));

    await open("dashboard", dashboard, 2);
    assert.equal(await visible(".series"), 1);
    assert.equal(await visible(".lines"), 0);
    await page.locator("#chart").selectOption("line");
    assert.equal(await visible(".lines"), 1);
    await page.locator('input[type="range"]:visible').press("Home");
    assert.equal(await page.locator("output:visible").innerText(), "Morning — -6 °C");
    await page.locator(".point:visible").nth(1).click();
    assert.equal(await page.locator("output:visible").innerText(), "Noon — 2 °C");
    await page.locator("#series").selectOption("1");
    assert.equal(await page.locator(".series:visible h2").innerText(), "Water");
    assert.equal(await page.locator("output:visible").innerText(), "Evening — 0 °C");
    await page.emulateMedia({ media: "print" });
    assert.equal(await visible(".series"), 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
