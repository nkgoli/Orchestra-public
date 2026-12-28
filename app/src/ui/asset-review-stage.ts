/** The local WebGL review stage shares one camera, clock and light rig across revisions. It never writes to the scene source. */
import {
  AgXToneMapping, AnimationMixer, Box3, CapsuleGeometry, Color, DirectionalLight, GridHelper, Group, HemisphereLight,
  LoopOnce, Mesh, MeshStandardMaterial, PerspectiveCamera, PMREMGenerator, Raycaster, Scene, SphereGeometry,
  Vector2, Vector3, WebGLRenderer, type AnimationClip,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { ReviewPoint } from "@orchestra/schemas/wire/artifact-review";
import { disposeScene, partMaterial, type ReviewModel } from "./asset-glb.js";

/** Use the same highlight roll-off in model review, scene composition and the offline viewer. */
export function reviewRenderer() {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.toneMapping = AgXToneMapping;
  renderer.toneMappingExposure = 1.05;
  return renderer;
}

export type AssetLight = "Studio" | "Daylight" | "Sunset";
export type AssetAngle = "Perspective" | "Front" | "Side" | "Top";
export type StagePick = (point: ReviewPoint, screenshot?: Blob) => void;

interface ModelSet {
  current: ReviewModel;
  previous?: ReviewModel;
  companions: readonly ReviewModel[];
}

function place(model: ReviewModel, x: number) {
  // Translate an extra parent, never the animated root. One glTF unit remains one metre in both views.
  const wrapper = new Group(), center = model.bounds.getCenter(new Vector3());
  wrapper.position.set(x - center.x, -model.bounds.min.y, -center.z);
  wrapper.add(model.root);
  return wrapper;
}

function humanScale() {
  const figure = new Group(), material = new MeshStandardMaterial({ color: 0x5282ac, roughness: .72 });
  function limb(x: number, y: number, radius: number, length: number) {
    const piece = new Mesh(new CapsuleGeometry(radius, length - 2 * radius, 5, 12), material);
    piece.position.set(x, y, 0);
    figure.add(piece);
  }
  limb(0, 1.16, .169, .73);
  for (const side of [-1, 1]) {
    limb(.097 * side, .45, .074, .9);
    limb(.222 * side, 1.134, .05, .665);
  }
  const head = new Mesh(new SphereGeometry(.131), material);
  head.position.y = 1.669;
  figure.add(head);
  return figure;
}

/** Seek an isolated model root in seconds. Closing releases the mixer, leaving geometry owned by the caller. */
export function clipPlayer(model: Pick<ReviewModel, "root">) {
  const mixer = new AnimationMixer(model.root);
  let active: ReturnType<AnimationMixer["clipAction"]> | undefined;
  return {
    select(clip?: AnimationClip) {
      mixer.stopAllAction();
      active = clip && mixer.clipAction(clip);
      if (active) {
        active.clampWhenFinished = true;
        active.reset().setLoop(LoopOnce, 1).play();
      }
    },
    seek(seconds: number) {
      // Resuming after an exact end-frame scrub must still evaluate the next seek.
      if (active) { active.paused = false; mixer.setTime(seconds); }
    },
    close() {
      mixer.stopAllAction();
      mixer.uncacheRoot(model.root);
    },
  };
}

/** Fit metre-scaled content to the current aspect ratio, including narrow side-by-side views. */
export function frameCamera(camera: PerspectiveCamera, controls: OrbitControls, bounds: Box3, angle: AssetAngle, mode: boolean) {
  const radius = Math.max(.001, bounds.getSize(new Vector3()).length() / 2);
  const distance = radius * 1.06 / Math.sin(Math.atan(Math.tan(camera.fov * Math.PI / 360) * Math.min(1, camera.aspect)));
  controls.target.copy(bounds.getCenter(new Vector3()));
  camera.near = distance / 2000;
  camera.far = distance * 200;
  controls.minDistance = distance / 100;
  controls.maxDistance = distance * 20;
  const offset = { Perspective: [.58, mode ? .62 : .29, 1], Front: [0, 0, 1], Side: [1, 0, 0], Top: [0, 1, .0001] }[angle];
  camera.position.set(offset[0], offset[1], offset[2]).setLength(distance).add(controls.target);
  camera.updateProjectionMatrix();
  controls.update();
}

function drawMark(ctx: CanvasRenderingContext2D, x: number, y: number) {
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, Math.PI * 2);
  ctx.fillStyle = "#0768cd";
  ctx.fill();
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 2;
  ctx.stroke();
}

