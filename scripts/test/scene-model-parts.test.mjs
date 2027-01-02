/** Offline GLB identity controls. No browser, GPU, project files or provider are needed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { flatModelParts, pondModelParts } from "../../integrations/acp/browser-runtime/launchers/playtest.mjs";
import { observeRenderer } from "../../integrations/acp/browser-runtime/launchers/playtest-scenes.mjs";

/** A distinct triangle for each part, with two bytes of GLB alignment between index and vertex buffers. */
function fixture(names = ["carapace", "head", "hind-foot"], shift = 0, rig = false) {
  const data = Buffer.alloc(names.length * 44);
  const nodes = [], meshes = [], accessors = [], bufferViews = [], children = [];
  const group = { isGroup: true, name: "Imported", visible: true, children };
  for (const [i, id] of names.entries()) {
    const offset = i * 44;
    const positions = new Float32Array([i, 0, 0, i + 1, 0, 0, i, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    Buffer.from(positions.buffer).copy(data, offset);
    Buffer.from(indices.buffer).copy(data, offset + 36);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: 36 }, { buffer: 0, byteOffset: offset + 36, byteLength: 6 });
    accessors.push({ bufferView: i * 2, count: 3, type: "VEC3", componentType: 5126 },
      { bufferView: i * 2 + 1, count: 3, type: "SCALAR", componentType: 5123 });
    nodes.push({ mesh: i, extras: { orchestraId: id }, translation:[shift,0,0] });
    meshes.push({ primitives: [{ attributes: { POSITION: i * 2 }, indices: i * 2 + 1 }] });
    children.push({ name: "Mesh-" + i, userData: { orchestraId: id }, parent: group, isMesh: true, visible: true,
      children: [], position: { clone() {} }, getWorldPosition: () => ({ project: () => ({ x: .1, y: .2, z: 0 }) }),
      geometry: { attributes: { position: { array: positions } }, index: { array: indices } } });
  }
  const roots = nodes.map((_, i) => i);
  const metadata = { asset: { version: "2.0" }, buffers: [{ byteLength: data.length }],
    bufferViews, accessors, nodes, meshes, scenes: [{ nodes: roots }] };
  if (rig) {
    nodes.forEach(node => { node.skin = 0; });
    const first = nodes.length;
    nodes.push({ children:[first+1] }, {}, { children:[first,...roots] });
    metadata.skins = [{ joints:[first,first+1] }];
    metadata.animations = [{ name:"Swim" }];
    metadata.scenes = [{ nodes:[first+2] }];
    for (const child of children) {
      child.isSkinnedMesh = true;
      child.skeleton = { bones:[{},{}] };
      const attrs = child.geometry.attributes;
      attrs.position.count = 3;
      attrs.skinIndex = attrs.skinWeight = { count:3 };
    }
    group.position = children[0].position;
    group.getWorldPosition = children[0].getWorldPosition;
    group.traverseVisible = fn => children.filter(n => n.visible).forEach(fn);
  }
  const json = JSON.stringify(metadata);
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const bytes = Buffer.alloc(28 + chunk.length + data.length);
  [0x46546c67, 2, bytes.length, chunk.length, 0x4e4f534a].forEach((value, i) => bytes.writeUInt32LE(value, i * 4));
  chunk.copy(bytes, 20);
  bytes.writeUInt32LE(data.length, 20 + chunk.length);
  bytes.writeUInt32LE(0x004e4942, 24 + chunk.length);
  data.copy(bytes, 28 + chunk.length);
  return { bytes, group, children, model: flatModelParts(bytes) };
}

/** Simulate a stationary camera while recording exactly which objects the sampler masks. */
function capture(context, f) {
  const canvas = { getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 200 }) };
  globalThis.window = {};
  globalThis.document = { elementFromPoint: () => canvas };
  context.after(() => { delete globalThis.window; delete globalThis.document; });
  const draws = [];
  const other = { name: "Reef", isMesh: true, visible: true };
  const scene = { isScene: true, traverseVisible(fn) {
    [f.group, ...f.children, other].filter(item => item.visible).forEach(fn);
  } };
  const renderer = { domElement: canvas, isWebGLRenderer: true, getRenderTarget: () => null,
    render() { draws.push([f.group.visible, other.visible]); } };
  observeRenderer();
  const probe = window.__THREE_DEVTOOLS__;
  probe.dispatchEvent(new CustomEvent("observe", { detail: renderer }));
  const matrix = { elements: Array(16).fill(0) };
  renderer.render(scene, { isCamera: true, matrixWorld: matrix, projectionMatrix: matrix });
  return { draws, sample: (models, hide = true, subject = "turtle") => probe.sample(canvas, subject, hide, models) };
}

