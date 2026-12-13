/** Decode one self-contained, sealed glTF binary. The review surface never opens a project’s viewer or resolves external resources. */
import {
  Box3, BufferGeometry, Group, LoadingManager, Material, Mesh, MeshStandardMaterial, Object3D, SkinnedMesh,
  Texture, TextureLoader, Vector3, type AnimationClip,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const invalid = (): never => { throw new Error("ASSET_REVIEW_GLB_INVALID"); };

/**
 * Require exactly one embedded binary chunk. Preflight before loading so a disguised JSON or second
 * chunk cannot introduce another source. Limit expanded metadata, scene graph depth and GPU allocations.
 */
export function inspectGlb(bytes: ArrayBuffer): void {
  const data = new DataView(bytes);
  const word = (at: number) => data.getUint32(at, true);
  if (bytes.byteLength < 32 || word(0) !== 0x46546c67 || word(4) !== 2 || word(8) !== bytes.byteLength ||
      word(16) !== 0x4e4f534a) invalid();
  const length = word(12), bin = 20 + length;
  if (length % 4 || length > 4 * 1024 * 1024 || bin + 8 > bytes.byteLength ||
      word(bin + 4) !== 0x004e4942 || bin + 8 + word(bin) !== bytes.byteLength) invalid();
  const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes, 20, length)), (key, value) => {
    // Includes URI fields inside extensions. No data URLs, files, object URLs or network addresses from the GLB.
    if (["uri", "__proto__", "constructor", "prototype", "KHR_draco_mesh_compression", "EXT_meshopt_compression",
      "EXT_mesh_gpu_instancing", "KHR_texture_basisu"].includes(key)) invalid();
    return value;
  });
  if (json?.asset?.version !== "2.0" || !Array.isArray(json.buffers) || json.buffers.length !== 1 ||
      json.buffers[0].byteLength > word(bin) || !Array.isArray(json.nodes) || json.nodes.length > 8192) invalid();
  const images = json.images ?? [];
  if (!Array.isArray(images) || images.length > 128) invalid();
  for (const image of images) {
    if (!Number.isSafeInteger(image.bufferView) || !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) invalid();
  }
  let expanded = 0;
  const components = new Map([["SCALAR", 1], ["VEC2", 2], ["VEC3", 3], ["VEC4", 4], ["MAT2", 4], ["MAT3", 9], ["MAT4", 16]]);
  for (const accessor of json.accessors ?? []) {
    if (!Number.isSafeInteger(accessor.count) || accessor.count < 1) invalid();
    expanded += accessor.count * (components.get(accessor.type) ?? invalid()) * 4;
    if (expanded > 256 * 1024 * 1024) invalid();
  }
  // Views may alias. Reject deceptively small binaries that would copy the same buffer unboundedly.
  let copied = 0;
  for (const view of json.bufferViews ?? []) {
    const offset = view.byteOffset ?? 0;
    if (view.buffer !== 0 || !Number.isSafeInteger(view.byteLength) || view.byteLength <= 0 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset + view.byteLength > word(bin)) invalid();
    copied += view.byteLength;
    if (copied > 256 * 1024 * 1024) invalid();
  }
  for (const scene of json.scenes ?? []) {
    const seen = new Set<number>();
    function visit(index: number, depth: number) {
      if (!Number.isInteger(index) || !json.nodes[index] || seen.has(index) || depth > 128) invalid();
      seen.add(index);
      for (const child of json.nodes[index].children ?? []) visit(child, depth + 1);
    }
    for (const index of scene.nodes ?? []) visit(index, 0);
  }
}

function label(value: unknown) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 128) : "";
}

function unique(value: string, used: Set<string>) {
  let id = value;
  for (let index = 2; used.has(id); index++) id = value.slice(0, 114) + " (" + index + ")";
  used.add(id);
  return id;
}

export interface ModelPart {
  readonly id: string;
  readonly name: string;
  readonly mesh: Mesh;
}

