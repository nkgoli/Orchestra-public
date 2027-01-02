/** Replay local static deliveries in disposable Chromium. Executables are receipt-bound.
 * Optional passive display files may come from the same sealed commit. No delivered code runs in Node. */
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { probeFlow } from "./playtest-flows.mjs";
import { observeRenderer, probeScene } from "./playtest-scenes.mjs";

const ORIGIN = "https://orchestra-check.invalid";
const types = new Map(Object.entries({
  ".html":"text/html", ".htm":"text/html", ".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css",
  ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp",
  ".gif":"image/gif", ".avif":"image/avif", ".ico":"image/x-icon", ".json":"application/json", ".wasm":"application/wasm",
  ".glb":"model/gltf-binary", ".gltf":"model/gltf+json", ".bin":"application/octet-stream", ".woff2":"font/woff2",
  ".woff":"font/woff", ".ttf":"font/ttf", ".wav":"audio/wav", ".ogg":"audio/ogg", ".mp3":"audio/mpeg", ".mp4":"video/mp4",
}));
const headers = {
  "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'self' blob:; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'",
  "x-content-type-options":"nosniff", "referrer-policy":"no-referrer",
};

/** Collect a short list of actionable targets and layout problems. Never return text to the service. */
function inspect(selector) {
  const visible = el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return rect.width >= 4 && rect.height >= 4 && style.display !== "none" &&
      style.visibility === "visible" && Number(style.opacity) > .05;
  };
  const issues = [];
  if (document.documentElement.scrollWidth > innerWidth + 3) issues.push("horizontal-overflow");
  if ([...document.images].slice(0,128).some(e => visible(e) && e.complete && !e.naturalWidth && e.currentSrc))
    issues.push("broken-image");
  const body = document.body.innerText.trim().slice(0,8192);
  if (/\b(?:lorem ipsum|insert (?:your )?(?:image|title|text) here|placeholder (?:character|model|image|artwork))\b/i.test(body))
    issues.push("placeholder-copy");
  const titles = [...document.querySelectorAll("h1,h2,[role=heading]")].filter(visible);
  if (titles.length && body.length > 120 && titles.every(el =>
    parseFloat(getComputedStyle(el).fontSize) <= parseFloat(getComputedStyle(document.body).fontSize) * 1.08 &&
    Number(getComputedStyle(el).fontWeight) <= Number(getComputedStyle(document.body).fontWeight)))
    issues.push("weak-hierarchy");
  const controls = [...document.querySelectorAll(selector)].slice(0,120);
  const targets = [];
  for (const [index, el] of controls.entries()) {
    if (!visible(el) || el.matches(':disabled,[aria-disabled=true]')) continue;
    const canvas = el.tagName === "CANVAS";
    const box = el.getBoundingClientRect();
    const name = (el.getAttribute("aria-label") || el.innerText || el.title || "").trim().slice(0,140);
    if (el.closest("a[href]") || (!canvas && /\b(?:delete|remove|purchase|subscribe|publish|share|download|pay|submit|send|sign|login|upload|logout|exit)\b/i.test(name))) continue;
    const preferred = el.hasAttribute("data-orchestra-play");
    // Accessible game boards often handle input on a parent while the labelled pieces ignore pointer events.
    const board = el.matches('[role=application],[role=group][tabindex]');
    let point;
    if (board) {
      if (!preferred && !/\b(?:tap|click|play|move|collect|game|board)\b/i.test(name)) continue;
      const piece = [...el.querySelectorAll('[aria-label]')].slice(0,100).find(child =>
        visible(child) && !child.closest('a,button,input,[role=button]') &&
        /\b(?:target|goal|collectible|pickup|coin|treat|gem|star|token)\b/i.test(child.getAttribute("aria-label") || ""));
      if (piece) {
        const rect = piece.getBoundingClientRect();
        point = { x: rect.x + rect.width / 2 - box.x, y: rect.y + rect.height / 2 - box.y };
      }
    }
    const primary = /\b(?:start|play|begin|collect|treat|feed|offer|light|turn|next|answer|toggle|select|show|open|add|try)\b/i.test(name);
    const secondary = /\b(?:reset|pause|sound|music|about|help|settings|close|restart|mute|replay)\b/i.test(name);
    targets.push({ index, point, priority: preferred ? 5 : secondary ? 0 : primary || point ? 4 : canvas || board ? 2 : 3,
      canvas, tiny: !canvas && Math.min(box.width,box.height)<18 });
  }
  targets.sort((a,b)=>b.priority-a.priority);
  if (targets.length && targets.every(t=>t.tiny)) issues.push("tiny-targets");
  // Pair each observable state with its own visible area. Text and geometry stay
  // inside the disposable worker. A hidden counter cannot borrow a spinner's pixels.
  const states = [];
  const record = (element, rect, key, control) => {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        rect.width < 2 || rect.height < 2) return;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!element.contains(document.elementFromPoint(x, y))) return;
    states.push({ key, control, box: [rect.left, rect.top, rect.right, rect.bottom] });
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let i = 0, node; i < 512 && (node = walker.nextNode()); i++) {
    const text = node.data.trim().slice(0, 200).replace(
      /\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d+(?:\.\d+)?\s*(?:fps|ms|seconds?|secs?)\b/gi, "#");
    if (!text || !node.parentElement || node.parentElement.matches("script,style,noscript")) continue;
    range.selectNodeContents(node);
    record(node.parentElement, range.getBoundingClientRect(), "text:" + text);
  }
  for (const [index, el] of controls.entries()) {
    if (!visible(el)) continue;
    const flags = [el.disabled, el.checked, el.closest("details")?.open, el.getAttribute("aria-pressed"),
      el.getAttribute("aria-expanded"), el.getAttribute("aria-selected"), el.getAttribute("aria-checked")];
    record(el, el.getBoundingClientRect(), "control:" + index + ":" + JSON.stringify(flags), index);
  }
  return { issues, targets: targets.slice(0, 4), states,
    canvas:[...document.querySelectorAll("canvas")].some(visible) };
}

