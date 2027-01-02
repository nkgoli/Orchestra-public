/** Witness named subjects and control outcomes. No diagnostic value alone earns a visual pass. */
const ids = {
  aquarium: ["aquarium-swim", "aquarium-turtle", "aquarium-light"],
  koi: ["koi-school", "koi-feed", "koi-approach"],
};
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const verdict = ok => ok ? "passed" : "failed";
const center = box => [box.x + box.width / 2, box.y + box.height / 2];
const inside = (p, viewport) => p[0] >= 0 && p[1] >= 0 && p[0] < viewport.width && p[1] < viewport.height;

/** Compare two actual viewport captures outside the delivered page. Regions use CSS pixels. */
async function measure({ images, regions }) {
  const frames = [];
  for (const data of images) {
    const img = new Image();
    img.src = "data:image/png;base64," + data;
    await img.decode();
    const surface = document.createElement("canvas");
    surface.width = img.width; surface.height = img.height;
    const ctx = surface.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    frames.push(ctx);
  }
  return regions.map(({ x, y, width, height }) => {
    const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y));
    const w = Math.min(Math.floor(width), frames[0].canvas.width - left);
    const h = Math.min(Math.floor(height), frames[0].canvas.height - top);
    if (w < 2 || h < 2) return { changed: 0, mean: 0, detail: 0 };
    const [a, b] = frames.map(ctx => ctx.getImageData(left, top, w, h).data);
    let changed = 0, total = 0, detail = 0, sumX = 0, sumY = 0;
    for (let i = 0; i < a.length; i += 4) {
      total += .21 * a[i] + .72 * a[i + 1] + .07 * a[i + 2];
      if (i % (4 * w) && Math.abs(a[i + 1] - a[i - 3]) > 14) detail++;
      if (b && Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 28) {
        changed++;
        sumX += (i / 4) % w;
        sumY += Math.floor(i / (4 * w));
      }
    }
    return { mean: total / (w * h), changed, detail,
      centroid: changed ? [left + sumX / changed, top + sumY / changed] : undefined };
  });
}

/** Install in the disposable scene page before Three.js starts. Its developer
 * event identifies a candidate renderer, never a verdict. Capture only on-screen
 * renders. A frozen frame lets the probe remove a named subject for one image
 * without attributing a moving background to the subject. */