export interface ReviewModel {
  readonly root: Group;
  readonly bounds: Box3;
  readonly size: Vector3;
  readonly parts: readonly ModelPart[];
  readonly clips: readonly { name: string; clip: AnimationClip }[];
  readonly triangles: number;
  readonly dispose: () => void;
}

/** Surface the picked material only. Capture human-readable details separately from the stable part ID. */
export function partMaterial(part: ModelPart, index = 0) {
  const material = Array.isArray(part.mesh.material) ? part.mesh.material[index] : part.mesh.material;
  const name = label(material?.name) || material?.type || "Material";
  const finish = material instanceof MeshStandardMaterial
    ? "#" + material.color.getHexString() + " · Metal " + Math.round(material.metalness * 100) +
      "% · Roughness " + Math.round(material.roughness * 100) + "%" : undefined;
  return { name, finish };
}

/** Dispose each resource once, including unused scenes, bone textures and any textures shared across meshes. */
export function disposeScene(roots: readonly Object3D[]) {
  const resources = new Set<Material | BufferGeometry | Texture>();
  for (const root of roots) root.traverse(node => {
    if (node instanceof SkinnedMesh) node.skeleton.dispose();
    if ("geometry" in node && node.geometry instanceof BufferGeometry) resources.add(node.geometry);
    if (!("material" in node)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (!(material instanceof Material)) continue;
      resources.add(material);
      for (const texture of Object.values(material)) if (texture instanceof Texture) resources.add(texture);
    }
  });
  for (const item of resources) item.dispose();
}

/** Load only a sealed GLB. No parser gets a base URL, and textures must come from this parser’s binary chunk. */
export async function openReviewModel(bytes: ArrayBuffer): Promise<ReviewModel> {
  inspectGlb(bytes);
  const urls = new Set<string>();
  let finished = false;
  const manager = new LoadingManager().setURLModifier(value => {
    if (!value.startsWith("blob:")) invalid();
    // A parallel image may finish creating its blob after another dependency failed.
    if (finished) { URL.revokeObjectURL(value); invalid(); }
    urls.add(value);
    return value;
  });
  let failed = false;
  manager.onError = () => { failed = true; };
  const loader = new GLTFLoader(manager);
  // img-src permits the embedded texture blob. ImageBitmapLoader's fetch would depend on connect-src.
  loader.register(parser => {
    parser.textureLoader = new TextureLoader(manager);
    return { name: "ORCHESTRA_embedded_images" };
  });
  let closed = false;
  const result = await loader.parseAsync(bytes, "").finally(() => {
    finished = true;
    for (const url of urls) URL.revokeObjectURL(url);
  });
  try {
    const parts: ModelPart[] = [], ids = new Set(["@scene"]), names = new Set<string>();
    let triangles = 0;
    result.scene.traverse(node => {
      if (!(node instanceof Mesh)) return;
      let authored = "";
      for (let p: Object3D | null = node; p && !authored; p = p.parent) authored = label(p.userData.orchestraId);
      const name = label(node.name) || "Mesh " + (parts.length + 1);
      // Blender gives built-in nodes generic names such as Part_01. Match the picker to the saved feedback anchor.
      const id = unique(authored || name, ids);
      parts.push({ id, name: id, mesh: node });
      triangles += Math.floor((node.geometry.index?.count ?? node.geometry.getAttribute("position").count) / 3);
    });
    const clips = result.animations.filter(clip => Number.isFinite(clip.duration) && clip.duration > 0)
      .map((clip, index) => ({ name: unique(label(clip.name) || "Clip " + (index + 1), names), clip }));
    if (failed || !parts.length || !triangles || triangles > 6_000_000) invalid();
    const bounds = new Box3().setFromObject(result.scene, true);
    const size = bounds.getSize(new Vector3());
    if (bounds.isEmpty() || !Number.isFinite(size.length()) || size.length() <= 0) invalid();
    return { root: result.scene, bounds, size, parts, clips, triangles, dispose: () => {
      if (closed) return;
      closed = true;
      disposeScene(result.scenes);
    } };
  } catch (error) {
    disposeScene(result.scenes);
    throw error;
  }
}