/** Analyze Chromium's screenshot away from the tested page. A low detail score is a review prompt,
 * never an instruction to add arbitrary colors or to abandon a deliberately restrained design. */
async function sampleFrame(png) {
  const image = new Image();
  image.src = "data:image/png;base64," + png;
  await image.decode();
  const c=document.createElement("canvas"); c.width=112; c.height=72;
  const ctx=c.getContext("2d",{willReadFrequently:true});ctx.drawImage(image,0,0,c.width,c.height);
  const pixels=ctx.getImageData(0,0,c.width,c.height).data;
  const bins=new Map(), samples=[];
  let edges=0, min=255, max=0;
  for(let i=0;i<pixels.length;i+=4){
    const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
    const color=(r>>4)*256+(g>>4)*16+(b>>4);
    bins.set(color,(bins.get(color)||0)+1);
    const luma=Math.round(.21*r+.72*g+.07*b);
    min=Math.min(min,luma);max=Math.max(max,luma);
    if((samples.length%112 && Math.abs(samples.at(-1)-luma)>18) ||
       (samples.length>=112 && Math.abs(samples.at(-112)-luma)>18))edges++;
    samples.push(luma);
  }
  return { samples, range:max-min, colors:bins.size, edges, dominant:Math.round(1000*Math.max(...bins.values())/samples.length) };
}

/** Require a change inside the affected area, in pixels that stayed still in the untouched replay. */
function visibleEffect(before, after, idleBefore, idleAfter, box, viewport, canvas = false) {
  const [left, top, right, bottom] = box;
  let count = 0;
  for (let i = 0; i < after.samples.length; i++) {
    const x = (i % 112 + .5) * viewport.width / 112, y = (Math.floor(i / 112) + .5) * viewport.height / 72;
    if (x < left || x > right || y < top || y > bottom) continue;
    if (Math.abs(before.samples[i] - idleBefore.samples[i]) > 14 ||
        Math.abs(idleBefore.samples[i] - idleAfter.samples[i]) > 14) {
      // Text and flags identify a distinct outcome. For pixels alone the entire
      // tap area must be stable, including in independently animated copies.
      if (canvas) return false;
      continue;
    }
    if (Math.abs(before.samples[i] - after.samples[i]) > 14 &&
        Math.abs(idleAfter.samples[i] - after.samples[i]) > 14) count++;
  }
  return count >= (canvas ? 8 : 2);
}

