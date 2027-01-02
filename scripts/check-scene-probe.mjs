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

// Simulate the Three.js render event on a software-only canvas. Both versions
// move bubbles. In one the fish is frozen and the named turtle draws no pixels.
function canvasTank(broken) {
  return shell + `<canvas width="350" height="300"></canvas>
    <button aria-pressed="true">Tank light</button>
    <script>
      const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
      const button = document.querySelector("button");
      button.onclick = () => {
        const on = button.getAttribute("aria-pressed") !== "true";
        button.setAttribute("aria-pressed", String(on));
        canvas.style.filter = on ? "" : "brightness(.3)";
      };
      const animal = (name, x, y) => ({
        isGroup:true, name, x, y, visible:true, position:{clone:()=>({})},
        getWorldPosition() { return {project:()=>({x:this.x/175-1,y:1-this.y/150,z:0})}; }
      });
      const fish = animal("Goldfish",45,70), turtle = animal("carapace",125,200);
      const matrix = { elements:Array(16).fill(0) };
      const camera = {isCamera:true, matrixWorld:matrix, projectionMatrix:matrix};
      const scene = { isScene:true, traverseVisible:fn=>[fish,turtle].forEach(fn) };
      const renderer = {
        domElement:canvas, isWebGLRenderer:true, getRenderTarget:()=>null,
        render() {
          ctx.clearRect(0,0,350,300);
          for (const item of [fish,turtle]) {
            if (!item.visible || (${broken} && item===turtle)) continue;
            ctx.fillStyle = item===fish ? "#fc6" : "#ae5";
            ctx.fillRect(item.x-18,item.y-16,36,32);
            ctx.fillStyle = "#124";ctx.fillRect(item.x,item.y-6,7,7);
          }
          ctx.fillStyle = "#fff";ctx.fillRect(performance.now()/30%300,175,10,10);
        }
      };
      window.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent("observe",{detail:renderer}));
      function tick(t) {
        if (!${broken}) fish.x = 45 + t/35%245;
        renderer.render(scene,camera);
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    </script>`;
}

// A fish's screen position can be reported from the 3D world without a
// dedicated mouth or eater ID. The broken variant lies about all movement.
function projectedPond(broken) {
  return shell + `<canvas width="350" height="300"></canvas>
    <script>
      const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
      const original = [[55,90],[175,82],[130,190]], positions = original.slice();
      let food = [];
      function paint() {
        ctx.clearRect(0,0,350,300);
        for (const [x,y] of ${broken} ? original : positions) {
          ctx.fillStyle = "#fc6"; ctx.fillRect(x-10,y-9,20,18);
          ctx.fillStyle = "#000"; ctx.fillRect(x-4,y-4,5,8);
        }
        for (const [x,y] of food) { ctx.fillStyle="#fff";ctx.fillRect(x-3,y-3,6,6); }
      }
      paint();
      canvas.onclick = e => {
        const x=e.offsetX,y=e.offsetY;
        food=[[x,y],[x+3,y+9]];
        paint();
        setTimeout(()=>{
          positions[0]=[x-19,y];positions[1]=[x+14,y];
          food=[];paint();
        },650);
      };
      window.pondSnapshot=()=>({food, fish:positions.map((position,i)=>({kind:i?"minnow":"koi",position}))});
    </script>`;
}