test("only a complete imported group is masked, with sampling centered on its shell", async context => {
  const f = fixture();
  const { sample, draws } = capture(context, f);
  f.children.reverse();
  const result = await sample([f.model]);
  assert.ok(Math.abs(result.p[0] - 110) < .001 && result.p[1] === 80);
  assert.equal(f.group.visible, true);
  await sample([f.model], false);
  assert.deepEqual(draws, [[true, true], [false, true], [true, true]]);
});

test("unrelated or ambiguous exports, mixed groups and changed bytes never authorize a group mask", async context => {
  const f = fixture();
  const { sample, draws } = capture(context, f);
  assert.equal(await sample([]), undefined);
  assert.equal(await sample([fixture(["carapace", "branch", "leaf"]).model]), undefined);
  assert.equal(await sample([f.model, f.model]), undefined);
  const extra = { ...f.children[1], userData: { orchestraId: "Reef" } };
  f.children.push(extra);
  assert.equal(await sample([f.model]), undefined);
  f.children.pop();
  f.children[1].visible = false;
  assert.equal(await sample([f.model]), undefined);
  f.children[1].visible = true;
  f.children[2].geometry.attributes.position.array[0] += 1;
  assert.equal(await sample([f.model]), undefined);
  f.children[2].geometry.attributes.position.array[0] -= 1;
  f.children[1].geometry.index.array.reverse();
  assert.equal(await sample([f.model]), undefined);
  assert.deepEqual(draws, [[true, true]]);
});

test("duplicate part IDs and malformed or truncated GLBs do not qualify for a mask", () => {
  const { bytes } = fixture();
  assert.equal(fixture(["carapace", "head", "head"]).model, undefined);
  assert.equal(flatModelParts(bytes.subarray(0, bytes.length - 1)), undefined);
  bytes.writeUInt32LE(0xffffffff, 12);
  assert.equal(flatModelParts(bytes), undefined);
});

test("a species name needs a visible skinned body and the same group on subsequent samples", async context => {
  const f = fixture();
  const { group, children: [body] } = f;
  group.position = body.position;
  group.getWorldPosition = body.getWorldPosition;
  const { sample, draws } = capture(context, f);
  const fish = () => sample([], true, "fish");
  group.name = "Tiger barb";
  assert.equal(await fish(), undefined, "a matching label alone must not select a group");
  body.isSkinnedMesh = true;
  body.skeleton = { bones: [{}, {}] };
  body.geometry.attributes = { position: { count: 30 }, skinIndex: { count: 30 }, skinWeight: { count: 30 } };
  body.visible = false;
  assert.equal(await fish(), undefined);
  body.visible = true;
  for (const label of ["Barb decoration", "Reef", "Barbed wire", "Tetrahedron"]) {
    group.name = label;
    assert.equal(await fish(), undefined);
  }
  for (const species of ["Tiger barb", "NeonTetra", "Pearl_Gourami_02"]) {
    group.name = species;
    assert.ok(await fish());
    assert.deepEqual(draws.at(-1), [false, true]);
    assert.equal(group.visible, true);
  }
  f.group = { ...group };
  assert.equal(await fish(), undefined, "a different object with the same name is not the original subject");
});

/** Anonymous dynamic meshes are identified only by the loaded GLB vertex/index data. */
function batchedSchool(context) {
  const canvas = { getBoundingClientRect: () => ({ x:0,y:0,width:300,height:200 }) };
  const model = fixture(["Leader_Body","Leader_Fins"], .125);
  const school = fixture(["SilverMinnow_Body","SilverMinnow_Fins"], 1.25);
  const models = [model,school].map(f => flatModelParts(f.bytes,true));
  const world = {
    elements:Array(16).fill(0), equals:m => m === world,
    clone() { return { clone:world.clone, makeScale(x) { this.values = new Float32Array(16).fill(x);return this; } }; }
  };
  function instances(f,count,shift) {
    return f.children.map(child => {
      const positions = child.geometry.attributes.position.array;
      for (let i=0;i<positions.length;i+=3) positions[i] += shift;
      const values = new Float32Array(16*count);
      for (let i=0;i<count;i++) values.set([1,0,0,0,0,1,0,0,0,0,1,0,i/2,0,0,1],16*i);
      return {
        isInstancedMesh:true, isMesh:true, visible:true, geometry:child.geometry, matrixWorld:world,
        instanceMatrix:{array:values}, count,
        getMatrixAt(i,m){m.values = values.slice(i*16,i*16+16);},
        setMatrixAt(i,m){values.set(m.values,i*16);},
        position:{ clone:()=>({
          setFromMatrixPosition(m){this.x=m.values[12];return this;}, applyMatrix4(){return this;},
          project(){return {x:this.x,y:0,z:0};}
        }) }
      };
    });
  }
  const parts = [...instances(model,1,.125),...instances(school,2,1.25)];
  const frames = [];
  const scene = { isScene:true, traverseVisible:fn => parts.filter(n=>n.visible).forEach(fn) };
  const renderer = { isWebGLRenderer:true,domElement:canvas,getRenderTarget:()=>null,
    render() {
      frames.push(parts.map(n => Array.from(n.instanceMatrix.array).filter((_,i)=>i%16===0)));
      if (renderer.fail) throw Error("broken render");
    }
  };
  globalThis.window = {};
  context.after(()=>{delete globalThis.window;});
  observeRenderer();
  const tools = window.__THREE_DEVTOOLS__;
  tools.dispatchEvent(new CustomEvent("observe",{detail:renderer}));
  renderer.render(scene,{isCamera:true,matrixWorld:world,projectionMatrix:world});
  return { parts,frames,renderer,models,canvas,tools,scene,
    sample:(mask,loaded=models)=>tools.pond(canvas,{fish:[{},{},{}],food:0,byInstance:true,models:loaded},mask) };
}