/**
 * Mount only after validation and decoding. The caller owns decoded models. While idle there is no
 * render loop. Comparison and companion surfaces are passive, so only the exact revision can be marked.
 */
export function createReviewStage(host: HTMLElement, models: ModelSet, options: {
  pick: StagePick;
  selected: (part: number, materialIndex: number) => void;
  frame: (seconds: number, playing: boolean) => void;
  lost: () => void;
}) {
  const { current, previous, companions } = models;
  const renderer = reviewRenderer();
  const canvas = renderer.domElement;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Interactive model. Drag to orbit, scroll to zoom or select a visible part to comment.");
  const overlay = document.createElement("canvas");
  overlay.setAttribute("aria-hidden", "true");
  const marks = overlay.getContext("2d");
  const currentScene = new Scene(), scenes = previous ? [new Scene(), currentScene] : [currentScene];
  const camera = new PerspectiveCamera(38, 1, .01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.cursorStyle = "grab";
  const player = clipPlayer(current), oldPlayer = previous && clipPlayer(previous);
  const ray = new Raycaster();
  const studioBounds = new Box3();
  const gameRoot = new Group();
  const lights: DirectionalLight[] = [];
  let width = 1, height = 1, pane = 1, mode = false, ready = false, closed = false;
  let activeClip = -1, time = 0, duration = 0, playing = false, tick = 0;
  let anchor: ReviewPoint | undefined, token = 0;

  const generator = new PMREMGenerator(renderer), room = new RoomEnvironment();
  const radiance = generator.fromScene(room, .04, .1, 100, { size: 64 });
  generator.dispose();
  room.dispose();
  const gameWidth = Math.max(current.size.x, previous?.size.x ?? 0);
  const figure = humanScale();
  figure.position.x = -gameWidth / 2 - .75;
  gameRoot.add(figure);
  let next = gameWidth / 2;
  for (const model of companions) {
    next += .5;
    gameRoot.add(place(model, next + model.size.x / 2));
    next += model.size.x;
  }
  const gameBounds = new Box3().setFromObject(gameRoot, true);
  const grids: GridHelper[] = [];
  for (const [index, scene] of scenes.entries()) {
    const model = index === 0 && previous ? previous : current;
    const object = place(model, 0);
    studioBounds.expandByObject(object, true);
    scene.environment = radiance.texture;
    const key = new DirectionalLight(), fill = new HemisphereLight(0xf6fbff, 0xd2c8bd, .67);
    lights.push(key);
    scene.add(key, fill, object);
  }
  gameBounds.union(studioBounds);
  const extent = gameBounds.getSize(new Vector3()).length();
  for (const scene of scenes) {
    const divisions = Math.max(10, Math.min(200, Math.ceil(extent) * 2));
    const grid = new GridHelper(divisions, divisions, 0x7093a3, 0x98acb5);
    grid.material.transparent = true;
    grid.material.opacity = .48;
    grid.material.depthWrite = false;
    grid.position.y = -.001;
    scene.add(grid);
    grids.push(grid);
  }
  currentScene.add(gameRoot);
  // An approved companion GLB is never modified or duplicated in memory for the comparison column.
  function showGame(on: boolean) {
    mode = on;
    gameRoot.visible = on;
    for (const grid of grids) grid.visible = on;
  }
  function markPosition() {
    if (!anchor || anchor.objectId === "@scene" ||
      (anchor.time !== undefined && Math.abs(time - anchor.time) > .01)) return;
    const part = current.parts.find(item => item.id === anchor?.objectId);
    if (!part) return;
    const p = part.mesh.localToWorld(new Vector3(...anchor.position)).project(camera);
    if (Math.max(Math.abs(p.x), Math.abs(p.y), Math.abs(p.z)) > 1) return;
    return [(p.x + 1) * pane / 2, (1 - p.y) * height / 2] as const;
  }
  function draw() {
    if (!ready || closed) return;
    renderer.setScissorTest(true);
    for (const [i, scene] of scenes.entries()) {
      const left = i * pane;
      renderer.setViewport(left, 0, pane, height);
      renderer.setScissor(left, 0, pane, height);
      renderer.render(scene, camera);
    }
    marks?.clearRect(0, 0, width, height);
    const point = markPosition();
    if (marks && point) drawMark(marks, width - pane + point[0], point[1]);
  }
  let illumination: AssetLight = "Studio";
  function light(value: AssetLight) {
    illumination = value;
    const evening = value === "Sunset";
    for (const [i, key] of lights.entries()) {
      key.position.set(evening ? 6 : -4, evening ? 2 : 8, 5);
      key.color = new Color(evening ? 0xffaa58 : 0xfffaf3);
      key.intensity = value === "Studio" ? 1.6 : 3.1;
      scenes[i].environmentIntensity = evening ? .21 : .65;
    }
    draw();
  }
  function frame(angle: AssetAngle = "Perspective") {
    const bounds = mode ? gameBounds : studioBounds;
    frameCamera(camera, controls, bounds, angle, mode);
    draw();
  }
  function resize() {
    width = Math.max(2, host.clientWidth);
    height = Math.max(1, host.clientHeight);
    pane = width / scenes.length;
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1, Math.sqrt(4_000_000 / (width * height))));
    renderer.setSize(width, height, false);
    overlay.width = width;
    overlay.height = height;
    camera.aspect = pane / height;
    camera.updateProjectionMatrix();
    if (ready) draw();
    else { ready = true; frame(); }
  }
  function pause() {
    cancelAnimationFrame(tick);
    playing = false;
    options.frame(time, false);
  }
  function seek(seconds: number) {
    time = Math.max(0, Math.min(duration, seconds));
    player.seek(time);
    oldPlayer?.seek(time);
    draw();
  }
  function selectClip(index: number) {
    pause();
    anchor = undefined;
    const item = current.clips[index];
    activeClip = item ? index : -1;
    duration = item?.clip.duration ?? 0;
    player.select(item?.clip);
    oldPlayer?.select(previous?.clips.find(c => c.name === item?.name)?.clip);
    seek(0);
    options.frame(0, false);
  }
  function play() {
    if (playing || !duration) return;
    playing = true;
    anchor = undefined;
    if (time >= duration) seek(0);
    const start = performance.now() - time * 1000;
    let last = 0;
    const advance = (now: number) => {
      if (closed || !playing) return;
      seek((now - start) / 1000);
      if (time >= duration) { pause(); return; }
      if (now - last >= 60) { options.frame(time, true); last = now; }
      tick = requestAnimationFrame(advance);
    };
    options.frame(time, true);
    tick = requestAnimationFrame(advance);
  }
  // Capture only the review pane at the instant the user picked. Later camera movement cannot
  // alter the bytes. A newer pick or disposal invalidates a pending image callback.
  function capture(partIndex: number, materialIndex = 0, position?: Vector3) {
    pause();
    const part = current.parts[partIndex], request = ++token;
    const point: ReviewPoint = {
      objectId: part?.id ?? "@scene",
      position: position?.toArray() ?? [0, 0, 0],
      camera: camera.position.toArray(), target: controls.target.toArray(), view: mode ? "game" : "studio", light: illumination,
      ...(part && { material: partMaterial(part, materialIndex).name }),
      ...(activeClip >= 0 && { clip: current.clips[activeClip].name, time }),
    };
    anchor = point;
    options.selected(partIndex, materialIndex);
    draw();
    const image = document.createElement("canvas");
    const scale = Math.min(1, 1024 / Math.max(pane, height));
    image.width = Math.round(pane * scale);
    image.height = Math.round(height * scale);
    const ctx = image.getContext("2d");
    if (!ctx) { options.pick(point); return; }
    ctx.fillStyle = "#e8eff4";
    ctx.fillRect(0, 0, image.width, image.height);
    ctx.drawImage(canvas, canvas.width - canvas.width / scenes.length, 0, canvas.width / scenes.length, canvas.height,
      0, 0, image.width, image.height);
    ctx.drawImage(overlay, width - pane, 0, pane, height, 0, 0, image.width, image.height);
    image.toBlob(blob => { if (!closed && token === request) options.pick(point, blob ?? undefined); }, "image/png");
  }
  function choosePart(index: number) {
    const part = current.parts[index];
    if (!part) { capture(-1); return; }
    const center = new Box3().setFromObject(part.mesh, true).getCenter(new Vector3());
    capture(index, 0, part.mesh.worldToLocal(center));
  }
  function restore(point: ReviewPoint) {
    token++;
    showGame(point.view === "game");
    light(point.light ?? "Studio");
    frame();
    const index = current.clips.findIndex(clip => clip.name === point.clip);
    selectClip(index);
    seek(point.time ?? 0);
    options.frame(time, false);
    camera.position.fromArray(point.camera);
    controls.target.fromArray(point.target);
    controls.update();
    anchor = point;
    const partIndex = current.parts.findIndex(item => item.id === point.objectId);
    const materials = current.parts[partIndex]?.mesh.material;
    const slot = Array.isArray(materials) && point.material ? materials.findIndex(m => m.name === point.material) : 0;
    options.selected(partIndex, Math.max(slot, 0));
    draw();
    return { index, game: mode, found: partIndex >= 0 || point.objectId === "@scene" };
  }
  let drag: { x: number; y: number; id: number } | undefined;
  function start(e: PointerEvent) {
    drag = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY, id: e.pointerId } : undefined;
  }
  function end(event: PointerEvent) {
    const click = drag;
    drag = undefined;
    if (!click || event.pointerId !== click.id || Math.hypot(click.x - event.clientX, click.y - event.clientY) > 4) return;
    const bounds = canvas.getBoundingClientRect(), x = event.clientX - bounds.left - (width - pane);
    if (x < 0) return;
    ray.setFromCamera(new Vector2(2 * x / pane - 1, 1 - 2 * (event.clientY - bounds.top) / height), camera);
    // A companion or scale figure in front of the model must not select a hidden part behind it.
    const targets = mode ? [current.root, gameRoot] : [current.root];
    const hit = ray.intersectObjects(targets, true).find(item => item.object instanceof Mesh);
    if (!hit) return;
    const index = current.parts.findIndex(part => part.mesh === hit.object);
    if (index >= 0) capture(index, hit.face?.materialIndex, hit.object.worldToLocal(hit.point));
  }
  const resizeObserver = new ResizeObserver(resize);
  host.replaceChildren(canvas, overlay);
  showGame(companions.length > 0);
  light("Studio");
  resize();
  controls.addEventListener("change", draw);
  canvas.addEventListener("pointerdown", start);
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("webglcontextlost", options.lost);
  resizeObserver.observe(host);
  return {
    capture, choosePart, restore, selectClip, pause, play, light, frame,
    clearSelection() {
      token++;
      anchor = undefined;
      options.selected(-1, 0);
      draw();
    },
    scrub(seconds: number) { pause(); seek(seconds); options.frame(time, false); },
    game(value: boolean) { showGame(value); frame(); },
    zoom(inward: boolean) { if (inward) controls.dollyIn(.82); else controls.dollyOut(.82); controls.update(); },
    turn(radians: number) { controls.rotateLeft(radians); controls.update(); },
    close() {
      if (closed) return;
      closed = true;
      cancelAnimationFrame(tick);
      resizeObserver.disconnect();
      canvas.removeEventListener("pointerdown", start);
      canvas.removeEventListener("pointerup", end);
      canvas.removeEventListener("webglcontextlost", options.lost);
      controls.removeEventListener("change", draw);
      controls.dispose();
      player.close();
      oldPlayer?.close();
      disposeScene([figure, ...grids]);
      radiance.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      overlay.remove();
    },
  };
}
