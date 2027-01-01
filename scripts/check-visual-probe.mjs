/** PM-125. Verify the exact on-demand skill using synthetic offline pages and the installed browser pack. */
import assert from "node:assert/strict";
import { verifyFlows } from "./check-flow-probe.mjs";
import { verifyScenes } from "./check-scene-probe.mjs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { playtest } from "../integrations/acp/browser-runtime/launchers/playtest.mjs";
import { BrowserCheckEvidenceKeeper } from "../service/dist/infrastructure/runtime/browser-check-evidence.js";
import { creativeReviewGap, visualPixelGap } from "../service/dist/application/creative-task.js";
import { parseTaskWorkReportInput, bindTaskWorkReport } from "../service/dist/domain/task-work-report.js";
import { captureSelectedWorkspaceEvidence } from "../service/dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import { join, resolve } from "node:path";
import { expandBrowserProbe } from "../service/dist/infrastructure/runtime/visual-probe.js";
import { ORCHESTRA_AGENT_SKILLS } from "../service/dist/infrastructure/runtime/orchestra-agent-skills.js";

const root = resolve(import.meta.dirname, "..");
const pack = join(root, "integrations/acp/browser-runtime");
const require = createRequire(import.meta.url);
const { chromium } = require(join(root, "app/src-tauri/resources/agent-runtime/node_modules/playwright-core"));
const { browser: { executable } } = require(join(pack, "browser-runtime.lock.json"));
const skill = ORCHESTRA_AGENT_SKILLS.find(entry => entry.name === "orchestra-browser");
const code = skill.contents.split("```js\n")[1]?.split("\n```")[0];
assert.equal(code, "() => orchestraCheck({})", "skill and bundled browser must agree on the compact call");
assert.ok(!skill.contents.includes("document.querySelectorAll"), "avoid sending the inspector source in each skill read");