export function observeRenderer() {
  if ("__THREE_DEVTOOLS__" in window) return;
  const tools = new EventTarget();
  window.__THREE_DEVTOOLS__ = tools;
  // Remember only actual animation actions exposed by the renderer in this
  // disposable page. A clip name from the product alone cannot identify a fish.
  const actions = new Set();
  const mixers = new WeakSet();
  tools.addEventListener("observe", ({ detail: mixer }) => {
    if (typeof mixer?.clipAction !== "function" || typeof mixer.getRoot !== "function" || mixers.has(mixer)) return;
    mixers.add(mixer);
    const getAction = mixer.clipAction;
    mixer.clipAction = function () {
      const action = getAction.apply(this, arguments);
      if (actions.size < 128 && action) actions.add(action);
      return action;
    };
  });

  let draw;
  tools.addEventListener("observe", ({ detail: renderer }) => {
    if (!renderer?.isWebGLRenderer || typeof renderer.render !== "function") return;
    const render = renderer.render;
    renderer.render = function (scene, camera) {
      const result = render.apply(this, arguments);
      if (scene?.isScene && camera?.isCamera && this.getRenderTarget() === null) {
        draw = { renderer: this, scene, camera, render };
        tools.ready = true;
      }
      return result;
    };
  });

  // Some renderers draw each imported body part once across the entire
  // school. Require unique geometry matches for every part of both species.
  async function bindBatches(visible, models, schoolSize) {
    if (models.length !== 2 || schoolSize < 2) return;
    const small = model => model.parts.some(part =>
      /\b(?:minnows?|baitfish|small fish)\b/i.test(part.id.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[_\d-]/g," ")));
    if (models.filter(small).length !== 1) return;
    const required = models.flatMap(m => m.parts.map(p => p.batchHash));
    if (required.includes(undefined) || new Set(required).size !== required.length) return;
    const matched = new Map();
    let budget = 8 * 1024 * 1024, remaining = 256;
    for (const mesh of visible) {
      if (!mesh.isInstancedMesh || ![1,schoolSize].includes(mesh.count)) continue;
      const positions = mesh.geometry?.attributes?.position?.array, indices = mesh.geometry?.index?.array;
      if (!(positions instanceof Float32Array) || !(indices instanceof Uint8Array ||
          indices instanceof Uint16Array || indices instanceof Uint32Array)) continue;
      const size = positions.byteLength + indices.byteLength;
      if ((budget -= size) < 0 || --remaining < 0) return;
      const bytes = new Uint8Array(size);
      bytes.set(new Uint8Array(positions.buffer,positions.byteOffset,positions.byteLength));
      bytes.set(new Uint8Array(indices.buffer,indices.byteOffset,indices.byteLength),positions.byteLength);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      if (!required.includes(key)) continue;
      if (matched.has(key)) return;
      matched.set(key,mesh);
    }
    if (matched.size !== required.length) return;
    const groups = [];
    for (const model of models) {
      const count = small(model) ? schoolSize : 1;
      const parts = model.parts.map(part => matched.get(part.batchHash));
      groups[count === 1 ? 0 : 1] = { count, parts };
    }
    return groups;
  }

  // Every synchronized batch must agree on the same transforms at every
  // sample. A separate shadow, unrelated mesh or split pose is insufficient.
  function synchronized(group, visible) {
    const [first] = group.parts;
    const reference = first.instanceMatrix?.array;
    return reference instanceof Float32Array && reference.length === group.count * 16 && reference.every(Number.isFinite) &&
      group.parts.every(part => visible.has(part) && part.count === group.count && part.matrixWorld.equals(first.matrixWorld) &&
        part.instanceMatrix.array.length === reference.length && part.instanceMatrix.array.every((n,i) => n === reference[i]));
  }

  // Hide exactly one instance across its parts for the frozen comparison.
  // Restore both CPU and GPU transforms even when rendering throws.
  function maskInstance({ group, index }, render) {
    const reset = [];
    try {
      for (const mesh of group.parts) {
        const original = mesh.matrixWorld.clone();
        mesh.getMatrixAt(index,original);
        reset.push({ mesh, original });
        mesh.setMatrixAt(index,original.clone().makeScale(0,0,0));
        mesh.instanceMatrix.needsUpdate = true;
      }
      render();
    } finally {
      for (const { mesh, original } of reset) {
        mesh.setMatrixAt(index,original);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  // Match all imported position and index buffers in original GLB order.
  async function modelFor(parts, models) {
    const matching = models.filter(model => model.parts.length === parts.size && model.parts.every(part => parts.has(part.id)));
    if (matching.length !== 1) return;
    const [model] = matching;
    const bytes = new Uint8Array(model.total);
    let offset = 0;
    for (const part of model.parts) {
      const geometry = parts.get(part.id).geometry;
      const positions = geometry?.attributes?.position?.array, indices = geometry?.index?.array;
      if (!(positions instanceof Float32Array) || !(indices instanceof Uint8Array ||
          indices instanceof Uint16Array || indices instanceof Uint32Array) ||
          positions.byteLength !== part.positions || indices.byteLength !== part.indices) return;
      for (const array of [positions, indices]) {
        bytes.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
        offset += array.byteLength;
      }
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") !== model.hash) return;
    return model;
  }

  // Some ponds expose no snapshot. Observe two real Swim actions, one on a
  // visible skinned leader and one posing a detached rig for a batched school.
  // Every drawn part must match the original model and share its geometry.
  async function bindSchool(visible, models) {
    if (models.length !== 2 || !models.every(m => m.rigged) || models[0].hash === models[1].hash) return;
    const swimming = [...actions].filter(a => a.isRunning?.() && /^swim$/i.test(a.getClip?.()?.name));
    if (swimming.length !== 2) return;
    const used = new Set();
    let leader, school;
    for (const action of swimming) {
      const root = action.getRoot?.(), meshes = [];
      if (!root?.isGroup || root.isScene) return;
      root.traverseVisible(node => { if (node.isMesh && meshes.length <= 128) meshes.push(node); });
      const parts = new Map(meshes.map(node => [node.userData?.orchestraId, node]));
      if (parts.size !== meshes.length || !meshes.every(node => {
        const attrs = node.geometry?.attributes;
        return node.isSkinnedMesh && node.skeleton?.bones?.length >= 2 && attrs?.position?.count >= 3 &&
          attrs.skinIndex?.count === attrs.position.count && attrs.skinWeight?.count === attrs.position.count;
      })) return;
      const model = await modelFor(parts, models);
      if (!model || used.has(model)) return;
      used.add(model);
      const body = model.parts.find(p => /^body$/i.test(p.id));
      if (!body || !model.parts.some(p => /^(?:caudal|pectoral|dorsal|fin|tail)/i.test(p.id))) return;
      if (visible.has(root)) {
        if (leader || !meshes.every(node => visible.has(node))) return;
        leader = root;
      } else {
        if (school || meshes.some(node => visible.has(node))) return;
        const batches = [...visible].filter(n => n.isInstancedMesh);
        const matches = meshes.map(m => batches.filter(b => b.geometry === m.geometry));
        const count = matches[0]?.[0]?.count;
        if (!Number.isInteger(count) || count < 2 || count >= 64 ||
            !matches.every(list => list.length === 1 && list[0].count === count) ||
            new Set(matches.flat()).size !== meshes.length) return;
        school = { count, parts:matches.flat(), body:matches[meshes.indexOf(parts.get(body.id))][0] };
      }
    }
    if (leader && school) return { leader, school };
  }

  let residents, initialMeshes, emptyBatches, groups, instances;
  tools.pond = async (canvas, snapshot, mask) => {
    if (!draw || draw.renderer.domElement !== canvas) return;
    const { renderer, scene, camera, render } = draw;
    const rect = canvas.getBoundingClientRect();
    const project = node => projectPoint(node.getWorldPosition(node.position.clone()));
    const projectPoint = vector => {
      const v = vector.project(camera);
      if (![v.x, v.y, v.z].every(Number.isFinite) || Math.abs(v.z) > 1) return;
      return [(v.x + 1) * rect.width / 2, (1 - v.y) * rect.height / 2];
    };
    const visible = new Set();
    scene.traverseVisible(node => {
      if ((node.isGroup || node.isMesh || node.isScene) && node !== scene) visible.add(node);
    });
    if (snapshot.fromRenderer) {
      const binding = await bindSchool(visible, snapshot.models);
      if (!binding) return;
      const { leader, school } = binding;
      if (!residents) {
        residents = [leader, ...Array(school.count).fill(school.body)];
        instances = [null, ...Array.from({ length:school.count }, (_, index) => ({ group:school, index }))];
      } else if (leader !== residents[0] || school.count !== residents.length - 1 ||
          school.parts.some((part, i) => part !== instances[1]?.group.parts[i])) return;
    }
    if (!residents && !snapshot.byInstance) {
      if (snapshot.food !== 0) return;
      const nameOf = f => snapshot.byClip ? f.clip : f.name;
      const names = snapshot.fish.map(nameOf);
      if (!names.every(n => typeof n === "string" && n.length > 0 && n.length <= 120)) return;
      const small = f => /\b(?:minnows?|baitfish|small fish)\b/i.test(
        nameOf(f).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\d-]/g, " "));
      const leaders = snapshot.fish.filter(f => !small(f));
      if (leaders.length !== 1) return;
      const ordered = [leaders[0], ...snapshot.fish.filter(small)];
      let nodes;
      if (snapshot.byClip) {
        // Anonymous clones may share an animation. Match active clip AND
        // world coordinates one-to-one, then track the same scene objects.
        const candidates = [];
        for (const action of actions) {
          if (!action.isRunning?.()) continue;
          let node = action.getRoot?.();
          for (let d = 0; node && node.parent !== scene && d < 16; d++) node = node.parent;
          if (!visible.has(node) || !node.isGroup || node.parent !== scene) continue;
          const { x, z } = node.getWorldPosition(node.position.clone());
          candidates.push({ node, x, z, clip:action.getClip?.()?.name });
        }
        nodes = ordered.map(f => candidates.filter(c => c.clip === f.clip &&
          Math.hypot(c.x - f.x, c.z - f.z) < 1e-4).map(c => c.node));
      } else nodes = ordered.map(f => [...visible].filter(node => node.name === f.name));
      if (!nodes.every(matches => matches.length === 1 && !matches[0].isInstancedMesh) ||
          new Set(nodes.flat()).size !== ordered.length) return;
      residents = nodes.map(([node]) => node);
    }
    if (!residents) {
      if (snapshot.food !== 0) return;
      groups = await bindBatches(visible, snapshot.models, snapshot.fish.length-1);
      if (!groups) return;
      instances = groups.flatMap(group => Array.from({ length:group.count }, (_,index) => ({ group,index })));
      residents = instances.map(item => item.group.parts[0]);
    }
    if (!initialMeshes) {
      initialMeshes = visible;
      emptyBatches = [...visible].filter(n => n.isInstancedMesh && n.count === 0 && n.material && !n.material.transparent);
    }
    if (!residents.every(node => visible.has(node))) return;
    if (groups && !groups.every(group => synchronized(group,visible))) return;
    if (groups && mask !== undefined) {
      const current = await bindBatches(visible,snapshot.models,snapshot.fish.length-1);
      if (!current || groups.some((g,i) => g.parts.some((part,j) => current[i].parts[j] !== part))) return;
    }
    const projectInstance = (mesh,index) => {
      const local = mesh.matrixWorld.clone();
      mesh.getMatrixAt(index,local);
      return projectPoint(mesh.position.clone().setFromMatrixPosition(local).applyMatrix4(mesh.matrixWorld));
    };
    const fish = residents.map((node,id) => ({ id, p: instances?.[id] ? projectInstance(node,instances[id].index) : project(node) }));
    // Ignore transient transparent ripples. Count only fresh, opaque meshes
    // whose actual projected location and visible pixels we can check.
    const pellets = [...visible].filter(node => !initialMeshes.has(node) && node.isMesh &&
      !node.isInstancedMesh && node.material && !node.material.transparent);
    // A preallocated instance buffer is usable only when initially empty and
    // uniquely activated. Never hide unrelated, previously visible instances.
    const active = emptyBatches.filter(node => visible.has(node) && node.count > 0 && !node.material.transparent);
    if (active.length > 1 || (active.length && pellets.length)) return;
    let food;
    if (active.length) {
      const [batch] = active;
      if (batch.count !== snapshot.food || typeof batch.getMatrixAt !== "function") return;
      food = Array.from({ length:batch.count }, (_,i) => projectInstance(batch,i));
      pellets.push(batch);
    } else {
      if (snapshot.fromRenderer ? pellets.length > 64 : pellets.length !== snapshot.food) return;
      food = pellets.map(project);
    }
    if (Number.isInteger(mask) && instances?.[mask]) {
      maskInstance(instances[mask], () => render.call(renderer, scene, camera));
    } else if (mask !== undefined) {
      const hidden = mask === "food" ? pellets : Number.isInteger(mask) ? [residents[mask]] : [];
      try {
        for (const node of hidden) node.visible = false;
        render.call(renderer, scene, camera);
      } finally { for (const node of hidden) node.visible = true; }
    }
    return { fish, food, camera: [...camera.matrixWorld.elements, ...camera.projectionMatrix.elements] };
  };

  const selected = {};
  tools.sample = async (canvas, subject, hide, models = []) => {
    if (!draw || draw.renderer.domElement !== canvas) return;
    const { renderer, scene, camera, render } = draw;
    const pattern = subject === "fish" ? /\b(?:fish|goldfish|clownfish|guppy|tang|koi)\b/i :
      /\b(?:turtle|tortoise|carapace|plastron)\b/i;
    // A rigged aquarium fish may be named for its species. Treat this as a fallback
    // candidate only. The same group must still move and contribute visible pixels.
    const species = /^(?:[a-z]+ ){0,3}(?:angelfish|barb|betta|catfish|cichlid|danio|gourami|platy|rasbora|swordtail|tetra)$/i;
    let node, swimmer;
    scene.traverseVisible(item => {
      if (node || item === scene || !(item.isMesh || item.isGroup || item.isScene) ||
          (selected[subject] && selected[subject] !== item)) return;
      const names = [item.name, item.userData?.orchestraId].filter(value => typeof value === "string")
        .map(value => value.slice(0, 120).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\d-]/g, " ").trim());
      if (names.some(name => pattern.test(name))) node = item;
      else if (subject === "fish" && !swimmer && item.isGroup && names.some(name => species.test(name)) &&
          item.children?.some(child => {
            const attrs = child.geometry?.attributes;
            return child.visible && child.isSkinnedMesh && child.skeleton?.bones?.length >= 2 &&
              attrs?.position?.count >= 3 && attrs.skinWeight?.count === attrs.position.count &&
              attrs.skinIndex?.count === attrs.position.count;
          })) swimmer = item;
    });
    node ??= swimmer;
    if (!node || node.isInstancedMesh) return;
    // A shell can lie under several other meshes. Mask the whole imported group only
    // when every visible child is from one loaded model. Never hide the surrounding tank.
    let target = node;
    if (subject === "turtle" && node.isMesh && node.userData?.orchestraId && node.parent?.isGroup &&
        node.parent.children.length > 1) {
      const group = node.parent, children = group.children;
      if (group === scene || group.isScene || children.length > 128 || children.some(child =>
        child.parent !== group || !child.isMesh || child.isInstancedMesh || child.isSkinnedMesh ||
        !child.visible || child.children.length || !child.userData?.orchestraId)) return;
      const parts = new Map(children.map(child => [child.userData.orchestraId, child]));
      if (parts.size !== children.length) return;
      if (!await modelFor(parts, models)) return;
      target = group;
    }
    selected[subject] = node;
    const p = node.getWorldPosition(node.position.clone()).project(camera);
    const box = canvas.getBoundingClientRect();
    const x = box.x + (1 + p.x) * box.width / 2, y = box.y + (1 - p.y) * box.height / 2;
    if (![x, y, p.z].every(Number.isFinite) || Math.abs(p.z) > 1 || Math.abs(p.x) > 1 ||
        Math.abs(p.y) > 1 || document.elementFromPoint(x, y) !== canvas) return;
    if (hide) target.visible = false;
    try { render.call(renderer, scene, camera); }
    finally { if (hide) target.visible = true; }
    return { p: [x, y], camera: [...camera.matrixWorld.elements, ...camera.projectionMatrix.elements] };
  };
}

