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
    let changed = 0, total = 0, detail = 0;
    for (let i = 0; i < a.length; i += 4) {
      total += .21 * a[i] + .72 * a[i + 1] + .07 * a[i + 2];
      if (i % (4 * w) && Math.abs(a[i + 1] - a[i - 3]) > 14) detail++;
      if (b && Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 28) changed++;
    }
    return { mean: total / (w * h), changed, detail };
  });
}

async function aquarium(page, viewport, shot, compare, models, results) {
  const fish = page.locator(".fish, [data-fish], [aria-label=fish i]").first();
  const turtle = page.locator(".turtle, [data-turtle], [aria-label=turtle i]").first();
  const tank = page.locator('.tank, [data-tank], [aria-label=aquarium i], canvas[aria-label*="aquarium" i], canvas[aria-label*="tank" i]').first();
  const light = page.getByRole("switch", { name: /light/i }).or(page.getByRole("checkbox", { name: /light/i }));
  if (!(await tank.isVisible())) return;
  const region = await tank.boundingBox();
  if (!region || !inside(center(region), viewport)) return;
  const initial = await fish.boundingBox({ timeout: 500 }).catch(() => null);
  await page.waitForTimeout(1350);
  const at = await fish.boundingBox({ timeout: 500 }).catch(() => null);
  const shell = await turtle.boundingBox({ timeout: 500 }).catch(() => null);
  const day = await shot();
  // Hide sprites for a second capture. A moving empty element cannot stand in for a visible animal.
  const hidden = await shot(".fish,[data-fish],[aria-label=fish i],.turtle,[data-turtle],[aria-label=turtle i]{visibility:hidden!important}");
  const [swimmer, model, level] = await compare([day, hidden], [at ?? region, shell ?? region, region]);
  if (initial && at) results[0] = verdict(inside(center(at), viewport) &&
    distance(center(initial), center(at)) > 3 && swimmer.changed >= 12 && swimmer.detail >= 4);
  if (shell && models.size) results[1] = verdict(inside(center(shell), viewport) &&
    model.changed >= 24 && model.detail >= 5);
  if (await light.count() !== 1 || !(await light.isVisible())) return;
  // Native checkboxes expose live state through checked, even when styled as switches.
  // This establishes only the light response. A canvas label cannot prove animal motion.
  const readLight = () => light.evaluate(el => el instanceof HTMLInputElement && el.type === "checkbox"
    ? (el.indeterminate ? null : String(el.checked)) : el.getAttribute("aria-checked"));
  const first = await readLight();
  if (!["true","false"].includes(first)) return;
  const levels = [level.mean];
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
function pondState() {
  const p = typeof window.pondSnapshot === "function" && window.pondSnapshot();
  const point = pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite) ? pair : null;
  if (!p?.ready || !Array.isArray(p.fish) || p.fish.length > 64) return null;
  const fish = p.fish.map(f => ({ id: f.id, p: point(f.screen), mouth: point(f.mouth) }));
  if (!fish.every(f => Number.isSafeInteger(f.id) && f.p && f.mouth)) return null;
  const food = p.meal?.pellets;
  return { fish, spot: point(p.meal?.spot), eaters: Array.isArray(food) && food.length <= 64
    ? food.map(item => Number.isSafeInteger(item.eater) ? item.eater : null) : [] };
}

async function pond(page, viewport, shot, compare, models, results) {
  if (!await page.evaluate(() => typeof window.pondSnapshot === "function")) return;
  const read = () => page.evaluate(pondState);
  let start = await read();
  for (let i = 0; !start && i < 20; i++) { await page.waitForTimeout(200); start = await read(); }
  if (!start || start.spot) return;
  const canvas = page.locator("canvas").first();
  const box = await canvas.boundingBox();
  if (!box || !models.size) return;
  const screen = ([x,y]) => [x + box.x, y + box.y];
  const fish = start.fish.filter(f => inside(f.p, box) && inside(screen(f.p), viewport));
  if (!fish.some(f => f.id === 0) || new Set(fish.map(f => f.id)).size < 3) return;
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
