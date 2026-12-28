/** Draw and pick local scene instances. Prototypes own shared geometry and textures, each instance owns its pose and finishes. */
import {
  Box3, Box3Helper, Color, DirectionalLight, GridHelper, Group, HemisphereLight, MathUtils, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PerspectiveCamera, Plane, PMREMGenerator, Raycaster, Scene, SkinnedMesh, Vector2, Vector3,
  type Material, type Texture,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { clipPlayer, frameCamera, reviewRenderer, type AssetAngle } from "./asset-review-stage.js";
import { disposeScene, type ReviewModel } from "./asset-glb.js";
import { maxCoordinate, type Layout, type Placement } from "./scene-layout.js";

export type SceneFiles = { models: Map<string, ReviewModel>; textures: Map<string, Texture> };
type Surface = MeshStandardMaterial | MeshBasicMaterial;
type Point = { x: number; z: number };

const sheen = { Matte: [0, .92], Satin: [.12, .34], Metal: [.93, .24] };

/** Clone skeletons and surfaces without copying GPU meshes. Place from the rest bounds with the animation root left intact. */
export function sceneInstance(model: ReviewModel) {
  const object = new Group(), pivot = new Group();
  const root = clone(model.root) as Group;
  const surfaces = new Map<Surface, { original: Surface; uv: boolean }>();
  const copy = (material: Material, uv: boolean) => {
    if (!(material instanceof MeshStandardMaterial || material instanceof MeshBasicMaterial)) return material;
    const isolated = material.clone();
    surfaces.set(isolated, { original: material, uv });
    return isolated;
  };
  root.traverse(node => {
    if (!(node instanceof Mesh)) return;
    const uv = node.geometry.hasAttribute("uv");
    node.material = Array.isArray(node.material) ? node.material.map(material => copy(material, uv)) : copy(node.material, uv);
  });
  const center = model.bounds.getCenter(new Vector3());
  pivot.position.set(-center.x, -model.bounds.min.y, -center.z);
  pivot.add(root);
  object.add(pivot);
  const player = clipPlayer({ root });
  let active = -1;
  return {
    object, model,
    update(item: Placement, image?: Texture) {
      object.position.set(item.x, item.y, item.z);
      object.rotation.set(MathUtils.degToRad(item.pitch), MathUtils.degToRad(item.yaw), MathUtils.degToRad(item.roll));
      object.scale.setScalar(item.scale);
      for (const [surface, { original, uv }] of surfaces) {
        surface.color.copy(original.color);
        if (item.tint) surface.color.set(item.tint);
        const map = item.texture === "None" ? null : (uv && image) || original.map;
        if (surface.map !== map) { surface.map = map; surface.needsUpdate = true; }
        if (surface instanceof MeshStandardMaterial && original instanceof MeshStandardMaterial) {
          const [metal, rough] = item.finish === "Original" ? [original.metalness, original.roughness] : sheen[item.finish];
          surface.metalness = metal;
          surface.roughness = rough;
        }
      }
      if (active !== item.clip) {
        active = item.clip;
        player.select(model.clips[active]?.clip);
      }
    },
    seek(time: number) { if (active >= 0) player.seek(Math.min(time, model.clips[active].clip.duration)); },
    close() {
      object.removeFromParent();
      player.close();
      root.traverse(node => { if (node instanceof SkinnedMesh) node.skeleton.dispose(); });
      for (const material of surfaces.keys()) material.dispose();
    },
  };
}

type Events = { select: (index: number) => void; move: (index: number, position: Point) => void; lost: () => void };

/** Mount one on-demand stage. The caller owns all source files and the playback clock, and must close before releasing them. */
export function createSceneStage(host: HTMLElement, events: Events) {
  const renderer = reviewRenderer();
  const canvas = renderer.domElement;
  const scene = new Scene();
  const objects: ReturnType<typeof sceneInstance>[] = [];
  const camera = new PerspectiveCamera(38, 1, .01, 1000);
  const controls = new OrbitControls(camera, canvas);
  const key = new DirectionalLight(), grid = new GridHelper(100, 100, 0x59839a, 0x97aaba);
  const selection = new Box3Helper(new Box3(), new Color(0x2782e0));
  const room = new RoomEnvironment(), generator = new PMREMGenerator(renderer);
  const light = generator.fromScene(room, .04, .1, 100, { size: 64 });
  room.dispose();
  generator.dispose();
  scene.environment = light.texture;
  grid.material.transparent = true;
  grid.material.opacity = .45;
  grid.material.depthWrite = false;
  grid.position.y = -.001;
  selection.visible = false;
  scene.add(grid, selection, key, new HemisphereLight(0xf6fbff, 0xd2c8bd, .67));
  let closed = false, selected = -1, ready = false;
  let drag: { index: number; x: number; z: number; y: number; id: number } | undefined;
  function draw() {
    if (!closed) renderer.render(scene, camera);
  }
  function frame(angle: AssetAngle = "Perspective") {
    const bounds = new Box3();
    for (const { object } of objects) bounds.expandByObject(object);
    if (bounds.isEmpty()) bounds.set(new Vector3(-2, 0, -2), new Vector3(2, 1, 2));
    frameCamera(camera, controls, bounds, angle, true);
    draw();
  }
  function resize() {
    const width = Math.max(1, host.clientWidth), height = Math.max(1, host.clientHeight);
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1, Math.sqrt(4_000_000 / (width * height))));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (ready) draw();
    else { ready = true; frame(); }
  }
  function seek(seconds: number) {
    for (const instance of objects) instance.seek(seconds);
    selection.visible = !!objects[selected];
    if (selection.visible) selection.box.setFromObject(objects[selected].object);
    draw();
  }
  function update(layout: Layout, files: SceneFiles, index: number, seconds: number) {
    const models = layout.objects.map(item => files.models.get(item.assetId)!);
    if (models.reduce((sum, model) => sum + model.triangles, 0) > 6_000_000 ||
        models.reduce((sum, model) => sum + model.parts.length, 0) > 16384)
      throw new Error("This scene is too detailed. Remove a copy or use a smaller model.");
    for (const [i, item] of layout.objects.entries()) {
      if (item.clip >= models[i].clips.length) throw new Error("A saved animation is unavailable. Choose another clip.");
    }
    const changed = objects.length !== models.length || models.some((model, i) => objects[i]?.model !== model);
    if (changed) drag = undefined;
    while (objects.length > models.length) objects.pop()!.close();
    for (const [i, item] of layout.objects.entries()) {
      if (objects[i]?.model !== models[i]) {
        objects[i]?.close();
        objects[i] = sceneInstance(models[i]);
        scene.add(objects[i].object);
      }
      objects[i].update(item, typeof item.texture === "object" ? files.textures.get(item.texture.assetId) : undefined);
    }
    selected = index;
    const evening = layout.light === "Sunset";
    key.position.set(evening ? 6 : -4, evening ? 2 : 8, 5);
    key.color.setHex(evening ? 0xffaa58 : 0xfffaf3);
    key.intensity = layout.light === "Studio" ? 1.6 : 3.1;
    scene.environmentIntensity = evening ? .21 : .65;
    seek(seconds);
    if (changed) frame();
  }

  const ray = new Raycaster();
  function cast(x: number, y: number) {
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(new Vector2((x - rect.left) * 2 / rect.width - 1, 1 - (y - rect.top) * 2 / rect.height), camera);
  }
  // Keep the pointer on the horizontal plane through the original grab, so the object never jumps under the cursor.
  function ground(x: number, y: number, elevation = 0) {
    cast(x, y);
    return ray.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -elevation), new Vector3());
  }
  function start(e: PointerEvent) {
    if (drag || !e.isPrimary || e.button !== 0 || host.closest("fieldset:disabled")) return;
    cast(e.clientX, e.clientY);
    const hit = ray.intersectObjects(objects.map(item => item.object), true).find(item => item.object instanceof Mesh);
    if (!hit) return;
    let parent = hit.object;
    while (parent.parent && parent.parent !== scene) parent = parent.parent;
    const index = objects.findIndex(item => item.object === parent);
    if (index < 0) return;
    e.stopImmediatePropagation();
    canvas.setPointerCapture(e.pointerId);
    drag = { index, x: parent.position.x - hit.point.x, z: parent.position.z - hit.point.z, y: hit.point.y, id: e.pointerId };
    events.select(index);
    host.focus({ preventScroll: true });
  }
  function move(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId || host.closest("fieldset:disabled")) return;
    const at = ground(e.clientX, e.clientY, drag.y);
    if (at && Math.max(Math.abs(at.x + drag.x), Math.abs(at.z + drag.z)) <= maxCoordinate)
      events.move(drag.index, { x: +((at.x + drag.x).toFixed(3)), z: +((at.z + drag.z).toFixed(3)) });
  }
  function end(e: PointerEvent) { if (e.pointerId === drag?.id) drag = undefined; }

  const observer = new ResizeObserver(resize);
  const listeners = new AbortController();
  const signal = listeners.signal;
  canvas.addEventListener("pointerdown", start, { capture: true, signal });
  canvas.addEventListener("pointermove", move, { signal });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
    canvas.addEventListener(type, end, { signal });
  canvas.addEventListener("webglcontextlost", events.lost, { signal });
  controls.addEventListener("change", draw);
  host.replaceChildren(canvas);
  observer.observe(host);
  resize();
  return {
    frame, update, ground, seek,
    zoom(inward: boolean) { if (inward) controls.dollyIn(.82); else controls.dollyOut(.82); controls.update(); },
    close() {
      if (closed) return;
      closed = true;
      listeners.abort();
      observer.disconnect();
      controls.removeEventListener("change", draw);
      controls.dispose();
      for (const object of objects) object.close();
      disposeScene([grid, selection]);
      light.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