/** Independently confirm that the same projected animal contributes pixels
 * with the scene stopped. Never give movement credit to a camera pan. */
async function canvasAnimals(page, canvas, shot, compare, results, models) {
  const sample = (subject, hide) => canvas.evaluate(async (el, args) => {
    const value = await window.__THREE_DEVTOOLS__?.sample?.(el, args.subject, args.hide, args.models);
    const numbers = (a, length) => Array.isArray(a) && a.length === length && a.every(Number.isFinite);
    if (numbers(value?.p, 2) && numbers(value.camera, 32)) return { p: value.p, camera: value.camera };
  }, { subject, hide, models: subject === "turtle" ? [...models.values()].filter(Boolean) : [] });
  const visible = async subject => {
    const point = await sample(subject, false);
    if (!point) return;
    const [x,y] = point.p;
    const area = { x:x-38, y:y-38, width:76, height:76 };
    const full = await shot();
    if (!await sample(subject, true)) return;
    let hidden;
    try { hidden = await shot(); }
    finally { await sample(subject, false); }
    const restored = await shot();
    const [view] = await compare([full,hidden], [area]);
    const [noise] = await compare([full,restored], [area]);
    if (view.changed >= 24 && view.changed > 4 * noise.changed && view.detail >= 4)
      return { ...point, pixels: view.centroid };
  };
  const pause = async () => page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 250));
  let first;
  await pause();
  try {
    if (models.size && await visible("turtle")) results[1] = "passed";
    first = await visible("fish");
  } finally { await page.clock.resume(); }
  if (!first) return;
  await page.waitForTimeout(1150);
  await pause();
  try {
    const last = await visible("fish");
    if (last && first.camera.every((n,i) => Math.abs(n - last.camera[i]) < 1e-5))
      results[0] = verdict(distance(first.p, last.p) > 4 && distance(first.pixels, last.pixels) > 4);
  } finally { await page.clock.resume(); }
}

