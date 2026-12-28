/** UI-160: exercise the offline GLB boundary and the exact identity offered to the review UI. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import type { ReviewAsset } from "@orchestra/schemas/wire/artifact-review";
import { AssetLibrary } from "../AssetLibrary.js";
import { ModelReference } from "../ModelReference.js";
import { initialTransform, layoutSources, maxInstances, sceneRequest, sceneSources, type Layout, type Placement } from "../scene-layout.js";
import { sceneInstance } from "../scene-stage.js";
import { ArtifactInspector } from "../ArtifactInspector.js";
import AssetViewport from "../AssetViewport.js";
import { inspectGlb, openReviewModel, partMaterial } from "../asset-glb.js";

function fixture(patch: Record<string, unknown> = {}) {
  const vertices = new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const json = JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ byteLength: vertices.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 8 },
      { buffer: 0, byteOffset: 44, byteLength: 24 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0] },
      { bufferView: 1, componentType: 5126, count: 2, type: "SCALAR" },
      { bufferView: 2, componentType: 5126, count: 2, type: "VEC3" },
    ],
    materials: [{ name: "Gold", pbrMetallicRoughness: { metallicFactor: .4, roughnessFactor: .7 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0, name: "Helmet", extras: { orchestraId: "helmet-shell" } }],
    scenes: [{ nodes: [0] }], scene: 0, animations: [{
      name: "Lift", samplers: [{ input: 1, output: 2 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
    }], ...patch,
  });
  const bytes = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
  const data = new ArrayBuffer(28 + bytes.length + vertices.byteLength);
  new Uint32Array(data, 0, 5).set([0x46546c67, 2, data.byteLength, bytes.length, 0x4e4f534a]);
  new Uint8Array(data, 20, bytes.length).set(bytes);
  new Uint32Array(data, 20 + bytes.length, 2).set([vertices.byteLength, 0x004e4942]);
  new Float32Array(data, 28 + bytes.length).set(vertices);
  return data;
}

/** A malformed revision cannot start a renderer, silently substitute another model or fetch resources. */
export async function checkAssetViewport() {
  await assertUICase("UI-160: inspect a self-contained model and retain authored identity, scale and animation", async () => {
    const model = await openReviewModel(fixture());
    try {
      expect(model.parts.map(part => part.id)).toEqual(["helmet-shell"]);
      expect(model.parts[0].name).toBe("helmet-shell");
      expect(model.size.toArray()).toEqual([1, 2, 0]);
      expect(model.triangles).toBe(1);
      expect(partMaterial(model.parts[0]).name).toBe("Gold");
      expect(partMaterial(model.parts[0]).finish).toContain("Metal 40% · Roughness 70%");
      expect(model.clips[0].name).toBe("Lift");
      expect(model.clips[0].clip.duration).toBe(1);
    } finally { model.dispose(); }
    for (const unsafe of [
      fixture({ images: [{ uri: "https://example.invalid/file.png" }] }),
      fixture({ images: [{ uri: "blob:opaque" }] }),
      fixture({ buffers: [{ uri: "file:///private", byteLength: 1 }] }),
      fixture({ images: [{ bufferView: 0, mimeType: "image/svg+xml" }] }),
      fixture({ accessors: [{ type: "MAT4", count: 2 ** 30 }] }),
      fixture({ nodes: [{ children: [0] }] }),
      fixture().slice(0, -1),
    ]) expect(() => inspectGlb(unsafe)).toThrow();
  }, { before: [], after: [] });


  await assertUICase("UI-160: layouts bind the approved versions, reject foreign fields and isolate duplicate materials and clips", async () => {
    const source = { workItemId: "t", submissionId: "s", outputRevision: "a".repeat(64), revision: 1, createdAt: "2026-12-01",
      sha256: "b".repeat(64), path: "model.glb" };
    const asset: ReviewAsset = { id: "cube", name: "Cube", kind: "model3d", category: "prop", feedback: [], approvedRevision: 1,
      revisions: [source, { ...source, revision: 2, path: "draft.glb" }] };
    const image: ReviewAsset = { ...asset, kind: "image", id: "oak", revisions: [{ ...source, path: "oak.png" }] };
    const sources = sceneSources([asset, image, { ...asset, id: "local", approvedRevision: undefined, oneShotRevision: 1 },
      { ...asset, id: "rejected", rejectedRevisions: [1] }]);
    expect(sources.map(s => s.pin.assetId)).toEqual(["cube", "oak"]);
    const item: Placement = { ...sources[0].pin, ...initialTransform, clip: 0, tint: "#123456", finish: "Metal", texture: sources[1].pin };
    const layout: Layout = { format: "orchestra-scene-v1", light: "Sunset", objects: [item, { ...item, z: 3 }] };
    expect(layoutSources(JSON.parse(JSON.stringify(layout)), sources)).toEqual(sources);
    const request = sceneRequest(layout, [asset, image], "Move the light");
    expect(request).toContain("Move the light");
    expect(request).not.toContain("model.glb");
    expect(JSON.parse(request.split("\n\n")[1]).reviewedAssets).toEqual([
      { assetId: "cube", revision: 1, purpose: "implementation" }, { assetId: "oak", revision: 1, purpose: "implementation" },
    ]);
    for (const invalid of [{ x: Infinity }, { yaw: 370 }, { scale: 0 }, { tint: "url()" }, { clip: 1.2 }, { path: "other.glb" },
      { revision: 2 }, { sha256: "f".repeat(64) }, { texture: { ...sources[1].pin, uri: "other" } }, { assetId: "oak" }]) {
      expect(() => layoutSources({ ...layout, objects: [{ ...item, ...invalid }] }, sources)).toThrow();
    }
    expect(() => layoutSources({ ...layout, objects: Array(maxInstances + 1).fill(item) }, sources)).toThrow();
    expect(() => sceneRequest(layout, [asset, { ...image, approvedRevision: undefined }], "")).toThrow(/texture/u);
    expect(() => sceneRequest(layout, [{ ...asset, approvedRevision: 2 }, image], "")).toThrow(/model version/u);

    const prototype = await openReviewModel(fixture());
    const first = sceneInstance(prototype), copy = sceneInstance(prototype);
    try {
      first.update(item);
      copy.update({ ...item, clip: -1, tint: "", finish: "Original", z: 3 });
      first.seek(.5);
      const part = (instance: typeof first) => instance.object.children[0].children[0].children[0] as typeof prototype.parts[0]["mesh"];
      const surface = (instance: typeof first) => partMaterial({ ...prototype.parts[0], mesh: part(instance) });
      expect(surface(first).finish).toContain("#123456 · Metal 93%");
      expect(surface(copy)).toEqual(partMaterial(prototype.parts[0]));
      expect(part(first).geometry).toBe(part(copy).geometry);
      expect(part(first).position.y).toBeCloseTo(.5);
      expect(part(copy).position.y).toBe(0);
      expect(copy.object.position.z).toBe(3);
      first.update({ ...item, clip: -1, tint: "", finish: "Original" });
      expect(surface(first)).toEqual(surface(copy));
    } finally { first.close(); copy.close(); prototype.dispose(); }
  }, { before: [], after: [] });

  await assertUICase("UI-160: scene copies survive failed imports with unsaved edits, and stale approval stops Chat", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const bytes = fixture(), feedback = vi.fn(async (_message: string) => true);
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
    const file = { revision: 1, workItemId: "t", submissionId: "s", outputRevision: "f".repeat(64), path: "model.glb", sha256, createdAt: "" };
    const model: ReviewAsset = { id: "helmet", name: "Helmet", kind: "model3d", category: "prop", feedback: [],
      revisions: [file], approvedRevision: 1 };
    const other = { ...model, id: "other", name: "Other", revisions: [{ ...file, path: "other.glb" }] };
    const library = { assets: [model, other, { ...model, name: "Draft", id: "draft", approvedRevision: undefined, oneShotRevision: 1 }],
      candidates: [], version: 1 };
    const client = { file: vi.fn(async () => bytes), decide: vi.fn(), list: vi.fn(async () => library) };
    const close = vi.fn();
    const update = vi.fn((_layout: Layout) => {});
    vi.doMock("../scene-stage.js", () => ({ createSceneStage: () => ({ update, seek: vi.fn(), close }) }));
    const button = (name: string) => [...element.querySelectorAll("button")].find(b => b.textContent?.includes(name))!;
    const click = async (name: string) => act(async () => { button(name).click(); await vi.dynamicImportSettled(); });
    try {
      await act(async () => root.render(<AssetLibrary library={library} client={client} feedback={feedback}
        open={vi.fn()} inspect={vi.fn()} request={vi.fn()} save={vi.fn()} />));
      await click("3D Studio");
      expect(element.querySelector(".sc-models")?.textContent).not.toContain("Draft");
      await click("Helmet");
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        expect(button("Save layout").disabled).toBe(false);
      });
      await click("Duplicate");
      await act(async () => { element.querySelector(".av-stage")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true })); });
      expect(client.file).toHaveBeenCalledTimes(1);
      expect(feedback).not.toHaveBeenCalled();
      const fileInput = element.querySelector<HTMLInputElement>('[aria-label="Open 3D layout"]')!;
      const original = update.mock.lastCall![0];
      const open = async (patch: Partial<Placement>) => {
        const text = JSON.stringify({ ...original, objects: [{ ...original.objects[0], ...patch }] });
        Object.defineProperty(fileInput, "files", { configurable: true, value: [{ size: text.length, text: async () => text }] });
        await act(async () => { fileInput.dispatchEvent(new Event("change", { bubbles: true })); });
        await vi.waitFor(async () => {
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
          expect(element.querySelector(".sc-studio:disabled")).toBeNull();
          expect(button("Save layout").disabled).toBe(false);
        });
      };
      const unchanged = () => {
        expect(element.querySelector('[role="alert"]')?.textContent).toContain("current layout is unchanged");
        expect(update.mock.lastCall![0]).toEqual(original);
        expect(element.querySelector<HTMLSelectElement>(".ar-form select")?.value).toBe("1");
      };
      // Same valid pin, missing embedded clip. No new decode should be necessary.
      await open({ clip: 99 });
      unchanged();
      expect(element.textContent).toContain("saved animation is unavailable");
      expect(client.file).toHaveBeenCalledTimes(1);
      client.file.mockResolvedValueOnce(new ArrayBuffer(0));
      await open({ assetId: other.id });
      unchanged();
      expect(client.file).toHaveBeenCalledTimes(2);
      update.mockImplementationOnce(() => { throw new Error("Render failed"); });
      await open({ x: 9 });
      unchanged();

      client.list.mockResolvedValueOnce({ ...library, assets: [] });
      await click("Send scene");
      expect(feedback).not.toHaveBeenCalled();
      expect(element.querySelector('[role="alert"]')?.textContent).toContain("approved versions");
      await click("Send scene");
      const draft = JSON.parse(feedback.mock.calls[0][0].split("\n\n")[1]);
      expect(draft.layout.objects.map((o: Placement) => o.z)).toEqual([0, 1]);
      expect(client.decide).not.toHaveBeenCalled();
      expect(button("Sent to Manager").disabled).toBe(true);
      await open({ x: 7, assetId: other.id, clip: 0 });
      expect(element.querySelector('[role="alert"]')).toBeNull();
      expect(update.mock.lastCall![0].objects).toEqual([{ ...original.objects[0], x: 7, assetId: other.id, clip: 0 }]);
      expect(feedback).toHaveBeenCalledTimes(1);
      await click("Back to assets");
      expect(close).toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); vi.doUnmock("../scene-stage.js"); }
  }, { before: [], after: [] });

  await assertUICase("UI-160: only the selected, verified comparison image is decoded and released", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const file = { revision: 1, workItemId: "t", submissionId: "s", outputRevision: "a".repeat(64), path: "art.png", createdAt: "",
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" };
    const image: ReviewAsset = { id: "ref", name: "Concept", category: "illustration", feedback: [], approvedRevision: 1,
      revisions: [file], kind: "image" };
    const client = { file: vi.fn(async () => new ArrayBuffer(0)), list: vi.fn(), decide: vi.fn() };
    const close = vi.fn(), drawImage = vi.fn();
    const bitmap = vi.fn(async () => ({ width: 320, height: 200, close }));
    vi.stubGlobal("createImageBitmap", bitmap);
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    try {
      await act(async () => root.render(<ModelReference client={client} assets={[image]} />));
      expect(client.file).not.toHaveBeenCalled();
      const select = element.querySelector("select")!;
      await act(async () => { select.value = "ref"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(drawImage).toHaveBeenCalledTimes(1);
      await act(async () => root.render(<ModelReference client={client} assets={[{ ...image, approvedRevision: undefined }]} />));
      expect(element.querySelector("canvas")!.hidden).toBe(true);
      expect(element.textContent).toContain("no longer approved");
      expect(client.decide).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); context.mockRestore(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });

  await assertUICase("UI-160: adding a companion after a Studio note keeps the companion visible in Game view", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const model = fixture();
    const digest = await crypto.subtle.digest("SHA-256", model);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const file = { revision: 1, workItemId: "task:one", submissionId: "first", outputRevision: "4".repeat(64),
      path: "model.glb", createdAt: "2026-12-01T00:00:00Z", sha256 };
    const asset: ReviewAsset = { id: "helmet", name: "Helmet", category: "prop", kind: "model3d", revisions: [file],
      feedback: [{ revision: 1, createdAt: file.createdAt, text: "Add a visor", point: { objectId: "helmet-shell",
        position: [0, 0, 0], camera: [1, 1, 1], target: [0, 0, 0], view: "studio" } }] };
    const beside = { ...asset, id: "spare", name: "Spare", approvedRevision: 1, revisions: [{ ...file, path: "spare.glb" }] };
    const restore = vi.fn(() => ({ found: true, game: false, index: -1 }));
    // Keep the real inspector, loading and view state, substituting only the WebGL stage.
    vi.doMock("../asset-review-stage.js", () => ({ createReviewStage: () => ({ restore, game: vi.fn(), close: vi.fn() }) }));
    const ready = async (selector: string) => {
      await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        expect(element.querySelector(selector)).not.toBeNull();
      });
    };
    try {
      await act(async () => root.render(<ArtifactInspector subject={{ asset, file }}
        library={{ assets: [asset, beside], candidates: [], version: 1 }}
        client={{ list: vi.fn(), decide: vi.fn(), file: async () => model.slice(0) }} canShare={false}
        drafts={new Map()} save={vi.fn()} open={vi.fn()} />));
      await ready(".av-controls");
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-anchor")!.click());
      expect(restore).toHaveBeenCalledTimes(1);
      await act(async () => element.querySelectorAll<HTMLButtonElement>('[aria-label="Scene"] button')[1].click());
      await act(async () => element.querySelector<HTMLInputElement>(".ar-beside input")!.click());
      await ready(".av-context");
      expect(element.querySelector(".av-context")?.textContent).toContain("Spare");
      expect(restore).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      vi.doUnmock("../asset-review-stage.js");
    }
  }, { before: [], after: [] });

  await assertUICase("UI-160: show an actionable comparison failure before entering WebGL", async () => {
    const element = document.createElement("div"), root = createRoot(element), failed = vi.fn(), pick = vi.fn();
    try {
      await act(async () => root.render(<AssetViewport model={fixture()} comparison={new ArrayBuffer(0)}
        onPick={pick} onError={failed} />));
      expect(element.querySelector('[role="alert"]')?.textContent).toContain("comparison model");
      expect(failed).toHaveBeenCalledWith(expect.stringContaining("comparison model"));
      expect(pick).not.toHaveBeenCalled();
      expect(element.querySelector("canvas")).toBeNull();
    } finally { await act(async () => root.unmount()); }
  }, { before: [], after: [] });
}