/** Confirm the same obstruction twice at the attempted point. A timeout alone proves nothing. */
async function stablyCovered(page, target, position) {
  let sample;
  try {
    sample = await target.evaluateHandle((el, point) => {
      const box = el.getBoundingClientRect();
      const x = box.left + el.clientLeft + point.x, y = box.top + el.clientTop + point.y;
      const blocker = () => {
        if (!el.isConnected || el.matches(":disabled,[aria-disabled=true]")) return;
        const rect = el.getBoundingClientRect();
        if (["x", "y", "width", "height"].some(key => Math.abs(rect[key] - box[key]) > 1)) return;
        const stack = document.elementsFromPoint(x, y);
        const top = stack[0];
        if (top && stack.includes(el) && !el.contains(top) && !top.contains(el)) return top;
      };
      // Keep both DOM identities in this browser context. A replaced control or
      // disappearing overlay cannot establish a persistent obstruction.
      const first = blocker();
      return () => !!first && blocker() === first;
    }, position, { timeout: 450 });
    await page.waitForTimeout(120);
    return await sample.evaluate(check => check());
  } catch {
    return false;
  } finally {
    await sample?.dispose().catch(() => {});
  }
}

/** Recognize a single, flat GLB export only. Compare the actual vertex and index bytes
 * of every part during sampling. A filename, a mesh count or a loaded URL cannot identify a group. */
export function flatModelParts(bytes, baked = false) {
  return modelParts(bytes, baked, false);
}

/** Ponds may pair a skinned swimmer with a detached rig instanced as a school.
 * Preserve bind-pose bytes for those models, never bake their transforms. */
export function pondModelParts(bytes) {
  return modelParts(bytes, true, true);
}

