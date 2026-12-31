/** Offline control scenes. The broken versions keep animating, update counters and acknowledge inputs. */
import assert from "node:assert/strict";
import { playtest } from "../integrations/acp/browser-runtime/launchers/playtest.mjs";

// The control checks whether a model reached the page. The 3D grader separately checks the Blender export.
const json = Buffer.from('{"asset":{"version":"2.0"}} ');
const model = Buffer.alloc(20 + json.length);
[0x46546c67, 2, model.length, json.length, 0x4e4f534a].forEach((n, i) => model.writeUInt32LE(n, 4*i));
json.copy(model, 20);
const shell = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0}.tank,canvas{width:350px;height:300px;position:relative;background:#188ab9}
  .fish,.turtle{position:absolute;font:26px sans-serif;padding:6px;background:#f57}
  .turtle{top:150px;left:60px;background:#ae5}.fish{top:20px}
  button{width:100px;height:50px}
  @keyframes swim{from{left:0}to{left:240px}}
  i{position:absolute;top:240px;animation:swim 2s infinite alternate linear}
  </style><script>fetch("model.glb")</script>`;

function aquarium(broken) {
  return shell + `<section class="tank"><div class="turtle">Turtle</div>
    <div class="fish" style="${broken ? "left:0" : "animation:swim 6s infinite alternate linear"}">Fish</div>
    <i>Decorative bubbles</i></section>
    <button role="switch" aria-checked="true">Tank light</button>
    <script>
      document.querySelector("button").onclick = function () {
        const on = this.getAttribute("aria-checked") === "false";
        this.setAttribute("aria-checked", String(on));
        if (!${broken}) document.querySelector(".tank").style.filter = on ? "" : "brightness(.3)";
      };
    </script>`;
}

function koi(broken) {
  return shell + `<canvas width="350" height="300"></canvas><i>Decorative ripples</i>
    <script>
      const pond = document.querySelector("canvas"), ctx = pond.getContext("2d");
      const school = [[50,70],[260,75],[265,188]];
      let meal = null;
      function paint() {
        ctx.clearRect(0,0,350,300);
        for (const [i, pos] of school.entries()) {
          const [x,y] = !${broken} && meal ? [170+i*12,147] : pos;
          ctx.fillStyle = "#fc6"; ctx.fillRect(x-10,y-9,20,18);
          ctx.fillStyle = "#000"; ctx.fillRect(x-4,y-4,5,8);
        }
        if (meal) { ctx.fillStyle = "#ffe"; ctx.fillRect(170,145,10,10); }
      }
      paint();
      pond.onclick = () => {
        meal = {spot:[175,150], pellets:school.map((_,eater) => ({ eater }))};
        paint();
      };
      // Both versions report success. In the broken one the pixels around each fish remain stationary.
      window.pondSnapshot = () => ({ready:true, meal, fish:school.map((p,id) =>
        ({id, screen:meal?.spot || p, mouth:meal?.spot || p}))});
    </script>`;
}

/** Probe a visible subject independently of unrelated background activity and the app's own state. */
export async function verifyScenes(browser) {
  for (const [scenario, fixture] of [["aquarium", aquarium], ["koi", koi]]) {
    for (const broken of [false, true]) {
      const rows = await playtest(browser, { scenario, widths: [1040,390], entry: "index.html",
        files: [["index.html", Buffer.from(fixture(broken)).toString("base64")], ["model.glb", model.toString("base64")]] });
      const expected = !broken ? ["passed","passed","passed"] : scenario === "aquarium" ?
        ["failed","passed","failed"] : ["passed","passed","failed"];
      assert.deepEqual(rows.map(row => row.width), [1040,390]);
      for (const row of rows) {
        assert.deepEqual(row.features.map(feature => feature.status), expected, scenario + " " + row.width);
        assert.equal(row.status, broken ? "unconfirmed" : "state");
      }
    }
  }
  for (const responsive of [false, true]) {
    const html = shell + '<canvas aria-label="Aquarium tank"></canvas>' +
      '<label><input type="checkbox" role="switch" checked>Tank light</label>' +
      (responsive ? '<style>body:has(input:not(:checked)) canvas{filter:brightness(.3)}</style>' : "");
    const rows = await playtest(browser, { scenario: "aquarium", widths: [1040, 390], entry: "index.html",
      files: [["index.html", Buffer.from(html).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      assert.deepEqual(row.features.map(feature => feature.status), ["unsupported", "unsupported", responsive ? "passed" : "failed"]);
      assert.equal(row.status, "unconfirmed");
    }
  }
  await assert.rejects(playtest(browser, { scenario:"arbitrary" }), /INVALID_TRIAL/u);
}