test("the selected animal alone vanishes across every part, with restoration even on render failure", async context => {
  const {frames,sample,renderer} = batchedSchool(context);
  assert.deepEqual((await sample(2)).fish[2].p,[225,100]);
  assert.deepEqual(frames.at(-1),[[1],[1],[1,0],[1,0]]);
  await sample(null);
  assert.deepEqual(frames.at(-1),frames[0]);
  renderer.fail = true;
  await assert.rejects(sample(0),/broken render/);
  renderer.fail = false;
  await sample(null);
  assert.deepEqual(frames.at(-1),frames[0]);
});

test("ambiguous batches, changed GLB bytes and unsynchronized parts are never hidden", async context => {
  const {parts,frames,sample,models} = batchedSchool(context);
  assert.equal(await sample(1,[models[0],models[0]]),undefined);
  parts.push({...parts[0]});
  assert.equal(await sample(1),undefined);
  parts.pop();
  const geometry = parts[2].geometry;
  geometry.index.array.reverse();
  assert.equal(await sample(1),undefined);
  geometry.index.array.reverse();
  parts[3].instanceMatrix.array[12] = 1;
  assert.equal(await sample(1),undefined);
  parts[3].instanceMatrix.array[12] = 0;
  geometry.attributes.position.array[0] += 1;
  assert.equal(await sample(1),undefined);
  geometry.attributes.position.array[0] -= 1;
  parts[3].visible = false;
  assert.equal(await sample(1),undefined);
  assert.equal(frames.length,1);
});

test("a skinned leader and an instanced rig need two distinct matched exports and live swim actions", async context => {
  const { parts, frames, canvas, tools, scene } = batchedSchool(context);
  const hero = fixture(["Body","Tail","Dorsal"],0,true), school = fixture(["Body","Fin"],0,true);
  assert.equal(flatModelParts(hero.bytes,true), undefined, "rigged poses are not flat batches");
  const models = [hero,school].map(f => pondModelParts(f.bytes));
  assert.ok(models.every(m => m.rigged));
  const sample = (mask, pair=models) => tools.pond(canvas, { fromRenderer:true, models:pair }, mask);
  const animate = group => {
    const action = { getClip:()=>({ name:"Swim" }), getRoot:()=>group, isRunning:()=>true };
    const mixer = { getRoot:()=>group, clipAction:()=>action };
    tools.dispatchEvent(new CustomEvent("observe",{detail:mixer}));
    mixer.clipAction();
    return action;
  };
  parts.splice(0,2);
  parts.forEach((part,i) => { part.geometry = school.children[i].geometry; });
  scene.traverseVisible = fn => [hero.group,...hero.children,...parts].filter(n=>n.visible).forEach(fn);
  animate(hero.group);
  assert.equal(await sample(1), undefined);
  const action = animate(school.group);
  assert.equal(await sample(1,[models[0],models[0]]), undefined);
  assert.deepEqual((await sample(2)).fish.map(f => f.id), [0,1,2]);
  assert.deepEqual(frames.at(-1), [[1,0],[1,0]]);
  await sample(null);
  assert.deepEqual(frames.at(-1), [[1,1],[1,1]]);
  parts.push({...parts[0]});
  assert.equal(await sample(1), undefined, "duplicate geometry is ambiguous");
  parts.pop();
  parts[0].geometry.index.array.reverse();
  assert.equal(await sample(1), undefined, "mutated geometry is no longer the exported asset");
  parts[0].geometry.index.array.reverse();
  action.isRunning = () => false;
  assert.equal(await sample(1), undefined, "inactive animation cannot identify a school");
});