async function aquarium(page, viewport, shot, compare, models, results) {
  const fish = page.locator(".fish, [data-fish], [aria-label=fish i]").first();
  const turtle = page.locator(".turtle, [data-turtle], [aria-label=turtle i]").first();
  const namedTank = page.locator('.tank, [data-tank], [aria-label=aquarium i], canvas[aria-label*="aquarium" i], canvas[aria-label*="tank" i]').first();
  const light = page.getByRole("switch", { name: /light/i }).or(page.getByRole("checkbox", { name: /light/i }))
    .or(page.getByRole("button", { name: /light/i }).and(page.locator("[aria-pressed]")));
  const canvas = page.locator("canvas:visible");
  // Layered tanks can combine a backdrop canvas, DOM fish and a model canvas.
  // Use just one common image surface, never an arbitrary page-wide ancestor.
  const layered = page.locator('[role="img"]:visible').filter({ has: fish }).filter({ has: turtle });
  const tank = await namedTank.isVisible() ? namedTank : await canvas.count() > 1 ? layered : canvas;
  if (await tank.count() !== 1 || !await tank.isVisible()) return;
  const region = await tank.boundingBox();
  if (!region || !inside(center(region), viewport)) return;
  const bounds = async locator => await locator.isVisible() ? locator.boundingBox({ timeout: 500 }).catch(() => null) : null;
  const initial = await bounds(fish);
  await page.waitForTimeout(1350);
  const shell = await bounds(turtle);
  // Freeze CSS and script animation across the masks. Hide each subject
  // separately so an overlapping sprite cannot earn credit for its neighbour.
  if (initial || shell) {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 200));
    const paused = await page.evaluateHandle(() => document.getAnimations().filter(a => {
      if (a.playState !== "running") return false;
      a.pause();
      return true;
    }));
    try {
      const at = await bounds(fish), day = await shot();
      if (initial && at) {
        const hidden = await shot(".fish,[data-fish],[aria-label=fish i]{visibility:hidden!important}");
        const [swimmer] = await compare([day, hidden], [at]);
        results[0] = verdict(inside(center(at), viewport) &&
          distance(center(initial), center(at)) > 3 && swimmer.changed >= 12 && swimmer.detail >= 4);
      }
      if (shell && models.size) {
        const hidden = await shot(".turtle,[data-turtle],[aria-label=turtle i]{visibility:hidden!important}");
        const [model] = await compare([day, hidden], [shell]);
        results[1] = verdict(inside(center(shell), viewport) && model.changed >= 24 && model.detail >= 5);
      }
    } finally {
      await paused.evaluate(list => list.forEach(a => a.play()));
      await paused.dispose();
      await page.clock.resume();
    }
  }
  if (!initial && !shell && await canvas.count() === 1 && await page.evaluate(() => window.__THREE_DEVTOOLS__?.ready === true)) {
    await canvasAnimals(page, canvas, shot, compare, results, models);
  }
  if (await light.count() !== 1 || !(await light.isVisible())) return;
  // Native checkboxes expose live state through checked, even when styled as switches.
  // This establishes only the light response. A canvas label cannot prove animal motion.
  const readLight = () => light.evaluate(el => el instanceof HTMLInputElement && el.type === "checkbox"
    ? (el.indeterminate ? null : String(el.checked)) : (el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed")));
  const first = await readLight();
  if (!["true","false"].includes(first)) return;
  const levels = [(await compare([await shot()], [region]))[0].mean];
  let switched = true;
  for (const target of [first === "true" ? "false" : "true", first]) {
    if (viewport.width === 390) await light.tap();
    else await light.click();
    await page.waitForTimeout(1100);
    switched &&= (await readLight()) === target;
    levels.push((await compare([await shot()], [region]))[0].mean);
  }
  const direction = first === "true" ? 1 : -1;
  results[2] = verdict(switched && [levels[0],levels[2]].every(value => direction * (value - levels[1]) > 6));
}

/** Take bounded numeric hints from an instrumented pond. Never return page strings, functions or URLs. */
async function pondState({ mask, models }) {
  const p = typeof window.pondSnapshot === "function" && window.pondSnapshot();
  const point = pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite) ? pair : null;
  const sample = async hints => {
    const frame = await window.__THREE_DEVTOOLS__?.pond?.(document.querySelector("canvas"), hints, mask);
    if (!Array.isArray(frame?.fish) || frame.fish.length < 3 || frame.fish.length > 64 ||
        !frame.fish.every((f, i) => f?.id === i && point(f.p)) ||
        !Array.isArray(frame.food) || frame.food.length > 64 || !frame.food.every(point) ||
        !Array.isArray(frame.camera) || frame.camera.length !== 32 || !frame.camera.every(Number.isFinite)) return null;
    if (!hints.fromRenderer && (frame.fish.length !== p.fish.length || frame.food.length !== hints.food)) return null;
    return { fish: frame.fish.map(f => ({ id:f.id, p:point(f.p) })), food:frame.food.map(point), camera:frame.camera };
  };
  if (typeof window.pondSnapshot !== "function" && models.length === 2 && models.every(m => m.rigged))
    return sample({ fromRenderer:true, models });
  if (!Array.isArray(p?.fish) || p.fish.length < 3 || p.fish.length > 64) return null;
  // Some ponds expose projected body centers and individual food positions.
  // Interpret a single named leader and a school only when their roles are
  // unambiguous. Neither bite counters nor a reported "success" count as proof.
  if (Array.isArray(p.food) && p.food.length <= 64 && p.fish.every(f => point(f?.position))) {
    const small = f => typeof f.kind === "string" && /^minnows?$/i.test(f.kind);
    const leaders = p.fish.filter(f => !small(f));
    if (leaders.length !== 1 || !leaders[0].kind || !p.food.every(point)) return null;
    const fish = p.fish.map((f, i) => ({ id: small(f) ? i + 1 : 0, p: point(f.position) }));
    return { fish, food: p.food.map(point) };
  }
  const named = p.fish.every(f => Number.isFinite(f?.px) && Number.isFinite(f?.py));
  const animated = p.fish.every(f => typeof f?.clip === "string" && Number.isFinite(f.x) && Number.isFinite(f.z));
  const byInstance = !named && !animated && p.fish.every(f => point(f?.position));
  const count = named || byInstance ? p.food : animated ? p.remaining : undefined;
  if (Number.isSafeInteger(count) && count >= 0 && count <= 64) {
    return sample({ fish:p.fish, food:count, byClip:!named && animated, byInstance, models });
  }
  if (!p.ready) return null;
  const fish = p.fish.map(f => ({ id: f.id, p: point(f.screen), mouth: point(f.mouth) }));
  if (!fish.every(f => Number.isSafeInteger(f.id) && f.p && f.mouth)) return null;
  const food = p.meal?.pellets;
  return { fish, spot: point(p.meal?.spot), eaters: Array.isArray(food) && food.length <= 64
    ? food.map(item => Number.isSafeInteger(item.eater) ? item.eater : null) : [] };
}