// A full-size input overlay catches both mouse and touch. The world has a
// viewport offset, opaque food meshes, a ripple and misleading bite reports.
function renderedPond(fault, world = false) {
  return shell + '<div style="position:relative;width:350px;height:300px;margin:50px 0 0 18px">' +
    '<canvas width="350" height="300"></canvas>' +
    '<button style="position:absolute;inset:0;width:100%;height:100%;background:none;border:none" aria-label="Feed fish"></button></div>' +
    '<script>' + `
      const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
      const body = (name,x,y) => ({
        name, visible:true, x, y, position:{clone:()=>({})},
        getWorldPosition() { return {project:()=>({x:this.x/175-1,y:1-this.y/150,z:0})}; }
      });
      const school = [body("Koi",70,140),body("Minnow 1",162,145),body("Minnow 2",130,105)];
      school.forEach(node=>node.isGroup=true);
      const matrix = {elements:Array(16).fill(0)};
      const camera = {isCamera:true, matrixWorld:matrix, projectionMatrix:matrix};
      let meal=[], hit, eaten=0;
      // A second renderer uses anonymous groups, shared animation clips and
      // a single initially empty food batch rather than individual meshes.
      const world = ${world};
      const clip = i => i === 0 ? "HeroGlide" : "MinnowSwim";
      const project = (x,y) => ({x:x/175-1,y:1-y/150,z:0});
      const batch = {
        isMesh:true, isInstancedMesh:true, material:{transparent:false}, visible:true,
        get count(){return meal.length;}, matrixWorld:{clone:()=>({})},
        position:{clone:()=>({
          setFromMatrixPosition(m){this.m=m;return this;}, applyMatrix4(){return this;},
          project(){return project(this.m.x,this.m.y);}
        })},
        getMatrixAt(i,target){target.x=meal[i].x;target.y=meal[i].y;}
      };
      const scene = {isScene:true, traverseVisible(fn){
        [...school,...(world?[batch]:meal)].filter(m=>m.visible).forEach(fn);
      }};
      if (world) school.forEach((node,i)=>{
        node.name="";node.parent=scene;
        node.getWorldPosition=()=>({x:node.x,z:node.y,project:()=>project(node.x,node.y)});
        const mixer={getRoot:()=>node,clipAction:()=>({
          isRunning:()=>true,getRoot:()=>node,getClip:()=>({name:clip(i)})
        })};
        window.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent("observe",{detail:mixer}));
        mixer.clipAction();
      });
      const renderer = {
        domElement:canvas, isWebGLRenderer:true, getRenderTarget:()=>null,
        render() {
          ctx.clearRect(0,0,350,300);
          if (hit) { ctx.strokeStyle="#fff";ctx.beginPath();ctx.arc(hit.x,hit.y,15,0,Math.PI*2);ctx.stroke(); }
          for (const node of school) if (node.visible) {
            ctx.fillStyle="#fc6";ctx.fillRect(node.x-10,node.y-9,20,18);
            ctx.fillStyle="#000";ctx.fillRect(node.x-4,node.y-4,5,8);
          }
          if (!${fault==="invisible"} && (!world || batch.visible)) for (const node of meal) if (node.visible) {
            ctx.fillStyle="#fff";ctx.fillRect(node.x-3,node.y-3,6,6);
          }
        }
      };
      window.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent("observe",{detail:renderer}));
      renderer.render(scene,camera);
      document.querySelector("button").onclick = e => {
        const x=e.offsetX, y=e.offsetY;
        hit={x,y};
        meal=[0,9].map(d=>Object.assign(body("",x+d,y),{isMesh:true,material:{transparent:false}}));
        renderer.render(scene,camera);
        setTimeout(()=>{
          if (!${fault==="stationary"}) {
            school[0].x=x-18;school[0].y=y;
            school[1].x=x+12;school[1].y=y;
          }
          if (${fault==="camera"}) matrix.elements[3]=1;
          meal=[];eaten=2;renderer.render(scene,camera);
        },750);
      };
      window.pondSnapshot=()=>world ? {remaining:meal.length,eaten,fish:school.map((f,i)=>({
        clip:clip(i),x:f.x,z:f.y
      }))} : ({food:meal.length,eaten,fish:school.map(f=>({
        name:f.name,px:18+(eaten?hit.x:f.x),py:50+(eaten?hit.y:f.y)
      }))});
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
  // A layered tank has no unique canvas. A transparent moving wrapper
  // overlapping a visible turtle must still fail the swimming check.
  for (const empty of [false, true]) {
    const html = aquarium(false).replaceAll(".tank", ".water").replace('class="tank">',
      'class="water" role="img"><canvas style="position:absolute"></canvas><canvas style="position:absolute"></canvas>') +
      (empty ? '<style>.fish{opacity:0;top:150px}</style>' : "");
    const rows = await playtest(browser, { scenario: "aquarium", widths: [1040, 390], entry: "index.html",
      files: [["index.html", Buffer.from(html).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      assert.deepEqual(row.features.map(feature => feature.status), [empty ? "failed" : "passed", "passed", "passed"]);
      assert.equal(row.status, empty ? "unconfirmed" : "state");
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
  for (const broken of [false, true]) {
    const rows = await playtest(browser, { scenario: "aquarium", widths: [1040, 390], entry: "index.html",
      files: [["index.html", Buffer.from(canvasTank(broken)).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      assert.deepEqual(row.features.map(feature => feature.status), broken ? ["failed","unsupported","passed"] :
        ["passed","passed","passed"], "Canvas aquarium " + row.width);
    }
  }
  for (const broken of [false, true]) {
    const rows = await playtest(browser, { scenario: "koi", widths: [1040, 390], entry: "index.html",
      files: [["index.html", Buffer.from(projectedPond(broken)).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      assert.deepEqual(row.features.map(feature => feature.status), broken ? ["passed","passed","inconclusive"] :
        ["passed","passed","passed"], "Projected pond " + row.width);
    }
  }
  for (const fault of [null, "stationary", "invisible", "camera"]) {
    const rows = await playtest(browser, { scenario: "koi", widths: [1040, 390], entry: "index.html",
      files: [["index.html", Buffer.from(renderedPond(fault)).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      const expected = fault === "stationary" || fault === "camera" ? ["passed","passed","inconclusive"] :
        fault === "invisible" ? ["passed","failed","inconclusive"] : ["passed","passed","passed"];
      assert.deepEqual(row.features.map(feature => feature.status), expected, "Rendered pond " + fault + " " + row.width);
      assert.equal(row.status, fault ? "unconfirmed" : "state");
    }
  }
  for (const fault of [null, "stationary", "invisible"]) {
    const rows = await playtest(browser, { scenario: "koi", widths: [1040,390], entry: "index.html",
      files: [["index.html", Buffer.from(renderedPond(fault,true)).toString("base64")], ["model.glb", model.toString("base64")]] });
    for (const row of rows) {
      const expected = fault === "stationary" ? ["passed","passed","inconclusive"] :
        fault === "invisible" ? ["passed","failed","inconclusive"] : ["passed","passed","passed"];
      assert.deepEqual(row.features.map(feature => feature.status), expected, "Instanced pond " + row.width);
      assert.equal(row.status, fault ? "unconfirmed" : "state");
    }
  }
  await assert.rejects(playtest(browser, { scenario:"arbitrary" }), /INVALID_TRIAL/u);
}
