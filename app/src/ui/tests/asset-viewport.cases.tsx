/** UI-160: exercise the offline GLB boundary and the exact identity offered to the review UI. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import type { ReviewAsset } from "@orchestra/schemas/wire/artifact-review";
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