/** A new food cluster must appear where the user tapped, then shrink as both
 * kinds of fish close the gap. Require visible changes at their starting points
 * and near the food. A background animation or a bite count alone cannot pass. */
async function projectedFeeding({ page, read, shot, compare, fish, box, canvas, screen, viewport, results }) {
  const leader = fish.find(f => f.id === 0);
  const points = [.27,.73].flatMap(u => [.34,.66].map(v => [u * box.width, v * box.height]))
    .filter(p => inside(screen(p), viewport) && fish.every(f => distance(f.p, p) > 30));
  const point = points.sort((a,b) => distance(b,leader.p) - distance(a,leader.p))[0];
  if (!point || distance(point,leader.p) < 55) return;
  const area = (p, r) => {
    const [x,y] = screen(p);
    return { x:x-r, y:y-r, width:r*2, height:r*2 };
  };
  const before = await shot();
  const options = { position: { x:point[0], y:point[1] } };
  if (viewport.width === 390) await canvas.tap(options);
  else await canvas.click(options);
  let state = await read();
  for (let i=0; i<8 && !state?.food?.length; i++) {
    await page.waitForTimeout(120);
    state = await read();
  }
  if (!state?.food?.length || !state.food.some(p => distance(p,point) < 30)) return;
  const meal = state.food.length;
  const serving = await shot();
  const [tap] = await compare([before, serving], [area(point,30)]);
  results[1] = verdict(tap.changed >= 8);
  const near = new Set();
  const until = performance.now() + 10_000;
  const captured = [];
  while (state?.food && performance.now() < until) {
    for (const f of state.fish) {
      const origin = fish.find(other => other.id === f.id);
      if (!origin || near.has(f.id)) continue;
      const gap = distance(f.p, point);
      if (gap <= (f.id ? 36 : 68) && gap < distance(origin.p, point)*.55) near.add(f.id);
    }
    // Capture each class on arrival. Verify its pixels independently of
    // disappearance, since a pellet can expire without any animal moving.
    for (const hero of [true, false]) {
      if (captured.some(c => c.hero === hero)) continue;
      const f = state.fish.find(a => (a.id === 0) === hero && near.has(a.id));
      if (f) captured.push({ hero, f, frame: await shot() });
    }
    if (!state.food.length || (state.food.length < meal && captured.length === 2)) break;
    await page.waitForTimeout(120);
    state = await read();
  }
  if (!state?.food) return;
  const around = fish.map(f => area(f.p,f.id ? 12 : 32));
  const views = await compare([before], around);
  const seen = [];
  for (const f of fish.filter((_, i) => views[i].detail >= 4).sort((a,b) => a.id - b.id)) {
    if (seen.every(s => distance(s.p, f.p) > (s.id ? 20 : 44))) seen.push(f);
  }
  if (seen.length >= 3 && seen[0].id === 0) results[0] = "passed";
  const witnessed = [];
  for (const { f, frame, hero } of captured) {
    const from = around[fish.findIndex(a => a.id === f.id)], to = area(f.p,hero ? 32 : 12);
    const [away] = await compare([before,frame], [from]);
    const [arrival] = await compare([frame,before], [to]);
    if (away.detail >= 4 && away.changed >= 8 && arrival.detail >= 4 && arrival.changed >= 8) witnessed.push(hero);
  }
  if (results[1] === "passed" && state.food.length < meal && witnessed.length === 2)
    results[2] = "passed";
  else results[2] = "inconclusive";
}

