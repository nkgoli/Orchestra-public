/** Browser entry for the self-contained 3D export. The exporter embeds the verified model and view as base64. */
import * as T from "three";
import { GLTFLoader } from "three/loader";

const bytes = str => Uint8Array.from(atob(str), ch => ch.charCodeAt(0));
const view = JSON.parse(new TextDecoder().decode(bytes("VIEW_DATA")));
document.title = document.querySelector("h1").textContent = view.title;
// Decode packed GLB textures in memory under the same network-free policy on disk and in Preview.
const loader = new GLTFLoader();
loader.register(parser => ({
  name: "OrchestraEmbeddedMaps",
  async loadTexture(index) {
    const { source, sampler } = parser.json.textures[index];
    const image = parser.json.images[source];
    if (!Number.isInteger(image.bufferView) || !["image/png", "image/jpeg"].includes(image.mimeType))
      throw new Error("Expected an embedded texture");
    const data = await parser.getDependency("bufferView", image.bufferView);
    const bitmap = await createImageBitmap(new Blob([data], { type: image.mimeType }),
      { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    const texture = new T.Texture(bitmap), state = parser.json.samplers?.[sampler];
    const wrap = value => value === 33071 ? T.ClampToEdgeWrapping : value === 33648 ? T.MirroredRepeatWrapping : T.RepeatWrapping;
    texture.wrapS = wrap(state?.wrapS);
    texture.wrapT = wrap(state?.wrapT);
    texture.flipY = false;
    texture.needsUpdate = true;
    parser.associations.set(texture, { textures: index });
    return texture;
  },
}));
const gltf = await loader.parseAsync(bytes("MODEL_DATA").buffer, "");
const clip = gltf.animations.find(c => c.name === view.activeClip) ?? gltf.animations[0];
const mixer = clip && new T.AnimationMixer(gltf.scene);
if (clip) mixer.clipAction(clip).play();
const canvas = document.querySelector("canvas");
const renderer = new T.WebGLRenderer({ canvas, antialias: true });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFShadowMap;
renderer.toneMapping = T.AgXToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new T.Scene();
scene.background = new T.Color(view.background);
scene.add(gltf.scene);
const { fog = 0, colors = [], intensity = 1, rotation = 0 } = view.environment ?? {};
if (fog) scene.fog = new T.FogExp2(view.background, fog / view.camera.distance);
gltf.scene.traverse(node => {
  if (node.isMesh) node.castShadow = node.receiveShadow = true;
});
const { distance, fov, target: [x, y, z] } = view.camera;
const target = new T.Vector3(x, z, -y);
const camera = new T.PerspectiveCamera(fov, 1, distance / 1000, distance * 100);
if (view.ground) {
  const floor = new T.Mesh(new T.PlaneGeometry(distance * 80, distance * 80),
    new T.MeshStandardMaterial({ color:view.ground, roughness:0.68 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(x, 0, -y);
  floor.receiveShadow = true;
  scene.add(floor);
}

function light(direction, color, intensity, shadow = false) {
  const key = new T.DirectionalLight(color, intensity);
  key.position.copy(target).addScaledVector(new T.Vector3(...direction), distance);
  key.position.sub(target).applyAxisAngle(new T.Vector3(0, 1, 0), T.MathUtils.degToRad(rotation)).add(target);
  key.target.position.copy(target);
  if (shadow) {
    key.castShadow = true;
    key.shadow.mapSize.setScalar(view.simplify ? 1024 : 2048);
    key.shadow.normalBias = distance * 0.001;
    key.shadow.bias = -0.00015;
    const r = distance * 0.8;
    Object.assign(key.shadow.camera, { left:-r, right:r, top:r, bottom:-r, near:0.01, far:distance * 3 });
    key.shadow.camera.updateProjectionMatrix();
  }
  scene.add(key, key.target);
}
light([-0.58, 0.92, 0.68], colors[0] ?? 0xfff1de, intensity * 4.8, true);
light([0.66, 0.34, 0.27], colors[1] ?? 0xd4e5ff, intensity * 1.7);
light([0.25, 0.64, -0.75], colors[2] ?? 0xe9f6ff, intensity * 3.4);
scene.add(new T.HemisphereLight(0xe5edff, 0x7e8ba3, 0.8));

// A local studio reflection map gives metals a sky and broad highlights, even with no floor.
const pixels = new Uint8Array(256 * 128 * 4);
for (let row = 0; row < 128; row++) {
  for (let col = 0; col < 256; col++) {
    const glow = (cx, cy, dx, dy) => Math.exp(-(((cx - col) / dx) ** 2 + ((cy - row) / dy) ** 2));
    const strength = 18 + 50 * row / 128 + 190 * glow(55, 77, 24, 30) + 180 * glow(184, 90, 40, 12);
    const i = (row * 256 + col) * 4;
    pixels.set([strength * 0.92, strength * 0.95, strength, 255], i);
  }
}
const studio = new T.DataTexture(pixels, 256, 128);
studio.mapping = T.EquirectangularReflectionMapping;
studio.needsUpdate = true;
scene.environment = studio;
scene.environmentIntensity = 0.7;

const play = document.querySelector("#play");
const action = clip ? "motion" : "orbit";
play.textContent = "Play " + action;
let angle, elevation, radius, frame, playing = false, previous = 0;
function draw() {
  camera.position.setFromSphericalCoords(radius, Math.PI / 2 - elevation, angle).add(target);
  camera.lookAt(target);
  renderer.render(scene, camera);
}
function tick(time) {
  if (!playing) return;
  const delta = Math.min(time - previous, 100) / 1000;
  mixer?.update(delta);
  angle += 2 * Math.PI * delta / view.duration;
  previous = time;
  draw();
  frame = requestAnimationFrame(tick);
}
function animate(enabled) {
  if (enabled === playing) return;
  cancelAnimationFrame(frame);
  playing = enabled;
  play.textContent = (playing ? "Pause " : "Play ") + action;
  play.setAttribute("aria-pressed", playing);
  if (playing) {
    previous = performance.now();
    frame = requestAnimationFrame(tick);
  }
}
function reset() {
  animate(false);
  mixer?.setTime(0);
  angle = T.MathUtils.degToRad(view.camera.azimuth);
  elevation = T.MathUtils.degToRad(view.camera.elevation);
  radius = distance;
  draw();
}
function resize() {
  renderer.setPixelRatio(Math.min(devicePixelRatio, view.simplify ? 1.25 : 2));
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  const fit = Math.max(1, Math.min(1, view.width / view.height) / camera.aspect);
  camera.fov = T.MathUtils.radToDeg(2 * Math.atan(fit * Math.tan(T.MathUtils.degToRad(fov) / 2)));
  camera.updateProjectionMatrix();
}
play.onclick = () => animate(!playing);
document.querySelector("#reset").onclick = reset;
canvas.onpointerdown = e => { animate(false); canvas.setPointerCapture(e.pointerId); };
canvas.onpointermove = e => {
  if (!canvas.hasPointerCapture(e.pointerId)) return;
  angle -= e.movementX * 0.008;
  elevation = T.MathUtils.clamp(elevation + e.movementY * 0.008, -1.55, 1.55);
  draw();
};
canvas.onwheel = e => {
  e.preventDefault();
  radius = T.MathUtils.clamp(radius * Math.exp(e.deltaY * 0.001), distance * 0.08, distance * 5);
  draw();
};
window.onkeydown = e => {
  if (e.code === "KeyR") reset();
  if (e.code === "Space" && e.target.tagName !== "BUTTON") { e.preventDefault(); animate(!playing); }
};
window.onresize = () => { resize(); draw(); };
resize();
reset();
document.querySelector("p").remove();