const browser = await chromium.launch({ executablePath: join(pack, ".prepared", executable), headless: true,
  args: ["--disable-gpu", "--disable-webgl", "--disable-accelerated-2d-canvas", "--disable-background-networking"] });
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: false, serviceWorkers: "block" });
  const probe = (options = {}) => page.evaluate("(" + expandBrowserProbe(code.replace("{}", () => JSON.stringify(options))) + ")()");
  await page.setContent(`<!doctype html>
    <style>button { height:44px; width:120px }
    @media(max-width:480px){section{overflow:hidden;width:48px}}
    .overlay {position:absolute;inset:0}
    @keyframes drift {to{transform:translateX(70px)}}
    </style>
    <section><button aria-expanded="false">Details</button></section><canvas width="150" height="80"></canvas>
    <img src="data:image/png,bad" alt="fixture"><div class="overlay"></div>`);
  // A delayed UI change can follow a successful click. The probe must measure
  // the new layout, while a target that disappears before its sibling arrives fails.
  await page.evaluate(() => {
    const host = document.createElement("div");
    host.id = "async-state";
    host.innerHTML = "<div id='pending'>Pending</div><div hidden id='ready'>Ready</div>";
    document.body.append(host);
    setTimeout(() => {
      host.querySelector("#pending").remove();
      host.querySelector("#ready").hidden = false;
      host.innerHTML += "<p id='next'>Next</p>";
    }, 240);
  });
  const loaded = await probe({ waitForMs: 2000, expected: ["#ready", "#next"], selectors: ["#next"] });
  assert.ok(loaded.boxes[0], "landmark geometry must come from the ready state");
  assert.ok(!loaded.issues.some(issue => issue.startsWith("expected-state-missing")));
  const timedOutState = await probe({ waitForMs: 60, expected: ["#pending", "#next", "#absent"] });
  assert.deepEqual(timedOutState.issues.filter(issue => issue.startsWith("expected-state-missing")),
    ["expected-state-missing:0", "expected-state-missing:2"]);
  await page.evaluate(() => document.getElementById("async-state").remove());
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
  // The same moving decoration can appear beside a frozen sprite inside one canvas.
  // Animate one half and vary the background of the other without moving its subject.
  await page.evaluate(() => {
    const ctx = document.querySelector("canvas").getContext("2d");
    let step = 0;
    window.testTimer = setInterval(() => {
      step++;
      ctx.fillStyle = "rgb(" + ((step * 20) % 255) + ",60,40)";
      ctx.fillRect(0, 0, 150, 80);
      ctx.fillStyle = "white";
      ctx.fillRect(20, 30, 12, 12);
      ctx.fillRect(80 + (step * 6) % 48, 30, 12, 12);
    }, 60);
  });
  await page.waitForTimeout(100);
  const observe = motionRegion => probe({ motion: "canvas", motionRegion });
  assert.ok((await observe([0, 0, 75, 80])).issues.includes("no-motion-observed"));
  assert.deepEqual((await observe([75, 0, 75, 80])).issues, []);
  assert.ok((await observe([80, 0, 75, 80])).issues.includes("motion-unverified"));
  const together = await probe({ selectors, expected: ["canvas", "#missing"], motions: [
    { motion: "canvas", motionRegion: [0, 0, 75, 80] }, { motion: "canvas", motionRegion: [75, 0, 75, 80] },
  ] });
  assert.ok(together.issues.includes("expected-state-missing:1"));
  assert.ok(together.motionChecks[0].issues.includes("no-motion-observed"));
  assert.deepEqual(together.motionChecks[1].issues, []);
  await page.evaluate(() => clearInterval(window.testTimer));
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
    // Even inside the cited box, a speck is too little evidence and a light
    // change behind the stationary subject cannot establish movement.
    await page.evaluate(() => {
      const speck = document.createElement("i");
      speck.style.cssText = "position:absolute;top:90px;left:70px;width:2px;height:2px;background:black";
      document.body.append(speck);
    });
    await sample();
    const noise = await (await pairedReview())();
    assert.match(noise, /visual-interaction showed no visible change/u);
    assert.match(noise, /visual-motion showed no visible change/u);
    await page.evaluate(() => {
      document.querySelector("i").remove();
      document.body.style.background = "#bcc";
    });
    await sample();
    const flash = await (await pairedReview())();
    assert.match(flash, /visual-motion showed no visible change/u);
    assert.doesNotMatch(flash, /visual-interaction showed no visible change/u);
    await page.evaluate(() => document.body.style.background = "");
    await page.locator("button").click();
    await sample();
    assert.match(await frozen(), /could not compare/u, "a substituted PNG must not pass old evidence");
    assert.equal(await (await pairedReview())(), undefined);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  // Independent Chromium replay must observe a real control, not a running clock or passive scene.
  const replay = (html, widths = [1040], fixture = browser) => playtest(fixture, { widths, entry: "index.html",
    files: [["index.html", Buffer.from("<!doctype html>" + html).toString("base64")]] });
  const working = await replay(`<style>button{width:220px;height:64px;font-size:24px}</style>
    <button onclick="this.innerText='Lights on';this.style.background='gold'">Turn on the lights</button>`, [1040, 390]);
  assert.deepEqual(working.map(row => [row.width, row.status]), [[1040, "state"], [390, "state"]]);
  const [board] = await replay(`<div tabindex="0" role="group" aria-label="Tap to move" style="width:300px;height:300px"
    onpointerdown="if(event.offsetX<60)this.innerText='Collected the first gem'">
    <div aria-label="Gem 1" style="width:48px;height:48px;background:blue;pointer-events:none"></div></div>`, [390]);
  assert.equal(board.status, "state");
  const [delayed] = await replay(`<button onclick="setTimeout(()=>{this.innerText='Goal reached';this.style.background='gold'},1000)">Walk</button>`);
  assert.equal(delayed.status, "state");
  const [idleUpdate] = await replay(`<button>Open</button><h1>Loading</h1>
    <script>setTimeout(() => document.querySelector("h1").innerText = "Ready to use", 1450)</script>`);
  assert.equal(idleUpdate.status, "unconfirmed", "a delayed load is independent of the click");
  const [unrelated] = await replay(`<style>button{width:160px;height:50px;outline:none}</style>
    <button aria-pressed="false" onclick="this.setAttribute('aria-pressed', 'true');
      document.querySelector('aside').style.background = 'green'">Start</button>
    <aside style="margin-top:90px;background:red;width:120px;height:120px"></aside>`);
  assert.equal(unrelated.status, "unconfirmed", "unrelated pixels cannot verify an invisible state change");
  const covered = await replay(`<button style="position:relative">Start</button>
    <div style="position:absolute;inset:0;background:white;width:65px"></div>
    <button style="margin-left:130px" onclick="this.innerText='More information'">Help</button>`, [1040, 390]);
  assert.deepEqual(covered.map(row => row.status), ["covered", "covered"],
    "a working secondary control cannot substitute for a blocked primary");
  const moving = await replay(`<style>@keyframes slide{to{transform:translateX(180px)}}
    button{animation:slide 1s infinite linear}</style><button>Start</button>`);
  assert.equal(moving[0].status, "unconfirmed", "a timeout while positioning a moving target is not an obstruction");
  const [transient] = await replay(`<button>Start</button><div style="position:fixed;inset:0"></div>
    <script>setInterval(() => { const e = document.querySelector("div"); e.replaceWith(e.cloneNode()); }, 30)</script>`, [390]);
  assert.equal(transient.status, "unconfirmed", "different intercepting elements cannot prove one stable obstruction");
  // Only the untouched comparison page is blocked. The primary control remains accessible.
  let opened = 0;
  const comparisonOnly = {
    newPage: options => browser.newPage(options),
    async newContext(options) {
      const context = await browser.newContext(options);
      if (++opened === 2) await context.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;inset:0";
        document.body.append(overlay);
      }));
      return context;
    },
  };
  const [unavailable] = await replay("<button>Start</button>", [1040], comparisonOnly);
  assert.equal(unavailable.status, "unconfirmed", "a failed comparison hover cannot condemn a reachable control");
  const sketch = script => replay(`<canvas width="300" height="200"></canvas>
    <script>const canvas = document.querySelector("canvas");
    const draw = () => canvas.getContext("2d").fillRect(105,55,90,90);
    ${script}</script>`);
  assert.equal((await sketch("setTimeout(draw, 1170)"))[0].status, "unconfirmed", "passive canvas change");
  assert.equal((await sketch("canvas.onclick = draw"))[0].status, "pixels", "visible drawing at the click");
  const [timer] = await replay(`<button>Start</button><h1>00:01</h1><script>setTimeout(()=>document.querySelector("h1").innerText="00:02",1550)</script>`);
  assert.equal(timer.status, "unconfirmed");
  const [inert] = await replay(`<button>Start game</button><div style="width:1200px">Lorem ipsum</div>
    <script>setInterval(()=>document.body.style.background=document.body.style.background==='red'?'green':'red',100)</script>`);
  assert.equal(inert.status, "unconfirmed");
  assert.ok(inert.issues.includes("placeholder-copy") && inert.issues.includes("horizontal-overflow"));
  const [blank] = await replay("<canvas></canvas>");
  assert.ok(blank.issues.includes("blank-screen"));
  const [flat] = await replay('<canvas style="background:#226699"></canvas>');
  assert.ok(flat.issues.includes("flat-scene"));
  const [missing] = await replay('<img src="missing.png" width="64" height="64"><button>Start</button>');
  assert.equal(missing.status, "missing");
  assert.ok(missing.issues.includes("broken-image"));
  const [blocked] = await replay(`<button onclick="location.href='https://unavailable.invalid/'">Start</button>`);
  assert.equal(blocked.status, "external");
  await assert.rejects(replay("test", [1920]), /INVALID_TRIAL/u);
  await verifyFlows(browser);
  await verifyScenes(browser);
  console.log("Visual browser probe and Task evidence passed at phone and desktop widths, before and after repair.");
} finally {
  await browser.close();
}