function modelParts(bytes, baked, allowRig) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67 ||
      bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) return;
  const size = bytes.readUInt32LE(12), bin = 28 + size;
  if (!size || size % 4 || size > 512 * 1024 || bin > bytes.length ||
      bytes.readUInt32LE(bin - 4) !== 0x004e4942 || bytes.readUInt32LE(bin - 8) !== bytes.length - bin) return;
  let gltf;
  try { gltf = JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(bytes.subarray(20, 20 + size))); }
  catch { return; }
  const roots = gltf?.scenes?.[0]?.nodes, length = gltf?.buffers?.[0]?.byteLength;
  if (gltf?.asset?.version !== "2.0" || gltf.scenes?.length !== 1 || (gltf.scene ?? 0) !== 0 ||
      !Array.isArray(roots) || roots.length > 128 || !Array.isArray(gltf.nodes) ||
      !Array.isArray(gltf.meshes) || !Array.isArray(gltf.accessors) || !Array.isArray(gltf.bufferViews) ||
      !Array.isArray(gltf.buffers) || gltf.buffers.length !== 1 || gltf.buffers[0]?.uri !== undefined || !Number.isSafeInteger(length) ||
      length <= 0 || bytes.length - bin - length < 0 || bytes.length - bin - length > 3) return;
  const rigged = allowRig && roots.length === 1;
  let meshNodes = roots;
  if (rigged) {
    const joints = gltf.skins?.[0]?.joints, children = gltf.nodes[roots[0]]?.children;
    if (gltf.nodes.length > 256 || !Array.isArray(gltf.skins) || gltf.skins.length !== 1 ||
        !Array.isArray(joints) || joints.length < 2 || joints.length > 128 || !Array.isArray(children) ||
        children.length > 129 || !Array.isArray(gltf.animations) ||
        !gltf.animations.some(a => typeof a?.name === "string" && /^swim$/iu.test(a.name))) return;
    meshNodes = children.filter(id => gltf.nodes[id]?.mesh !== undefined);
    if (meshNodes.length < 2 || meshNodes.length !== gltf.meshes.length ||
        meshNodes.length !== gltf.nodes.filter(n => n?.mesh !== undefined).length) return;
  } else if (roots.length < 2 || roots.length !== gltf.nodes.length) return;
  const hash = createHash("sha256"), parts = [], seen = new Set();
  let total = 0;
  function add(accessorId, indices) {
    if (!Number.isSafeInteger(accessorId)) return;
    const accessor = gltf.accessors[accessorId];
    if (!Number.isSafeInteger(accessor?.bufferView) || !Number.isInteger(accessor.componentType) || accessor.sparse || accessor.normalized ||
        !Number.isSafeInteger(accessor.count) || accessor.count < 3) return;
    const width = indices ? ({ 5121:1, 5123:2, 5125:4 })[accessor.componentType] : 12;
    if (indices ? ![1,2,4].includes(width) || accessor.type !== "SCALAR" || accessor.count % 3 :
        accessor.type !== "VEC3" || accessor.componentType !== 5126) return;
    const view = gltf.bufferViews[accessor.bufferView];
    if (view?.buffer !== 0 || view.byteStride !== undefined || view.extensions) return;
    const start = view.byteOffset ?? 0, offset = accessor.byteOffset ?? 0, size = accessor.count * width;
    if (![start, offset, view.byteLength].every(n => Number.isSafeInteger(n) && n >= 0) ||
        start + view.byteLength > length || offset + size > view.byteLength ||
        (total += size) > 4 * 1024 * 1024) return;
    const data = bytes.subarray(bin + start + offset, bin + start + offset + size);
    hash.update(data);
    return data;
  }
  for (const index of meshNodes) {
    if (!Number.isSafeInteger(index)) return;
    const node = gltf.nodes[index], id = node?.extras?.orchestraId;
    if (typeof id !== "string" || !/^[\w.-]{1,96}$/u.test(id) || seen.has(id) || node.children?.length ||
        node.skin !== (rigged ? 0 : undefined) || !Number.isSafeInteger(node.mesh) || node.extensions) return;
    const primitives = gltf.meshes[node.mesh]?.primitives;
    if (!Array.isArray(primitives) || primitives.length !== 1) return;
    const primitive = primitives[0];
    if (!primitive || (primitive.mode ?? 4) !== 4 || primitive.targets || primitive.extensions) return;
    const positions = add(primitive.attributes?.POSITION, false), indices = add(primitive.indices, true);
    if (!positions || !indices) return;
    seen.add(id);
    // Batching often bakes each part's translation into a vertex copy and
    // drops its object ID. Match exact Float32 positions and triangle indices.
    // Never approximate a rotated, nested, skinned or scaled GLB.
    let batchHash;
    if (baked && !rigged) {
      const shift = node.translation ?? [0,0,0];
      if (node.rotation || node.matrix || node.scale || !Array.isArray(shift) ||
          shift.length !== 3 || !shift.every(Number.isFinite)) return;
      const translated = Buffer.from(positions);
      for (let j=0; j<translated.length; j+=4) {
        translated.writeFloatLE(translated.readFloatLE(j) + shift[(j/4)%3], j);
        if (!Number.isFinite(translated.readFloatLE(j))) return;
      }
      batchHash = createHash("sha256").update(translated).update(indices).digest("hex");
    }
    parts.push({ id, positions:positions.length, indices:indices.length, ...(batchHash && {batchHash}) });
  }
  return { parts, total, hash:hash.digest("hex"), ...(rigged && { rigged:true }) };
}

