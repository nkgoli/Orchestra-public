/** UI-160. Exercise the sealed companion, playback controls and exact Manager handoff without requesting a render. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import type { ReviewAsset, ReviewRevision } from "@orchestra/schemas/wire/artifact-review";
import { artifactReviewClient } from "../../client/artifact-review.js";
import { ArtifactInspector } from "../ArtifactInspector.js";
import ArtifactReviewWorkspace from "../ArtifactReviewWorkspace.js";
import { readStoryboard, storyboardRequest } from "../video-storyboard.js";

const source: ReviewRevision = {
  workItemId: "task:abc", submissionId: "submission:abc", outputRevision: "e".repeat(64),
  path: "export/movie.mp4", recipe: "export/storyboard.json", sha256: "f".repeat(64),
  revision: 3, createdAt: "2026-12-01T00:00:00Z",
};
const scene = { kind: "title", title: "Dawn", narration: "", lines: [], duration: 3 };
const recipe = { scenes: [scene, { ...scene, title: "Dusk", narration: "See the stars." }], renderedDurations: [3, 5] };
const sprite: ReviewAsset = { id: "889132bc-46d6-450b-847f-73a61021e549", name: "Finch", category: "sprite", kind: "image",
  approvedRevision: 3, revisions: [{ ...source, path: "finch.png" }], feedback: [] };
const score: ReviewAsset = { ...sprite, id: "7df23fb2-0cc9-4040-be0c-8c702b122e45", name: "Wind", kind: "audio",
  category: "music", revisions: [{ ...source, path: "wind.wav" }] };
const model: ReviewAsset = { ...sprite, id: "2b49ae88-c450-4339-b8ff-4d333b69c545", name: "Pine", kind: "model3d",
  category: "environment", revisions: [{ ...source, path: "pine.glb" }] };

/** Run the sealed movie review checks in the project cockpit journey. */
export async function checkVideoTimeline() {
  await assertUICase("UI-160 reads a bounded sibling from sealed Output and never follows a different recipe", async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _options?: RequestInit) => Response.json({
      relativePath: source.recipe, mediaType: "application/json", byteLength: 120,
      language: "json", content: JSON.stringify(recipe), truncated: false,
    }));
    const client = artifactReviewClient({ serviceBaseUrl: "http://127.0.0.1:4545", sessionAuthorization: "test-review-session",
      instanceId: "instance", serviceVersion: "1", contractVersion: "1" }, "project:a", fetcher);
    const signal = new AbortController().signal;
    expect(await client.storyboard!(source, signal)).toEqual(recipe);
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.pathname).toBe("/projects/output-file");
    expect(Object.fromEntries(url.searchParams)).toEqual({ projectId: "project:a", relativePath: source.recipe,
      workItemId: source.workItemId, submissionId: source.submissionId, outputRevision: source.outputRevision });
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "error", credentials: "omit", signal });
    await expect(client.storyboard!({ ...source, recipe: "../storyboard.json" }, signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({ relativePath: source.recipe, mediaType: "application/json",
      byteLength: 300000, language: "json", content: "{}", truncated: true }));
    await expect(client.storyboard!(source, signal)).rejects.toThrow();
  }, { before: [], after: [] });

  await assertUICase("UI-160 rejects malformed bundles and stale layer approvals without losing frame access", () => {
    const board = readStoryboard(recipe, 8);
    expect(board.durations).toEqual([3, 5]);
    expect(readStoryboard({ scenes: recipe.scenes }, 8).exact).toBe(false);
    expect(() => readStoryboard({ scenes: [{ ...scene, script: "ignored" }] }, 3)).toThrow();
    expect(() => readStoryboard({ scenes: [{ ...scene, layers: [{ ...sprite, path: "other.png" }] }] }, 3)).toThrow();
    expect(() => readStoryboard(recipe, 20)).toThrow();
    const stale = { ...board.scenes[0], layers: [{ assetId: sprite.id, revision: 1 }] };
    expect(storyboardRequest({ assetId: "movie", revision: 1 }, board,
      [{ source: 0, scene: stale, redo: true, note: "" }], [sprite]).problem).toContain("unavailable");
  }, { before: [], after: [] });

  await assertUICase("UI-160 marks a frame, edits and reorders exact scenes, and requests a draft with only approved clips", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:video");
    URL.revokeObjectURL = vi.fn();
    const bytes = new ArrayBuffer(4);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const file = { ...source, sha256: Array.from(hash, n => n.toString(16).padStart(2, "0")).join("") };
    const video: ReviewAsset = { name: "Forest", id: "forest", kind: "video", category: "video", revisions: [file], feedback: [] };
    const library = { assets: [video, sprite, model, score, { ...model, id: "draft", name: "Pine 2", approvedRevision: undefined }],
      version: 9, candidates: [] };
    const client = { decide: vi.fn(), list: vi.fn(), file: async () => bytes, storyboard: vi.fn(async () => recipe) };
    const save = vi.fn().mockResolvedValue(library);
    const drafts = new Map();
    const button = (name: string) => Array.from(host.querySelectorAll("button")).find(
      b => b.textContent === name || b.getAttribute("aria-label") === name)!;
    const click = async (name: string) => act(async () => button(name).click());
    const fill = async (selector: string, value: string) => act(async () => {
      const el = host.querySelector(selector)!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
    try {
      await act(async () => root.render(<ArtifactInspector subject={{ asset: video, file }} library={library}
        save={save} client={client} open={vi.fn()} canShare={false} drafts={new Map()} storyboards={drafts} />));
      const waitFor = async (selector: string) => vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        expect(host.querySelector(selector)).toBeTruthy();
      });
      await waitFor("video");
      const player = host.querySelector("video")!;
      Object.defineProperty(player, "duration", { value: 8 });
      player.pause = vi.fn();
      await act(async () => { player.dispatchEvent(new Event("loadedmetadata")); });
      await waitFor(".vt-order");
      expect(client.storyboard).toHaveBeenCalledWith(file, expect.any(AbortSignal));
      await click("Next frame");
      expect(player.currentTime).toBeCloseTo(1 / 30);
      // A real Chromium seek reports 0.033333 rather than 1 / 30.
      await act(async () => { player.currentTime = 0.033333; player.dispatchEvent(new Event("seeked")); });
      expect(host.querySelector(".vt-playback")?.textContent).toContain("Frame 1");
      await click("Next frame");
      expect(player.currentTime).toBeCloseTo(2 / 30, 6);
      await act(async () => { player.currentTime = 0.066666; player.dispatchEvent(new Event("seeked")); });
      await click("Previous frame");
      expect(player.currentTime).toBeCloseTo(1 / 30, 6);
      await click("Mark frame");
      await fill("aside textarea", "Earlier fade");
      await click("Save note");
      expect(save).toHaveBeenCalledWith({ action: "feedback", assetId: "forest", revision: 3,
        text: "Frame 1 at 30 fps · Earlier fade", anchor: { kind: "time", seconds: 1 / 30 } }, undefined);
      await fill(".vt-order select", "1");
      expect(player.currentTime).toBe(3);
      await click("Move earlier");
      await fill(".vt-pair input", "Night");
      const art = '.vt-group:first-child .ar-row select';
      expect(host.querySelector(art)?.textContent).not.toContain("Pine 2");
      await fill(art, sprite.id);
      await fill(art, model.id);
      await fill('select[aria-label="Add approved Audio"]', score.id);
      expect(host.querySelector(".vt-lane-2")?.textContent).toContain("Finch");
      expect(host.querySelector(".vt-lane-3")?.textContent).toContain("Wind");
      await click("Request new draft");
      const [action, message] = save.mock.calls[1];
      expect(action).toMatchObject({ action: "feedback", assetId: video.id, revision: 3, text: expect.stringContaining("Regenerate scene 2") });
      const request = JSON.parse(message.text.split("\n\n").at(-1));
      expect(request).toMatchObject({ order: [2, 1],
        reviewedAssets: [{ assetId: "forest", revision: 3, purpose: "revision" },
          ...[sprite, model, score].map(a => ({ assetId: a.id, revision: 3, purpose: "implementation" }))],
        edits: [{ scene: 2, patch: { title: "Night", layers: [{ assetId: sprite.id }, { assetId: model.id }],
          audio: [{ assetId: score.id, role: "music" }] } }] });
      expect(request.edits[0].patch).not.toHaveProperty("narration");
      expect(button("Request sent").disabled).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
      expect(drafts.size).toBe(1);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      URL.createObjectURL = create; URL.revokeObjectURL = revoke;
    }
  }, { before: [], after: [] });

  await assertUICase("UI-160 keeps exact edits retryable across Assets visits until Chat confirms, without resaving feedback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:video");
    URL.revokeObjectURL = vi.fn();
    const bytes = new ArrayBuffer(4);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const file = { ...source, sha256: Array.from(hash, n => n.toString(16).padStart(2, "0")).join("") };
    const video: ReviewAsset = { name: "Forest", id: "forest", kind: "video", category: "video", revisions: [file], feedback: [] };
    const library = { assets: [video], version: 9, candidates: [] };
    const client = { decide: vi.fn(async () => ({ ...library, version: 10 })), list: async () => library,
      file: async () => bytes, storyboard: async () => recipe };
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:4545", sessionAuthorization: "test-review-session",
      instanceId: "instance", serviceVersion: "1", contractVersion: "1" };
    const sendMessage = vi.fn(async (_text: string) => true).mockResolvedValueOnce(false);
    const initial = { source: file };
    const show = (projectId: string, canNotify: boolean) => act(async () => root.render(
      <ArtifactReviewWorkspace key={projectId} bootstrap={bootstrap} projectId={projectId} client={client}
        dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{ sendMessage }} initial={initial}
        canNotify={canNotify} onBack={vi.fn()} onClose={undefined} />));
    const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label);
    const click = (label: string) => act(async () => button(label)!.click());
    const play = async () => {
      const waitFor = async (selector: string) => vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        expect(host.querySelector(selector)).toBeTruthy();
      });
      await waitFor("video");
      const player = host.querySelector("video")!;
      Object.defineProperty(player, "duration", { value: 8 });
      await act(async () => { player.dispatchEvent(new Event("loadedmetadata")); });
      await waitFor(".vt-order");
    };
    try {
      await show("first", false);
      await play();
      await act(async () => {
        const title = host.querySelector(".vt-pair input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Sunrise");
        title.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Request new draft");
      expect(button("Request sent")).toBeUndefined();
      expect(button("Send message")?.disabled).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
      await show("other", true);
      expect(button("Send message")).toBeUndefined();
      await show("first", true);
      await play();
      expect(host.querySelector<HTMLInputElement>(".vt-pair input")?.value).toBe("Sunrise");
      expect(sendMessage).not.toHaveBeenCalled();
      await click("Send message");
      expect(button("Retry message")).toBeDefined();
      expect(button("Request sent")).toBeUndefined();
      await click("Retry message");
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0]);
      expect(JSON.parse(sendMessage.mock.calls[1][0].split("\n\n").at(-1)!)).toMatchObject({
        edits: [{ scene: 1, patch: { title: "Sunrise" } }],
      });
      expect(client.decide).toHaveBeenCalledTimes(1);
      expect(button("Request sent")?.disabled).toBe(true);
      await show("other", true);
      await show("first", true);
      expect(button("Retry message")).toBeUndefined();
      expect(button("Send message")).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      URL.createObjectURL = create; URL.revokeObjectURL = revoke;
    }
  }, { before: [], after: [] });
}
