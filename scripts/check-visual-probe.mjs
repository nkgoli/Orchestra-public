/** PM-125. Verify the exact on-demand skill using synthetic offline pages and the installed browser pack. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { BrowserCheckEvidenceKeeper } from "../service/dist/infrastructure/runtime/browser-check-evidence.js";
import { creativeReviewGap, visualPixelGap } from "../service/dist/application/creative-task.js";
import { parseTaskWorkReportInput, bindTaskWorkReport } from "../service/dist/domain/task-work-report.js";
import { captureSelectedWorkspaceEvidence } from "../service/dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import { join, resolve } from "node:path";
import { ORCHESTRA_AGENT_SKILLS } from "../service/dist/infrastructure/runtime/orchestra-agent-skills.js";

const root = resolve(import.meta.dirname, "..");
const pack = join(root, "integrations/acp/browser-runtime");
const require = createRequire(import.meta.url);
const { chromium } = require(join(root, "app/src-tauri/resources/agent-runtime/node_modules/playwright-core"));
const { browser: { executable } } = require(join(pack, "browser-runtime.lock.json"));
const skill = ORCHESTRA_AGENT_SKILLS.find(entry => entry.name === "orchestra-browser");
const code = skill.contents.split("```js\n")[1]?.split("\n```")[0];
assert.ok(code?.endsWith("({})"), "missing executable browser probe");

const browser = await chromium.launch({ executablePath: join(pack, ".prepared", executable), headless: true,
  args: ["--disable-gpu", "--disable-webgl", "--disable-accelerated-2d-canvas", "--disable-background-networking"] });
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: false, serviceWorkers: "block" });
  const probe = (options = {}) => page.evaluate("(" + code.slice(0, -3) + JSON.stringify(options) + "))()");
  await page.setContent(`<!doctype html>
    <style>button { height:44px; width:120px }
    @media(max-width:480px){section{overflow:hidden;width:48px}}
    .overlay {position:absolute;inset:0}
    @keyframes drift {to{transform:translateX(70px)}}
    </style>
    <section><button aria-expanded="false">Details</button></section><canvas width="150" height="80"></canvas>
    <img src="data:image/png,bad" alt="fixture"><div class="overlay"></div>`);
  const selectors = ["button", "canvas"];
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = await probe({ selectors, motion: "canvas", expected: "button[aria-expanded=true]" });
  for (const symptom of ["broken-image", "cropped-by-parent", "covered-control", "expected-state-missing", "no-motion-observed"])
    assert.ok(phone.issues.some(issue => issue.startsWith(symptom)), symptom);
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.ok((await probe({ selectors, baseline: phone })).issues.includes("incompatible-baseline"));
  await page.evaluate(() => {
    document.querySelector("img").remove();
    document.querySelector(".overlay").remove();
    document.querySelector("button").onclick = event => event.target.setAttribute("aria-expanded", "true");
    document.querySelector("section").style.width = "auto";
  });
  const baseline = await probe({ selectors });
  assert.deepEqual(baseline.issues, []);
  await page.locator("button").click();
  assert.deepEqual((await probe({ expected: "button[aria-expanded=true]" })).issues, []);
  await page.addStyleTag({ content: "button{margin-left:20px}" });
  assert.ok((await probe({ selectors, baseline })).issues.includes("geometry-change:0"));
  await page.addStyleTag({ content: "button{margin-left:0;animation:drift 1s infinite linear}" });
  assert.deepEqual((await probe({ motion: "button" })).issues, []);
  await page.addStyleTag({ content: "button{animation:none}" });
  assert.deepEqual((await probe({ selectors, baseline })).issues, []);
  // The real report path must reject duplicate captures, then accept the narrow viewport after repair.
  const folder = await mkdtemp(join(tmpdir(), "orchestra-visual-probe-"));
  try {
    const task = { outcomeRef: "Build a responsive web page.", executionContract: { action: "work", artifactPolicy: "workspaceChanges" } };
    const files = ["desktop.png", "phone.png"];
    const input = parseTaskWorkReportInput({ checks: [{ kind: "browser", name: "visual-layout", files, required: true,
      outcome: "passed", details: "The repaired section contains its button at desktop and phone widths." }] });
    const review = async () => {
      const snapshot = await captureSelectedWorkspaceEvidence(folder, files);
      const report = bindTaskWorkReport(input, { taskId: "task:probe", attemptId: "attempt:probe",
        digest: text => createHash("sha256").update(text).digest("hex"), workspaceDigest: snapshot.digest, files: snapshot.files });
      return creativeReviewGap(task, input, report, snapshot.files);
    };
    for (const name of files) await page.screenshot({ path: join(folder, name) });
    assert.match(await review(), /visual-layout/u);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual((await probe({ selectors })).issues, []);
    await page.screenshot({ path: join(folder, files[1]) });
    assert.equal(await review(), undefined);
    // A changing counter outside the subject must not pass a frozen animation or a dead control.
    const keeper = new BrowserCheckEvidenceKeeper({ keep: async () => undefined }, () => 4 * 1024 * 1024);
    const interaction = { outcomeRef: "Build an interactive browser game with a moving fish. Phone only.",
      executionContract: task.executionContract };
    await page.setContent(`<button style="width:80px;height:44px" onclick="document.querySelector('div').style.left='110px'">Feed</button>
      <span style="float:right">0</span><div style="position:absolute;top:60px;left:20px;width:30px;height:20px;background:#147"></div>`);
    const pair = ["before.png", "after.png"];
    const sample = () => page.screenshot({ path: join(folder, pair[1]) });
    await page.screenshot({ path: join(folder, pair[0]) });
    await page.locator("span").evaluate(e => e.textContent = "123");
    await sample();
    const submitted = parseTaskWorkReportInput({ checks: [
      { kind: "browser", name: "visual-layout", files: [pair[0]], required: true, outcome: "passed", details: "The control fits above the subject." },
      ...["visual-motion", "visual-interaction"].map(name => ({
        name, kind: "browser", required: true, outcome: "passed", files: pair,
        details: "Feed moved the subject from left to right. region=12,52,162,46",
      })),
    ] });
    const pairedReview = async () => {
      const snapshot = await captureSelectedWorkspaceEvidence(folder, pair);
      const report = bindTaskWorkReport(submitted, { taskId: "task:probe", attemptId: "attempt:probe",
        digest: text => createHash("sha256").update(text).digest("hex"), workspaceDigest: snapshot.digest, files: snapshot.files });
      assert.equal(creativeReviewGap(interaction, submitted, report, snapshot.files), undefined);
      return () => visualPixelGap(interaction, report, [], folder, keeper.compare.bind(keeper, "project:probe", "attempt:probe"));
    };
    const frozen = await pairedReview();
    const gaps = await frozen();
    assert.match(gaps, /visual-interaction showed no visible change/u);
    assert.match(gaps, /visual-motion showed no visible change/u);
    await page.locator("button").click();
    await sample();
    assert.match(await frozen(), /could not compare/u, "a substituted PNG must not pass old evidence");
    assert.equal(await (await pairedReview())(), undefined);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  console.log("Visual browser probe and Task evidence passed at phone and desktop widths, before and after repair.");
} finally {
  await browser.close();
}