/** Replay one safe input. A separate offline context follows the same timeline without the action. */
async function trial(browser, files, entry, width, analysis, scenario) {
  const viewport = { width, height: width === 390 ? 844 : 760 };
  const contexts = [], missing = new Set(), models = new Map();
  let external = false, error = false;
  const open = async () => {
    const context = await browser.newContext({ viewport, hasTouch: width === 390,
      permissions: [], serviceWorkers: "block", acceptDownloads: false, offline: true, deviceScaleFactor: 1 });
    contexts.push(context);
    let count = 0, bytes = 0;
    await context.routeWebSocket("**/*",socket=>socket.close());
    await context.route("**/*",async route=>{
      const request=route.request();
      const url=new URL(request.url());
      if(url.origin!==ORIGIN || request.method()!=="GET"){external=true;return route.abort();}
      let path;
      try {path=decodeURIComponent(url.pathname.slice(1));} catch {return route.abort();}
      const file=path.startsWith("api/") && url.search ? undefined : files.get(path);
      if(!file || ++count>300 || (bytes+=file.byteLength)>96*1024*1024) {
        if(!url.pathname.endsWith("/favicon.ico")) missing.add(path);
        return route.abort();
      }
      await route.fulfill({body:file,headers,contentType:types.get(extname(path).toLowerCase()) ?? "application/json"});
      if (!models.has(path) && /\.glb$/iu.test(path) && file.length >= 20 && file.readUInt32LE(0) === 0x46546c67 &&
          file.readUInt32LE(4) === 2 && file.readUInt32LE(8) === file.length)
        models.set(path, models.size >= 8 ? undefined : scenario === "koi" ? pondModelParts(file) :
          scenario === "aquarium" ? flatModelParts(file) : undefined);
    });
    const page=await context.newPage();
    context.on("page",p=>void p.close().catch(()=>{}));
    page.on("pageerror",()=>{error=true;});
    page.on("dialog",d=>void d.dismiss().catch(()=>{}));
    page.setDefaultTimeout(2500);
    return page;
  };
  try {
    const page = await open();
    if (scenario === "aquarium" || scenario === "koi") {
      await page.clock.install();
      await page.addInitScript(observeRenderer);
    }
    // Dedicated scenarios measure their own expected outcomes and do not need a second replay.
    const idle = scenario ? undefined : await open();
    const pages = idle ? [page, idle] : [page];
    const url = ORIGIN + "/" + entry.split("/").map(encodeURIComponent).join("/");
    await Promise.all(pages.map(p => p.goto(url, { waitUntil: "load", timeout: 4200 })));
    await page.waitForTimeout(480);
    const snap = async p => analysis.evaluate(sampleFrame, (await p.screenshot({ type: "png", timeout: 2200 })).toString("base64"));
    const selector='button,[role=button],input[type=button],input[type=radio],input[type=checkbox],summary,[role=switch],[role=radio],[role=option],canvas,[data-orchestra-play],[role=application],[role=group][tabindex]';
    const state = p => p.evaluate(inspect, selector);
    const before = await state(page), b = await snap(page);
    const issues=[...before.issues];
    if(b.range<5 && b.colors<=2) issues.push("blank-screen");
    else if (b.range<52) issues.push("low-contrast");
    else if (b.dominant>966 && b.edges<75) issues.push("sparse-frame");
    else if (before.canvas && (b.colors<13 || b.edges<50)) issues.push("flat-scene");
    const result=(status)=>({width,status:external?"external":missing.size?"missing":error?"error":status,
      issues,colors:b.colors,edges:b.edges,dominant:b.dominant});
    if (scenario) {
      const features = ["quiz", "dog"].includes(scenario)
        ? await probeFlow(page, scenario, width)
        : await probeScene(page, scenario, analysis, models);
      return { ...result(features.every(feature => feature.status === "passed") ? "state" : "unconfirmed"), features };
    }
    const controls = page.locator(selector);
    if (!before.targets.length) return result("untested");
    let selected, allCovered = true;
    for (const target of before.targets) {
      // An accessible Help or Settings panel must not rescue an unreachable primary control.
      if (target.priority < before.targets[0].priority) break;
      const el = controls.nth(target.index);
      const mirror = idle.locator(selector).nth(target.index);
      try {
        await Promise.all([el, mirror].map(item => item.scrollIntoViewIfNeeded({ timeout: 450 })));
        const box = await el.boundingBox({ timeout: 450 });
        if (!box) { allCovered = false; continue; }
        const { point } = target;
        const position = point && point.x > 0 && point.x < box.width && point.y > 0 && point.y < box.height
          ? point : { x: box.width / 2, y: box.height / 2 };
        // Match hover and scrolling before sampling. A hover style is not a click response.
        if (width !== 390) {
          const [primary, comparison] = await Promise.allSettled([el, mirror].map(item => item.hover({ position, timeout: 650 })));
          if (primary.status === "rejected" || comparison.status === "rejected") {
            allCovered &&= primary.status === "rejected" && await stablyCovered(page, el, position);
            continue;
          }
        }
        selected = { target, el, position, box };
        break;
      } catch { allCovered = false; }
    }
    if (!selected) return result(allCovered ? "covered" : "unconfirmed");
    const { target, el, position, box } = selected;
    const observe = async p => ({ view: await state(p), frame: await snap(p) });
    const [start, reference] = await Promise.all(pages.map(observe));
    try {
      if (width === 390) await el.tap({ position, timeout: 650 });
      else await el.click({ position, timeout: 650 });
    } catch { return result(await stablyCovered(page, el, position) ? "covered" : "unconfirmed"); }

    const seen = new Set([...start.view.states, ...reference.view.states].map(s => s.key));
    const radius = Math.min(box.width, box.height) / 4;
    const x = box.x + position.x, y = box.y + position.y;
    const nearInput = [x - radius, y - radius, x + radius, y + radius];
    let previous = new Set();
    // Confirm on two samples. This gives delayed responses time to settle while
    // rejecting transient press effects and timers that tick between page loads.
    for (const delay of [380, 240, 460, 540, 650]) {
      await page.waitForTimeout(delay);
      const [after, untouched] = await Promise.all(pages.map(observe));
      for (const state of untouched.view.states) seen.add(state.key);
      const changed = (area, canvas) => visibleEffect(start.frame, after.frame, reference.frame,
        untouched.frame, area, viewport, canvas);
      const current = new Set();
      for (const { key, control, box } of after.view.states) {
        if (seen.has(key) || (control !== undefined && control !== target.index)) continue;
        if (changed(box)) current.add(key);
      }
      // A canvas-only response must be local to the actual tap, not another animation on the page.
      if (target.canvas && changed(nearInput, true)) current.add("canvas");
      for (const key of current) {
        if (!previous.has(key)) continue;
        for (const issue of after.view.issues) if (!issues.includes(issue)) issues.push(issue);
        return result(key === "canvas" ? "pixels" : "state");
      }
      previous = current;
    }
    return result("unconfirmed");
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})));
  }
}

