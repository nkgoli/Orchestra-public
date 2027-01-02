/** Measure generic and quiz submission checks in a disposable sandbox. Use only generated
 * local pages, one software-rendered Chromium at a time, with identical grading in both modes. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PackagedChromiumDesignRenderer } from "../../service/dist/infrastructure/index.js";
import { FakeDesignViewGrants } from "../../testkit/src/index.mjs";

const root = resolve(import.meta.dirname, "../..");
const pack = join(root, "integrations/acp/browser-runtime");
const { browser } = createRequire(import.meta.url)(join(pack, "browser-runtime.lock.json"));
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:12px;background:linear-gradient(115deg,#c9e9e8,#f7f7f7);min-height:97vh;font:22px sans-serif}
button{font:inherit;padding:12px;min-width:68px;border-radius:5px}
main{padding:12px;background:white}h2{color:#184553}h1{font-size:30px}</style>
<script>
let trusted = false;
document.addEventListener("pointerdown", event => {
  trusted = event.isTrusted && event.pointerType === (innerWidth === 390 ? "touch" : "mouse");
});
</script>`;
const toggle = page + `<main><h1>Writing club</h1>
  <button aria-pressed="false" onclick="if(trusted)setTimeout(()=>{this.textContent='Joined the club';this.setAttribute('aria-pressed','true')},325)">Join club</button>
  </main>`;
const quiz = page + `<main></main><script type="module">
const numbers = await fetch("/api/questions").then(response => response.json());
let score = 0;
const main = document.querySelector("main");
function show(n) {
  if (n === 3) {
    main.innerHTML = '<h2>Score</h2><p>' + score + ' / 3</p><button>Retry</button>';
    main.querySelector("button").onclick = () => { score = 0; show(0); };
    return;
  }
  main.innerHTML = '<h2>' + numbers[n] + ' + 2 = ?</h2><button>7</button><button>8</button><button>9</button>' +
    '<p role="status"></p><button disabled>Next</button>';
  const choices = Array.from(main.querySelectorAll("button")), next = choices.pop();
  for (const choice of choices) choice.onclick = () => {
    if (!trusted) return;
    const correct = Number(choice.textContent) === numbers[n]+2;
    if (correct) score++;
    main.querySelector("p").textContent = correct ? "Correct!" : "Incorrect!";
    choices.forEach(c => { c.disabled = true; });
    next.disabled = false;
  };
  next.onclick = () => show(n+1);
}
show(0);
</script>`;
const stateRoot = await mkdtemp(join(tmpdir(), "orchestra-trial-timing-"));
let paired = false;
const renderer = new PackagedChromiumDesignRenderer({
  nodeExecutable: process.execPath, stateRoot, grants: new FakeDesignViewGrants(),
  softwareRendering: () => true, allowPairedTrials: () => paired,
  workerPath: join(pack, "launchers/design-render.mjs"),
  developmentArguments: ["--executable-path", join(pack, ".prepared", browser.executable),
    "--playwright-core", join(root, "integrations/acp/managed-runtime/node_modules/playwright-core")],
});
const run = (html, scenario, widths = [1040, 390]) => renderer.playtest({
  files: [["index.html", Buffer.from(html)], ...(scenario === "quiz" ? [["api/questions", Buffer.from("[5,6,7]")]] : [])],
  widths, entry: "index.html", scenario,
});
const median = xs => {
  const sorted = [...xs].sort((a, b) => a - b);
  return Math.round((sorted[1] + sorted[2]) / 2);
};
try {
  for (const [html, scenario] of [[toggle, undefined], [quiz, "quiz"]]) {
    const serial = [], parallel = [];
    let reference;
    for (paired of [false, true, true, false, true, false, false, true]) {
      const start = performance.now();
      const rows = await run(html, scenario);
      (paired ? parallel : serial).push(Math.round(performance.now() - start));
      assert.ok(rows, `${scenario ?? "generic"} ${paired ? "paired" : "serial"} trial ${serial.length + parallel.length} produced no result`);
      assert.deepEqual(rows.map(row => [row.width, row.status]), [[1040, "state"], [390, "state"]]);
      if (scenario) for (const row of rows) {
        assert.deepEqual(row.features.map(item => item.status), ["passed", "passed", "passed"]);
      }
      reference ??= rows;
      assert.deepEqual(rows, reference);
    }
    process.stdout.write(JSON.stringify({ scenario: scenario ?? "generic", serial, parallel,
      medianSerialMs: median(serial), medianPairedMs: median(parallel), verifiedWidths: 16 }) + "\n");
  }
  // A desktop-only button cannot carry a broken mobile interaction.
  paired = true;
  const broken = await run(toggle.replace("if(trusted)", "if(trusted && innerWidth > 500)"), undefined, [390, 1040]);
  assert.deepEqual(broken?.map(row => [row.width, row.status]), [[390, "unconfirmed"], [1040, "state"]]);
} finally {
  await rm(stateRoot, { recursive: true, force: true, maxRetries: 5 });
}