/** Some products put a transparent, accessible feed control over the pond.
 * Only target a unique, enabled feed button matching the canvas bounds. */
async function feedingSurface(page, canvas, box) {
  const button = page.getByRole("button", { name: /^feed\b/i });
  if (await button.count() !== 1 || !await button.isEnabled()) return canvas;
  const target = await button.boundingBox();
  return target && ["x","y","width","height"].every(k => Math.abs(box[k] - target[k]) <= 2) ? button : canvas;
}

/** For named 3D schools, compare visible pixels with the same pose minus
 * each subject. Pausing frames prevents background animation earning credit. */
async function renderedFeeding({ page, read, shot, compare, box, canvas, screen, viewport, results }) {
  let camera;
  const still = async fn => {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 200));
    try {
      const state = await read(null);
      if (!state?.camera) return;
      camera ??= state.camera;
      if (camera.some((n,i) => Math.abs(n - state.camera[i]) > 1e-5)) return;
      const full = await shot();
      const pixels = async (mask, at, radius) => {
        const [x,y] = screen(at);
        const area = { x:x-radius, y:y-radius, width:radius*2, height:radius*2 };
        let hidden;
        try {
          if (!await read(mask)) return;
          hidden = await shot();
        } finally { await read(null); }
        const [delta] = await compare([full, hidden], [area]);
        const [noise] = await compare([full, await shot()], [area]);
        if (delta.changed >= 8 && delta.changed > 4 * noise.changed) return delta.centroid;
      };
      return await fn(state, pixels);
    } finally { await page.clock.resume(); }
  };

  const span = Math.min(box.width, box.height);
  const radius = id => id === 0 ? Math.max(36, span * .13) : Math.max(16, span * .055);
  const initial = new Map();
  let point;
  await still(async ({ fish, food }, pixels) => {
    if (food.length || !inside(fish[0].p, box)) return;
    const school = fish.filter(f => inside(f.p, box) && inside(screen(f.p), viewport));
    if (school.length < 3 || school[0].id !== 0) return;
    const clearance = p => Math.min(...school.map(f => distance(f.p,p) - radius(f.id) * (f.id === 0 ? 2 : 1)));
    const targets = [.27,.73].flatMap(u => [.33,.67].map(v => [box.width*u,box.height*v]));
    point = targets.filter(p => inside(screen(p), viewport)).sort((a,b) => clearance(b) - clearance(a))[0];
    if (!point || clearance(point) < 20) return;
    const first = school.slice(1).sort((a,b) => distance(a.p,point) - distance(b.p,point));
    for (const f of [school[0], ...first.slice(0, 3)]) {
      const centroid = await pixels(f.id, f.p, radius(f.id));
      if (centroid) initial.set(f.id, { p:f.p, centroid });
      if (initial.size >= 3) break;
    }
  });
  if (!point || !initial.has(0) || initial.size < 3) return;
  results[0] = "passed";
  const options = { position:{ x:point[0], y:point[1] } };
  if (viewport.width === 390) await canvas.tap(options);
  else await canvas.click(options);
  const count = await still(async ({ food }, pixels) => {
    if (!food.length || !food.some(p => distance(p,point) < 32)) return;
    if (await pixels("food", point, 40)) return food.length;
    results[1] = "failed";
    results[2] = "inconclusive";
  });
  if (!count) return;
  results[1] = "passed";
  results[2] = "inconclusive";
  const arrived = new Set();
  const target = screen(point);
  const approaches = f => {
    const from = initial.get(f.id);
    if (!from || arrived.has(f.id === 0)) return false;
    const gap = distance(f.p,point);
    return gap < distance(from.p,point) * .72 && gap < radius(f.id) * 2.6;
  };
  // Large models stop a body radius from food. Require actual pixel centroids
  // of both classes to close the gap while the visible pellet cluster shrinks.
  const until = performance.now() + 9500;
  let captures = 0;
  while (performance.now() < until) {
    const state = await read();
    if (!state?.camera) return;
    if (state.fish.some(approaches) && captures++ < 4) {
      await still(async ({ fish }, pixels) => {
        for (const f of fish) {
          if (!approaches(f)) continue;
          const to = await pixels(f.id, f.p, radius(f.id));
          if (to && distance(to,target) < distance(initial.get(f.id).centroid,target) * .72) arrived.add(f.id === 0);
        }
      });
    }
    if (arrived.size === 2 && state.food.length < count) { results[2] = "passed"; return; }
    if (!state.food.length) return;
    await page.waitForTimeout(120);
  }
}