/** Only a static, in-memory set of known file types can be served. Do not take URLs, paths to disk or code to evaluate. */
export async function playtest(browser,request) {
  if(request.scenario !== undefined && !["quiz","dog","aquarium","koi"].includes(request.scenario))throw Error("INVALID_TRIAL");
  if(!Array.isArray(request.files)||request.files.length>64||!Array.isArray(request.widths)||
    !request.widths.length||request.widths.length>2||!request.widths.every(w=>[390,1040].includes(w)))throw Error("INVALID_TRIAL");
  const files=new Map();
  for(const [path,data] of request.files){
    if(typeof path!=="string" || path.length>1024 || typeof data!=="string" ||
        path.split("/").some(p=>!p||p==="."||p===".."||/[\\:\x00-\x1f]/u.test(p))||files.has(path))throw Error("INVALID_TRIAL");
    if(types.has(extname(path).toLowerCase()) || /^api\/(questions|quiz|fish|turtles|pond|game|level)$/u.test(path))files.set(path,Buffer.from(data,"base64"));
  }
  if(!files.has(request.entry)||!/[.]html?$/i.test(request.entry))throw Error("INVALID_TRIAL");
  if (request.pairedTrials === true && lightViewports(request, files)) {
    // Never share a context, an analysis page, or an input with another width.
    // Drain a failed sibling before closing Chromium. Do not replay user gestures.
    const results = await Promise.allSettled(request.widths.map(async width => {
      const analysis = await browser.newPage({ offline: true, serviceWorkers: "block" });
      try { return await trial(browser, files, request.entry, width, analysis, request.scenario); }
      finally { await analysis.close(); }
    }));
    return results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }
  const analysis=await browser.newPage({offline:true,serviceWorkers:"block"});
  try {
    const observations=[];
    for(const width of request.widths)observations.push(await trial(browser,files,request.entry,width,analysis,request.scenario));
    return observations;
  }finally{await analysis.close();}
}

/** Keep concurrent trials within the small text-only worker budget. This is
 * a load heuristic. The offline sandbox and evidence checks always apply. */
function lightViewports(request, files) {
  if (request.widths.length !== 2 || request.widths[0] === request.widths[1] ||
      request.scenario === "koi" || request.scenario === "aquarium" || files.size !== request.files.length) return false;
  let remaining = 256 * 1024;
  for (const [path, bytes] of files) {
    remaining -= bytes.length;
    // A sealed quiz response is plain local data. Never contact a server or
    // share state between widths. The service rechecks its generation afterward.
    const quizData = request.scenario === "quiz" && bytes.length <= 128 * 1024 &&
      (path === "api/questions" || path === "api/quiz");
    if (remaining < 0 || (!quizData && !/\.(?:html?|css|m?js)$/iu.test(path)) ||
        /\0|canvas|webgl|webgpu|webassembly|requestanimationframe|worker\s*\(|(?:data|blob):|<(?:video|audio|img)\b/iu.test(bytes.toString("utf8")))
      return false;
  }
  return true;
}
