/** Synthetic, offline browser fixtures for end-to-end quiz and collection checks. No project assets or provider calls. */
import assert from "node:assert/strict";
import { playtest } from "../integrations/acp/browser-runtime/launchers/playtest.mjs";

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    body{font:22px sans-serif;margin:12px}button{font:inherit;min-width:52px;height:48px}
    [hidden]{display:none!important}section{position:relative;width:330px;height:270px;background:#ebf8ce}
    section>*{position:absolute}.puppy{pointer-events:none;color:white;background:#362a23;padding:7px}
  </style>
  <script>
    let gesture = false;
    document.addEventListener("pointerdown", event => {
      gesture = event.isTrusted && event.pointerType === (innerWidth === 390 ? "touch" : "mouse");
    });
  </script>`;

const questions = JSON.stringify([["2 + 3", 5], ["10 − 4", 6], ["4 × 3", 12]]);

// The broken version praises every answer and always reports the first run's expected score.
function quiz(broken, api = false, invalidCorrection = false, worked = false) {
  return page + `<main></main><script type="module">
    const root = document.querySelector("main");
    const prompts = ${api ? "await fetch('/api/questions').then(r => r.json()).catch(() => null)" : questions};
    let points = 0;
    function show(index) {
      if(index === 3) {
        root.innerHTML = '<p>3 of 3 ${worked ? "answered" : "complete"}</p><h2>Your score</h2><p>' + (${broken} ? 2 : points) + ' / 3</p><button>Retry</button>';
        root.querySelector("button").onclick = () => { if(gesture){ points = 0; show(0); } };
        return;
      }
      const [expression, answer] = prompts[index];
      root.innerHTML = '<p>Question '+(index+1)+' of 3</p><h2>'+expression+' = ?</h2>' +
        '<p>Choose the correct answer</p><button>5</button><button>6</button><button>12</button>' +
        '<p role="status"></p><button disabled>'+(index===2?'View score':'Next')+'</button>';
      const choices = [...root.querySelectorAll("button")], next = choices.pop();
      for(const choice of choices) choice.onclick = () => {
        if (!gesture) return;
        const correct = Number(choice.textContent) === answer;
        if(correct) points++;
        root.querySelector("[role=status]").textContent = correct || ${broken} ? "Correct!" :
          "The correct answer is " + (answer + ${invalidCorrection && !worked ? 1 : 0}) + "." +
          (${worked} ? " " + expression + " = " + (answer + ${invalidCorrection ? 1 : 0}) + "." : "");
        for(const other of choices) other.disabled = true;
        next.disabled = false;
      };
      next.onclick = () => show(index+1);
    }
    if(prompts) show(0);
    else root.textContent = "Questions unavailable";
  </script>`;
}

// The counter and victory text change even when the puppy is frozen and replay does nothing.
function dog(broken) {
  return page + `<p role="status">Treats</p><div><b>0</b> <span>/</span> 3</div>
    <section>
      <div class="puppy" aria-label="Puppy" style="left:15px;top:15px">Pup</div>
      <button class="treat" aria-label="Lead puppy to treat 1" style="left:200px;top:18px"><span>1</span></button>
      <button style="left:25px;top:180px">Treat 2</button>
      <button style="left:210px;top:190px">Treat 3</button>
    </section>
    <div hidden><h2>Walk complete!</h2><button>Play again</button></div>
    <script>
      const puppy = document.querySelector(".puppy"), result = document.querySelector("div[hidden]");
      const treats = [...document.querySelectorAll("section button")];
      const score = document.querySelector("b");
      let collected = 0;
      for(const treat of treats) treat.onclick = () => {
        if(!gesture) return;
        if(!${broken}) puppy.style.cssText = treat.style.cssText;
        treat.hidden = true;
        score.textContent = ++collected;
        if(collected === 3) result.hidden = false;
      };
      result.querySelector("button").onclick = () => {
        if(${broken}) return;
        result.hidden = true;
        score.textContent = "0";
        collected = 0;
        puppy.style.cssText = "left:15px;top:15px";
        for(const treat of treats) treat.hidden = false;
      };
    </script>`;
}

// SVG art may use local shape references, a named group of reused pieces, or both.
// Hidden instances, scenery and definitions are deliberately present as decoys.
function svgCollection() {
  return page + `<p role="status">0 / 3</p>
    <svg role="application" aria-label="Dog challenge" width="320" height="240">
      <defs><circle id="disc" r="14"/><rect id="cookie" x="-12" y="-12" width="24" height="24"/></defs>
      <rect width="100%" height="100%" fill="beige"/>
      <use href="#disc" x="250" y="110" fill="gray"/>
      <g class="snacks" aria-hidden="true">
        <use href="#disc" x="70" y="180"/><use href="#disc" x="260" y="180"/>
        <use href="#disc" x="150" y="110" opacity="0"/>
      </g>
      <use href="#cookie" x="260" y="40"/>
      <circle id="player" cx="32" cy="40" r="16" fill="blue" pointer-events="none"/>
    </svg>
    <p>Collect all three treats.</p>
    <div hidden><h2>You win!</h2><button>Restart</button></div>
    <script>
      const avatar = document.querySelector("#player"), score = document.querySelector("p");
      const result = document.querySelector("div");
      let count = 0;
      document.querySelector("svg").onclick = event => {
        if (!gesture || !event.target.matches("use")) return;
        avatar.setAttribute("cx", event.target.getAttribute("x"));
        avatar.setAttribute("cy", event.target.getAttribute("y"));
        event.target.setAttribute("hidden", "");
        score.textContent = ++count + " / 3";
        if (count === 3) result.hidden = false;
      };
      document.querySelector("button").onclick = () => {
        for (const piece of document.querySelectorAll("use[hidden]")) piece.removeAttribute("hidden");
        result.hidden = true;
        count = 0;
        score.textContent = "0 / 3";
        avatar.setAttribute("cx", "32");
        avatar.setAttribute("cy", "40");
      };
    </script>`;
}

/** Exercise both viewport sizes through the normal offline replay path using the caller's browser. */
export async function verifyFlows(browser) {
  const widths = [1040, 390];
  for (const [scenario, fixture, ids, brokenIds] of [
    ["quiz", quiz, ["quiz-feedback", "quiz-score", "quiz-retry"], ["quiz-feedback", "quiz-score"]],
    ["dog", dog, ["dog-movement", "dog-collect", "dog-replay"], ["dog-movement", "dog-replay"]],
  ]) {
    for (const broken of [false, true]) {
      const files = [["index.html", Buffer.from(fixture(broken)).toString("base64")]];
      const rows = await playtest(browser, { entry: "index.html", widths, scenario, files });
      assert.deepEqual(rows.map(row => row.width), widths);
      for (const row of rows) {
        assert.equal(row.status, broken ? "unconfirmed" : "state", scenario + " " + JSON.stringify(row));
        assert.deepEqual(row.features, ids.map(id => ({
          id, status: broken && brokenIds.includes(id) ? "failed" : "passed",
        })), scenario + " width " + row.width + (broken ? " negative control" : ""));
      }
    }
  }
  for (const invalid of [false, true]) {
    const rows = await playtest(browser, { entry: "index.html", widths, scenario: "quiz",
      files: [["index.html", Buffer.from(quiz(false, false, invalid, true)).toString("base64")]] });
    for (const row of rows) {
      assert.equal(row.status, invalid ? "unconfirmed" : "state");
      assert.equal(row.features[0].status, invalid ? "failed" : "passed");
    }
  }
  // A plausible but arithmetically false correction cannot pass the interaction.
  const incorrect = await playtest(browser, { entry: "index.html", widths, scenario: "quiz",
    files: [["index.html", Buffer.from(quiz(false, false, true)).toString("base64")]] });
  for (const row of incorrect) {
    assert.equal(row.status, "unconfirmed");
    assert.equal(row.features[0].status, "failed");
  }
  // Badges in the results card are not collectibles. A lying victory
  // state with an actual treat left on the board must still fail.
  for (const leftover of [false, true]) {
    const badge = '<svg aria-hidden="true" class="icon bone-icon" width="16" height="16"><circle r="6" cx="8" cy="8"/></svg>';
    const fixture = dog(false).replace("<h2>Walk complete!", badge.repeat(3) + "<h2>Walk complete!")
      .replace("treat.hidden = true;", leftover ? "treat.hidden = collected < 2;" : "treat.hidden = true;");
    const rows = await playtest(browser, { entry: "index.html", widths, scenario: "dog",
      files: [["index.html", Buffer.from(fixture).toString("base64")]] });
    for (const row of rows) {
      assert.deepEqual(row.features.map(f => f.status), leftover ?
        ["passed", "failed", "inconclusive"] : ["passed", "passed", "passed"]);
      assert.equal(row.status, leftover ? "unconfirmed" : "state");
    }
  }
  const svg = await playtest(browser, { entry: "index.html", widths, scenario: "dog",
    files: [["index.html", Buffer.from(svgCollection()).toString("base64")]] });
  assert.deepEqual(svg.map(row => row.width), widths);
  for (const row of svg) {
    assert.deepEqual(row.features.map(f => f.status), ["passed", "passed", "passed"], "SVG " + row.width);
    assert.equal(row.status, "state");
  }
  // Score a data-backed page only with its own captured JSON. Missing resources must stay missing.
  for (const includeData of [true, false]) {
    const files = [["index.html", Buffer.from(quiz(false, true)).toString("base64")]];
    if (includeData) files.push(["api/questions", Buffer.from(questions).toString("base64")]);
    const rows = await playtest(browser, { entry: "index.html", widths, scenario: "quiz", files });
    assert.deepEqual(rows.map(row => row.width), widths);
    for (const row of rows) {
      assert.equal(row.status, includeData ? "state" : "missing");
      assert.deepEqual(row.features.map(f => f.status), Array(3).fill(includeData ? "passed" : "unsupported"));
    }
  }
}