async function pond(page, viewport, shot, compare, models, results) {
  const read = mask => page.evaluate(pondState, { mask, models:models.size === 2 ? [...models.values()].filter(Boolean) : [] });
  let start = await read();
  for (let i = 0; !start && i < 20; i++) { await page.waitForTimeout(200); start = await read(); }
  if (!start || start.spot || start.food?.length) return;
  const pondCanvas = page.locator("canvas").first();
  const box = await pondCanvas.boundingBox();
  if (!box || !models.size) return;
  const canvas = await feedingSurface(page, pondCanvas, box);
  const screen = ([x,y]) => [x + box.x, y + box.y];
  const fish = start.fish.filter(f => inside(f.p, box) && inside(screen(f.p), viewport));
  if (!fish.some(f => f.id === 0) || new Set(fish.map(f => f.id)).size < 3) return;
  if (start.camera) return renderedFeeding({ page, read, shot, compare, box, canvas, screen, viewport, results });
  if (start.food) return projectedFeeding({ page, read, shot, compare, fish, box, canvas, screen, viewport, results });
  const around = f => {
    const [x, y] = screen(f.p), r = f.id === 0 ? 35 : 12;
    return { x: x-r, y: y-r, width: 2*r, height: 2*r };
  };
  const before = await shot();
  const point = [box.width * .5, box.height * .5];
  if (!inside(screen(point), viewport)) return;
  const options = { position: { x: point[0], y: point[1] } };
  if (viewport.width === 390) await canvas.tap(options);
  else await canvas.click(options);
  let state = await read();
  if (!state) return;
  const best = new Map(fish.map(f => [f.id, distance(f.mouth, point)]));
  const [x,y] = screen(point);
  const [tap] = await compare([before, await shot()], [{ x: x-24, y: y-24, width: 48, height: 48 }]);
  const until = performance.now() + 11500;
  let after, meal = false, eaters = [];
  const capture = performance.now() + 1100;
  do {
    if (state.spot && distance(state.spot, point) < 24 && state.eaters.length) {
      meal = true;
      eaters = state.eaters;
    }
    for (const f of state.fish) if (best.has(f.id)) best.set(f.id, Math.min(best.get(f.id), distance(f.mouth, point)));
    if (!after && performance.now() >= capture) after = await shot();
    if (after && meal && eaters.every(id => id !== null)) break;
    await page.waitForTimeout(120);
    state = await read();
  } while (state && performance.now() < until);
  if (!after) return;
  const regions = await compare([before, after], fish.map(around));
  const seen = fish.filter((_, i) => regions[i].detail >= 4);
  const moved = fish.filter((f,i) => regions[i].changed >= 8 && regions[i].detail >= 4 &&
    distance(f.mouth, point) - best.get(f.id) >= 6 && eaters.includes(f.id));
  results[0] = verdict(seen.some(f => f.id === 0) && seen.length >= 3);
  results[1] = verdict(meal && tap.changed >= 8);
  results[2] = meal ? verdict(moved.some(f => f.id === 0) && moved.some(f => f.id !== 0)) : "inconclusive";
}

/** Missing adapters are unsupported. Timeouts and interrupted measurements are inconclusive. */
export async function probeScene(page, scenario, analysis, models) {
  const results = ids[scenario].map(() => "unsupported");
  const shot = async style => (await page.screenshot({ type: "png", timeout: 3000, style })).toString("base64");
  const compare = (images, regions) => analysis.evaluate(measure, { images, regions });
  try {
    const probe = scenario === "aquarium" ? aquarium : pond;
    await probe(page, page.viewportSize(), shot, compare, models, results);
  } catch {
    for (const [i, value] of results.entries()) if (value === "unsupported") results[i] = "inconclusive";
  }
  return ids[scenario].map((id, i) => ({ id, status: results[i] }));
}
