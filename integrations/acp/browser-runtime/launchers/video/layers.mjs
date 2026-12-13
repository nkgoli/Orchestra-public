/** Offline 2D and 3D compositing. Only the packaged Three loader runs as script, media crosses as bytes. */
import { readFile } from "node:fs/promises";
import { readTrack } from "./tracks.mjs";

/** Mount one scene in the isolated renderer, transferring one image/model at a time. */
export async function mountLayers(page, scene, grants, signal) {
  const hasModel = scene.layers.some((_, i) => grants[i].format === "glb");
  if (hasModel) {
    const content = await readFile(new URL("../video-three.js", import.meta.url), { encoding: "utf8", signal });
    await page.addScriptTag({ content });
  }
  await page.evaluate(installCanvas, { duration: scene.duration, backdrop: scene.backdrop });
  for (const [i, track] of scene.layers.entries()) {
    const bytes = await readTrack(grants[i], signal);
    try {
      await page.evaluate(data => window.__addLayer(data), {
        track, format: grants[i].format, base64: bytes.toString("base64"),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error("VIDEO_LAYER_INVALID");
    }
  }
}

// This function executes in Chromium. Animation is a pure seek from the frame clock, never wall time.
function installCanvas({ duration, backdrop }) {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  canvas.style.cssText = "position:fixed;inset:0;z-index:10000;pointer-events:none";
  document.body.append(canvas);
  const ctx = canvas.getContext("2d"), layers = [];
  let renderer;

  async function modelSource(bytes, width) {
    const { THREE, GLTFLoader } = window.OrchestraVideo;
    const loader = new GLTFLoader();
    loader.manager = new THREE.LoadingManager();
    loader.manager.setURLModifier(url => {
      if (!url.startsWith("blob:")) throw new Error("Embedded images only");
      return url;
    });
    const { scene: model, animations } = await loader.parseAsync(bytes.buffer, "");
    const world = new THREE.Scene(), pivot = new THREE.Group();
    const sphere = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere());
    if (!Number.isFinite(sphere.radius) || sphere.radius <= 0) throw new Error("Empty model");
    const center = new THREE.Group();
    center.position.copy(sphere.center).negate();
    center.add(model);
    pivot.add(center);
    world.add(pivot, new THREE.HemisphereLight(0xffffff, 0x9daabc, 2));
    const key = new THREE.DirectionalLight(0xfff4e3, 2.3);
    key.position.set(4, 6, 5);
    world.add(key);
    const r = sphere.radius * 1.06;
    const camera = new THREE.OrthographicCamera(-r, r, r, -r, r * 0.01, r * 12);
    camera.position.set(0, r * 1.15, r * 4);
    camera.lookAt(0, 0, 0);
    const mixer = new THREE.AnimationMixer(model);
    if (animations.length) mixer.clipAction(animations[0]).play();
    renderer ??= new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    const edge = Math.min(1280, Math.max(128, Math.ceil(width)));
    return (time, angle) => {
      if (renderer.domElement.width !== edge) renderer.setSize(edge, edge, false);
      mixer.setTime(time);
      pivot.rotation.y = angle;
      renderer.render(world, camera);
      return renderer.domElement;
    };
  }

  window.__addLayer = async ({ track, format, base64 }) => {
    const { x = 50, y = 50, endX = x, endY = y, start = 0, duration: length = duration - start,
      animation = "still", columns = 1, rows = 1, frames = columns * rows, fps = 12 } = track;
    const width = canvas.width * (track.width ?? 35) / 100;
    const bytes = Uint8Array.fromBase64(base64);
    let image, drawModel;
    if (format === "glb") drawModel = await modelSource(bytes, width);
    else {
      image = await createImageBitmap(new Blob([bytes], { type: format === "png" ? "image/png" : "image/jpeg" }));
      if (image.width * image.height > 16777216 || image.width % columns || image.height % rows)
        throw new Error("Invalid image dimensions");
    }
    layers.push(time => {
      const local = time - start;
      if (local < 0 || local >= length) return;
      const t = local / length;
      const phase = local * Math.PI * 2;
      const angle = animation === "spin" ? 2 * Math.PI * t : 0;
      const source = image ?? drawModel(local, angle);
      const sw = source.width / columns, sh = source.height / rows;
      const height = width * sh / sw;
      const index = Math.floor(local * fps) % frames;
      const bob = animation === "walk" ? -Math.abs(Math.sin(phase * 1.4)) * height * 0.045 :
        animation === "float" ? -Math.sin(phase / 2.4) * height * 0.09 : 0;
      ctx.save();
      ctx.translate(canvas.width * (x + t * (endX - x)) / 100, canvas.height * (y + t * (endY - y)) / 100 + bob);
      if (image && angle) ctx.rotate(angle);
      ctx.drawImage(source, index % columns * sw, Math.floor(index / columns) * sh, sw, sh,
        -width / 2, -height / 2, width, height);
      ctx.restore();
    });
  };
  window.__drawLayers = (seconds, standalone) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (backdrop) {
      ctx.fillStyle = "#0e223a";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    for (const draw of layers) draw(seconds);
    if (standalone) return canvas.toDataURL("image/png").split(",")[1];
  };
}
