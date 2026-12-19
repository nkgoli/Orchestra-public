/** Exercise the public Design entry, sealed-file navigation and separate decision and notification receipts. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ReviewAsset, ReviewCommand, ReviewLibrary, ReviewRevision } from "@orchestra/schemas/wire/artifact-review";
import { artifactReviewClient, type ArtifactReviewPort } from "../../client/artifact-review.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { GameModelGallery } from "../GameModelGallery.js";
import { AssetLibrary } from "../AssetLibrary.js";
import { ArtifactInspector } from "../ArtifactInspector.js";
import ArtifactReviewWorkspace from "../ArtifactReviewWorkspace.js";
import { approvalMessage, reviewSource, revisionMessage } from "../ArtifactReviewPanel.js";
import { OpenAssetReview } from "../CanvasModePanes.js";
import { DeliveredFilesCard } from "../DeliveredFilesCard.js";

const bootstrap = { serviceBaseUrl: "http://127.0.0.1:4545", sessionAuthorization: "test-review-session", instanceId: "instance",
  serviceVersion: "1", contractVersion: "1" };
const file: ReviewRevision = { workItemId: "task:1", submissionId: "s1", outputRevision: "4".repeat(64), path: "draft/model.glb",
  sha256: "f".repeat(64), createdAt: "2026-12-01T00:00:00Z", revision: 1 };
const robot: ReviewAsset = { id: "scout", name: "Scout robot", kind: "model3d", category: "character",
  revisions: [file], feedback: [] };
const state: ReviewLibrary = { version: 3, candidates: [], assets: [robot] };
const fixtures = { before: [], after: [] };

/** Replaying an uncertain approval must not submit an extra review or an extra model request. */
export async function checkArtifactReview() {
  await assertUICase("UI-160: game model views compare exact builds and keep camera angles aligned", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    const builds = [3, 2].map(version => ({ version, workItemId: "task:" + version, outputRevision: String(version).repeat(64),
      submittedAt: "2026-01-01T00:00:00Z", title: "Game" }));
    const models = vi.fn(async () => [{ name: "Schools", count: 15, image: new Blob() }, { name: "Pond", count: 2, image: new Blob() }]);
    const client = { games: async () => builds, models } as unknown as ArtifactReviewPort;
    const bitmap = { close: vi.fn() };
    vi.stubGlobal("createImageBitmap", async () => bitmap);
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    try {
      await act(async () => root.render(<GameModelGallery client={client} query="" hidden={false} feedback={undefined} />));
      expect(element.textContent).toContain("Schools · 15");
      const click = (name: string) => act(async () => { [...element.querySelectorAll("button")].find(b => b.textContent?.includes(name))!.click(); });
      await click("Pond");
      const select = element.querySelector<HTMLSelectElement>('select[aria-label="Compare with"]')!;
      await act(async () => { select.value = builds[1]!.outputRevision; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(models.mock.calls.map(call => (call as unknown[])[0])).toEqual(builds.map(build => build.outputRevision));
      await click("Side");
      expect(element.querySelectorAll('canvas[aria-label="Pond · Side view"]')).toHaveLength(2);
      await act(async () => root.render(<GameModelGallery client={client} query="" hidden={false} feedback={undefined}
        inPhase={build => build.workItemId === "task:2"} />));
      expect(element.textContent).toContain("Earlier playtest");
      expect(element.querySelectorAll('select[aria-label="Game build"] option')).toHaveLength(1);
      expect(element.querySelector('[aria-label="Compare with"]')).toBeNull();
      expect((models.mock.calls.at(-1) as unknown[])[0]).toBe(builds[1]!.outputRevision);
    } finally { await act(async () => root.unmount()); context.mockRestore(); vi.unstubAllGlobals(); }
  }, fixtures);

  await assertUICase("UI-160: review bytes are project scoped, with redirects refused and stale app responses rejected", async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _options?: RequestInit) => Response.json(state));
    const client = artifactReviewClient(bootstrap, "project:a", fetcher);
    const signal = new AbortController().signal;
    expect(await client.list(signal)).toEqual(state);
    const [url, options] = fetcher.mock.calls[0];
    expect(String(url)).toBe("http://127.0.0.1:4545/projects/project%3Aa/artifact-reviews");
    expect(options).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store",
      headers: { "X-Orchestra-Session": bootstrap.sessionAuthorization } });
    fetcher.mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "model/gltf-binary" } }));
    expect(new Uint8Array(await client.file(file, signal))).toEqual(new Uint8Array([1, 2]));
    for (const [path, type] of [["art.png", "image/png"], ["audio.wav", "audio/wav"], ["audio.ogg", "audio/ogg"], ["video.mp4", "video/mp4"],
      ["studio/01234567-89ab-4cde-8fab-0123456789ab/recipe.json", "application/json; charset=utf-8"]]) {
      fetcher.mockResolvedValueOnce(new Response(new Uint8Array([1]), { headers: { "Content-Type": type } }));
      expect((await client.file({ ...file, path }, signal)).byteLength).toBe(1);
    }
    fetcher.mockResolvedValueOnce(new Response(new Uint8Array([1]), { headers: { "Content-Type": "audio/ogg" } }));
    await expect(client.file({ ...file, path: "video.mp4" }, signal)).rejects.toThrow(/incomplete/u);
    const query = new URL(String(fetcher.mock.calls[1][0])).searchParams;
    expect(Object.fromEntries(query)).toEqual(reviewSource(file));
    fetcher.mockResolvedValueOnce(new Response("not a model", { headers: { "Content-Type": "text/html" } }));
    await expect(client.file(file, signal)).rejects.toThrow(/incomplete/u);
    expect(() => artifactReviewClient({ ...bootstrap, serviceBaseUrl: "https://example.invalid" }, "p")).toThrow();
    await expect(artifactReviewClient(bootstrap, "p", async () => Response.json({ version: 2 })).list(signal)).rejects.toThrow();
    for (const malformed of [{ ...robot, oneShotRevision: 3 }, { ...robot, revisions: [{ ...file, verifiedOutput: "true" }] }]) {
      fetcher.mockResolvedValueOnce(Response.json({ ...state, assets: [malformed] }));
      await expect(client.list(signal)).rejects.toThrow();
    }
  }, fixtures);

  await assertUICase("UI-160: exact delivery opens model review and requests carry revision identity and only opt-in frames", async () => {
    const element = document.createElement("div"), root = createRoot(element), open = vi.fn();
    const output = { workItemId: file.workItemId, submissionId: file.submissionId, outputRevision: file.outputRevision };
    try {
      await act(async () => root.render(<OpenAssetReview.Provider value={open}>
        <DeliveredFilesCard delivery={{ title: robot.name, output, summary: "Delivered", files: ["godot/model.glb", file.path, "beacon.glb"], fileCount: 3 }} />
      </OpenAssetReview.Provider>));
      const button = Array.from(element.querySelectorAll("button")).find(item => item.textContent === "Review in 3D");
      await act(async () => button!.click());
      expect(open).toHaveBeenCalledWith(reviewSource(file));
      await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label*="beacon.glb"]')!.click());
      expect(open).toHaveBeenLastCalledWith({ ...output, path: "beacon.glb" });
      await act(async () => root.render(<OpenAssetReview.Provider value={open}>
        <DeliveredFilesCard delivery={{ title: "Snow", output, summary: "Delivered", files: ["art.png", "audio.wav", "video.mp4"], fileCount: 3 }} />
      </OpenAssetReview.Provider>));
      for (const path of ["art.png", "audio.wav", "video.mp4"]) {
        await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="Review ' + path + '"]')!.click());
        expect(open).toHaveBeenLastCalledWith({ ...output, path });
      }
      await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="Open audio.wav"]')!.click());
      expect(open).toHaveBeenLastCalledWith({ ...output, path: "audio.wav" });
      const folder = "studio/01234567-89ab-4cde-8fab-0123456789ab/";
      const recipe = folder + "recipe.json";
      const html = folder + "index.html";
      await act(async () => root.render(<OpenAssetReview.Provider value={open}>
        <DeliveredFilesCard delivery={{ title: "Slides", output, summary: "Delivered", files: [html, recipe, "other/recipe.json"], fileCount: 3 }} />
      </OpenAssetReview.Provider>));
      const reviews = element.querySelectorAll<HTMLButtonElement>('button[aria-label^="Review recipe for "]');
      expect(reviews).toHaveLength(2);
      await act(async () => reviews[0].click());
      expect(open).toHaveBeenLastCalledWith({ ...output, path: recipe });
      await act(async () => root.render(<OpenAssetReview.Provider value={open}>
        <DeliveredFilesCard delivery={{ title: "Slides", output, summary: "Delivered", files: [html, "studio/eeeeeeee-aaaa-4bbb-8ccc-dddddddddddd/recipe.json"], fileCount: 2 }} />
      </OpenAssetReview.Provider>));
      expect(element.querySelector('button[aria-label^="Review recipe for "]')).toBeNull();
      const image = new Blob(["image"]);
      const draft = { note: "Wider visor", image };
      expect(revisionMessage(robot, 1, draft).image).toBeUndefined();
      expect(revisionMessage(robot, 1, { ...draft, share: true })).toMatchObject({ text: expect.stringContaining("Scout robot"), image });
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: cap visible thumbnails and release queued, decoding and offscreen images", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const observers: ((visible: boolean) => void)[] = [];
    const disconnect = vi.fn(), drawImage = vi.fn(), close = vi.fn();
    const observe = class {
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        observers.push(visible => notify([{ isIntersecting: visible }]));
      }
      observe() {}
      disconnect = disconnect;
    };
    const pending: { signal: AbortSignal; resolve: (value: ArrayBuffer) => void }[] = [];
    const decode: ((value: unknown) => void)[] = [];
    const client: ArtifactReviewPort = { list: vi.fn(), decide: vi.fn(), file: vi.fn((_file, signal) =>
      new Promise<ArrayBuffer>(resolve => pending.push({ signal, resolve }))) };
    const bitmap = { width: 4096, height: 1024, close };
    const candidates = ["a", "b", "c", "d"].map(title => ({ ...file, title, path: title + ".png", thumbnail: title + ".png" }));
    const oldObserver = globalThis.IntersectionObserver, oldBitmap = globalThis.createImageBitmap;
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    Object.assign(globalThis, { IntersectionObserver: observe,
      createImageBitmap: () => new Promise(resolve => decode.push(resolve)) });
    try {
      await act(async () => root.render(<AssetLibrary library={{ candidates, assets: [], version: 0 }} client={client}
        open={vi.fn()} inspect={vi.fn()} request={vi.fn()} save={vi.fn()} />));
      expect(client.file).not.toHaveBeenCalled();
      await act(async () => { observers.forEach(visible => visible(true)); });
      expect(client.file).toHaveBeenCalledTimes(2);
      await act(async () => { observers[3](false); observers[0](false); pending[0].resolve(new ArrayBuffer(1)); });
      expect(pending[0].signal.aborted).toBe(true);
      expect(client.file).toHaveBeenCalledTimes(3);
      expect(decode).toHaveLength(0);
      await act(async () => { pending[1].resolve(new ArrayBuffer(1)); pending[2].resolve(new ArrayBuffer(1)); });
      await act(async () => { observers[2](false); decode.forEach(done => done(bitmap)); });
      expect(client.file).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenCalledTimes(2);
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 512, 128);
      const visible = element.querySelector<HTMLCanvasElement>(".ar-thumb canvas:not([hidden])")!;
      expect(visible.width).toBe(512);
      await act(async () => observers[1](false));
      expect([visible.width, visible.height, visible.hidden]).toEqual([0, 0, true]);
      await act(async () => { observers[1](true); observers[1](true); });
      expect(client.file).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => root.unmount());
      context.mockRestore();
      Object.assign(globalThis, { IntersectionObserver: oldObserver, createImageBitmap: oldBitmap });
    }
    expect(disconnect).toHaveBeenCalledTimes(4);
    expect(pending[3].signal.aborted).toBe(true);
  }, fixtures);

  await assertUICase("UI-160: artwork, audio and video feedback is bound to the inspected revision and releases preview URLs", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    const dispose = vi.fn();
    URL.createObjectURL = vi.fn(() => "blob:fixture");
    URL.revokeObjectURL = dispose;
    const save = vi.fn();
    const button = (label: string) => [...element.querySelectorAll("button")].find(item => item.textContent?.startsWith(label))!;
    const bytes = new ArrayBuffer(2);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    try {
      for (const kind of ["image", "audio", "video"] as const) {
        const path = kind === "image" ? "art.png" : kind === "audio" ? "audio.wav" : "video.mp4";
        const revision = { ...file, path, sha256, revision: 2 };
        const asset = { ...robot, id: kind, kind, revisions: [{ ...revision, revision: 1 }, revision], approvedRevision: 1 };
        await act(async () => root.render(<ArtifactInspector key={kind} subject={{ asset, file: revision }}
          library={{ assets: [asset, robot], candidates: [], version: 3 }} canShare={false}
          client={{ list: vi.fn(), decide: vi.fn(), file: async () => bytes.slice(0) }}
          drafts={new Map()} save={save} open={vi.fn()} />));
        await vi.waitFor(async () => {
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
          expect(element.querySelector(".ar-media-pane [src]")).toBeTruthy();
        });
        expect(element.querySelector(".ar-beside")).toBeNull();
        if (kind === "image") {
          const image = element.querySelector<HTMLButtonElement>(".ar-image")!;
          image.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
          await act(async () => { image.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, clientX: 50, clientY: 75 })); });
          expect(element.querySelector(".ar-pin")).toBeTruthy();
        } else {
          const player = element.querySelector<HTMLMediaElement>(kind)!;
          player.pause = vi.fn();
          Object.defineProperty(player, "duration", { value: 4 });
          player.currentTime = 1.25;
          await act(async () => { player.dispatchEvent(new Event("loadedmetadata")); });
          await act(async () => button("Mark time").click());
          expect(player.pause).toHaveBeenCalled();
          await act(async () => element.querySelector<HTMLInputElement>(".ar-media-pane input")!.click());
          expect(player.loop).toBe(true);
        }
        const textarea = element.querySelector("textarea")!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Try softer");
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => button("Save note").click());
        expect(save).toHaveBeenLastCalledWith({ action: "feedback", assetId: kind, revision: 2, text: "Try softer",
          anchor: kind === "image" ? { kind, x: .25, y: .75 } : { kind: "time", seconds: 1.25 } }, undefined);
        const compare = element.querySelector<HTMLSelectElement>('select[aria-label="Compare versions"]')!;
        await act(async () => { compare.value = "1"; compare.dispatchEvent(new Event("change", { bubbles: true })); });
        await vi.waitFor(async () => {
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
          expect(element.querySelectorAll(".ar-media-pane")).toHaveLength(2);
        });
      }
    } finally {
      await act(async () => root.unmount());
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
    expect(dispose).toHaveBeenCalledTimes(9);
  }, fixtures);

  await assertUICase("UI-160: collection approval pins visible drafts and requires confirmation for the current selection", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const save = vi.fn(async () => state);
    const client: ArtifactReviewPort = { list: vi.fn(), decide: vi.fn(), file: vi.fn() };
    const chime: ReviewAsset = { ...robot, id: "chime", name: "Chime", kind: "audio", category: "sound" };
    const updated = { ...robot, id: "pond", name: "Pond", approvedRevision: 1, revisions: [file, { ...file, revision: 2 }] };
    const assets = [robot, updated, chime, { ...robot, id: "tree", name: "Tree", approvedRevision: 1 },
      { ...robot, id: "rock", name: "Rock", rejectedRevisions: [1] }];
    const render = async (library: ReviewLibrary) => act(async () => root.render(
      <AssetLibrary library={library} client={client} open={vi.fn()} inspect={vi.fn()} request={vi.fn()} save={save} />,
    ));
    const button = (label: string) => [...element.querySelectorAll("button")].find(b => b.textContent === label);
    const click = async (label: string) => act(async () => button(label)!.click());
    const confirm = "Confirm and notify Manager";
    try {
      await render({ ...state, assets, candidates: [{ ...file, title: "Incoming" }] });
      expect(element.textContent).toContain("2 of 5 assets approved");
      await click("Select all visible drafts (3)");
      expect(element.querySelectorAll(".ar-tile[data-selected]")).toHaveLength(3);
      await click("Approve collection");
      expect(button(confirm)).toBeDefined();
      await click("3D models");
      expect(button(confirm)).toBeUndefined();
      expect(element.textContent).toContain("1 hidden by filters and excluded");
      await click("Clear");
      await click("Select all visible drafts (2)");
      await click("All");
      expect(element.querySelector<HTMLInputElement>('[aria-label="Select Chime v1"]')?.checked).toBe(false);
      await click("Select all visible drafts (3)");
      await click("3D models");
      await click("Approve collection");
      expect(element.querySelector(".ar-batch p")?.textContent).toContain("Scout robot v1, Pond v2");
      expect(element.querySelector(".ar-batch p")?.textContent).not.toContain("Chime");
      expect(save).not.toHaveBeenCalled();
      await click(confirm);
      expect(save).toHaveBeenCalledExactlyOnceWith({ action: "approve", selections: [
        { assetId: "scout", revision: 1 }, { assetId: "pond", revision: 2 },
      ] }, expect.objectContaining({ text: expect.stringContaining("Pond v2") }));
      expect(button("Approve collection")).toBeUndefined();

      await click("All");
      await click("Select all visible drafts (3)");
      await click("Approve collection");
      await render({ ...state, version: state.version + 1, assets: [{ ...robot, revisions: updated.revisions }] });
      expect(button(confirm)).toBeUndefined();
      expect(element.querySelector<HTMLInputElement>('[aria-label="Select Scout robot v2"]')?.checked).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
      expect(client.file).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: phase filtering uses delivery Tasks, keeps historical versions separate and survives inspection", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const second = { ...file, workItemId: "task:2", submissionId: "s2", revision: 2 };
    const library = { ...state, phaseLinks: [{ workItemId: "task:old", stageId: "picnic", planTaskId: "map" }],
      assets: [{ ...robot, revisions: [file, second] },
      { ...robot, id: "boat", name: "Boat", approvedRevision: 1, revisions: [file, second] }],
      candidates: [{ ...file, workItemId: "task:old", title: "First sketches", path: "map.png" },
        { ...file, workItemId: "task:free", title: "Unplanned sound", path: "rain.wav" }] };
    const client = { list: vi.fn(async () => library), decide: vi.fn(), file: vi.fn(async () => { throw new Error("No preview"); }) };
    const work = { plan: { phases: [
      { id: "first", number: 1, title: "Meadow", nodes: [{ workItemId: file.workItemId, planTaskId: "map" }] },
      { id: "picnic", number: 13, title: "Picnic", nodes: [{ workItemId: second.workItemId }] },
    ] }, items: [] };
    const picker = (label: string) => element.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
    const choose = async (label: string, value: string) => act(async () => {
      const select = picker(label);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const click = (label: string) => act(async () => { [...element.querySelectorAll("button")].find(b => b.textContent === label)!.click(); });
    const tiles = () => [...element.querySelectorAll(".ar-tile strong")].map(tile => tile.textContent);
    try {
      await act(async () => root.render(<ArtifactReviewWorkspace bootstrap={bootstrap} client={client} projectId="phase-test"
        initial={{ phaseId: "first" }} work={work as never} dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{}}
        canNotify onBack={vi.fn()} onClose={undefined} />));
      expect(picker("Asset phase").value).toBe("first");
      expect(tiles()).toEqual(["Scout robot", "Boat", "First sketches"]);
      expect(element.textContent).toContain("Earlier version");
      expect(element.querySelector('.ar-tile input')).toBeNull();
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-tile button")!.click());
      expect(picker("Review version").value).toBe("1");
      await click("Assets");
      expect(picker("Asset phase").value).toBe("first");
      await choose("Review status", "approved");
      expect(tiles()).toEqual(["Boat"]);
      await choose("Asset phase", "picnic");
      expect(tiles()).toEqual([]);
      await choose("Review status", "draft");
      expect(tiles()).toEqual(["Scout robot", "Boat"]);
      await click("Select all visible drafts (2)");
      await choose("Asset phase", "first");
      expect(element.textContent).toContain("2 hidden by filters and excluded");
      expect(element.textContent).not.toContain("Approve collection");
      await choose("Review status", "incoming");
      await choose("Asset phase", "@unlinked");
      expect(tiles()).toEqual(["Unplanned sound"]);
      await click("Reset filters");
      expect(picker("Asset phase").value).toBe("");
      expect(tiles()).toHaveLength(4);
      expect(element.textContent).toContain("Phase 13");
      expect(client.list).toHaveBeenCalledTimes(1);
      expect(client.decide).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: library search uses metadata only, preserves selections, and opens the approved version", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const open = vi.fn(), inspect = vi.fn(), request = vi.fn(async () => true), save = vi.fn();
    const client: ArtifactReviewPort = { list: vi.fn(), decide: vi.fn(), file: vi.fn() };
    const candidate = { ...file, path: "tunes/soft-chime.wav", title: "Collect mailbox sounds" };
    const second = { ...file, path: "next/model.glb", revision: 2, submissionId: "s2" };
    const saved = { ...robot, approvedRevision: 1, revisions: [file, second] };
    const render = async (library: ReviewLibrary) => act(async () => root.render(
      <AssetLibrary library={library} client={client} open={open} inspect={inspect} request={request} save={save} />,
    ));
    const field = async (selector: string, value: string) => {
      const input = element.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
        input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      });
    };
    const click = (label: string) => act(async () => {
      [...element.querySelectorAll("button")].find(button => button.textContent === label)!.click();
    });
    const search = 'input[type="search"]', status = 'select[aria-label="Review status"]';
    try {
      // Form submission via the button requires a connected document in browsers and jsdom.
      document.body.append(element);
      await render({ version: 0, assets: [], candidates: [] });
      await click("3D model");
      const brief = element.querySelector<HTMLTextAreaElement>('[aria-label="Asset brief"]')!;
      expect(brief.value).toContain("lantern");
      await field('[aria-label="Asset brief"]', "Keep my wording.");
      await click("Sound");
      expect(brief.value).toMatch(/^Keep my wording\.\nMake a soft/u);
      expect(request).not.toHaveBeenCalled();
      const text = brief.value;
      await click("Ask the Manager");
      expect(request).toHaveBeenCalledExactlyOnceWith(text);

      await render({ version: 1, assets: [saved], candidates: [candidate] });
      await act(async () => element.querySelector<HTMLInputElement>('.ar-tile input')!.click());
      await field(search, "mailbox CHIME");
      expect(element.querySelectorAll(".ar-tile")).toHaveLength(1);
      expect(element.textContent).toContain("1 hidden by filters");
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-tile button")!.click());
      expect(inspect).toHaveBeenCalledWith(candidate);
      await field(search, "scout draft/");
      expect(element.textContent).toContain("No assets match");
      await field(status, "approved");
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-tile button")!.click());
      expect(open).toHaveBeenLastCalledWith({ assetId: saved.id, revision: 1 });
      await click("Reset filters");
      expect(element.querySelector<HTMLInputElement>(".ar-tile input")!.checked).toBe(true);
      await field(status, "draft");
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-tile button")!.click());
      expect(open).toHaveBeenLastCalledWith({ assetId: saved.id, revision: 2 });
      expect(client.file).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); element.remove(); }
  }, fixtures);

  await assertUICase("UI-160: private One shot use follows an exact version and preserves manual review", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const open = vi.fn(), save = vi.fn();
    const client: ArtifactReviewPort = { list: vi.fn(), decide: vi.fn(), file: async () => { throw new Error("Preview unavailable"); } };
    const first: ReviewRevision = { ...file, verifiedOutput: true };
    const latest = { ...file, revision: 2, path: "later/model.glb" };
    const draft = { ...robot, revisions: [first] };
    const local = { ...draft, oneShotRevision: 1, revisions: [first, latest] };
    const render = async (asset: ReviewAsset) => act(async () => root.render(
      <AssetLibrary library={{ ...state, assets: [asset] }} client={client} open={open} inspect={vi.fn()} request={vi.fn()} save={save} />,
    ));
    try {
      await render(draft);
      expect(element.querySelector(".ar-tile")?.textContent).toContain("Ready for review");
      expect(element.querySelector('option[value="local"]')).toBeNull();
      await render({ ...draft, approvedRevision: 1 });
      expect(element.querySelector(".ar-approved")).toBeTruthy();
      expect(element.querySelector(".ar-local-use")).toBeNull();
      await render(local);
      expect(element.querySelector(".ar-local-use")?.textContent).toContain("v1 available locally");
      const status = element.querySelector<HTMLSelectElement>('select[aria-label="Review status"]')!;
      await act(async () => { status.value = "local"; status.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(element.querySelector(".ar-tile")?.textContent).toContain("One shot · Available locally");
      expect(element.querySelector(".ar-approved")).toBeNull();
      expect(element.querySelector<HTMLInputElement>(".ar-tile input")?.checked).toBe(false);
      await act(async () => element.querySelector<HTMLButtonElement>(".ar-tile button")!.click());
      expect(open).toHaveBeenCalledWith({ assetId: local.id, revision: 1 });

      await act(async () => root.render(<ArtifactInspector subject={{ asset: local, file: first }} client={client}
        library={{ ...state, assets: [local] }} drafts={new Map()} open={open} save={save} canShare={false} />));
      const versions = element.querySelector<HTMLSelectElement>('select[aria-label="Review version"]')!;
      expect(versions.selectedOptions[0].textContent).toContain("v1 · One shot · Available locally");
      expect(versions.options[0].textContent).not.toContain("One shot");
      const panel = element.querySelector("aside")!;
      expect(panel.textContent).toContain("Verified Task Output");
      expect(panel.textContent).toContain("Approve v1");
      expect(panel.textContent).toContain("Restore v1 as a new draft");
      const click = async (label: string) => act(async () => [...panel.querySelectorAll("button")].find(b => b.textContent === label)!.click());
      await click("Reject draft");
      expect(panel.textContent).toContain("Exclude this version from new Tasks?");
      expect(save).not.toHaveBeenCalled();
      await click("Confirm rejection");
      expect(save).toHaveBeenCalledExactlyOnceWith({ action: "reject", assetId: local.id, revision: 1 });
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: approval notifications keep exact revisions when names exceed the Chat limit", () => {
    const assets = Array.from({ length: 600 }, (_, i) => ({ ...robot, id: "item-" + String(i).padStart(36, "0"), name: "a".repeat(80) }));
    const message = approvalMessage(assets, assets.map(({ id }) => ({ assetId: id, revision: 1 })));
    expect(message.text.length).toBeLessThanOrEqual(64 * 1024);
    for (const asset of assets) expect(message.text).toContain("v1 (" + asset.id + ")");
  }, fixtures);

  await assertUICase("UI-160: returning while an approval saves waits for the receipt before offering the message", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    let library = state;
    let commit!: () => void;
    const sendMessage = vi.fn(async () => true);
    const decide = vi.fn((_command: ReviewCommand, signal: AbortSignal) => new Promise<ReviewLibrary>(resolve => {
      commit = () => {
        expect(signal.aborted).toBe(false);
        library = { ...state, version: 4, assets: [{ ...robot, approvedRevision: 1 }] };
        resolve(library);
      };
    }));
    const client = { list: vi.fn(async () => library), decide, file: vi.fn() };
    const show = () => act(async () => root.render(<ArtifactReviewWorkspace bootstrap={bootstrap} projectId="saving"
      client={client} dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{ sendMessage }} canNotify
      onBack={vi.fn()} onClose={undefined} initial={{}} />));
    const click = (text: string) => act(async () => [...element.querySelectorAll("button")].find(b => b.textContent === text)!.click());
    try {
      await show();
      await click("Select all visible drafts (1)");
      await click("Approve collection");
      await click("Confirm and notify Manager");
      await act(async () => root.render(null));
      await show();
      expect(element.textContent).toContain("Verifying and saving");
      expect(client.list).toHaveBeenCalledTimes(1);
      await act(async () => commit());
      expect(element.textContent).toContain("Approval saved for 1 asset.");
      expect(sendMessage).not.toHaveBeenCalled();
      await click("Send message");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: a batch only notifies the Manager for all exact approvals, once across library visits", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const assets = Array.from({ length: 27 }, (_, i) => ({ ...robot, id: "asset-" + i, name: "Scout " + i }));
    let library: ReviewLibrary = { ...state, assets };
    let deliver!: (value: boolean) => void;
    const sendMessage = vi.fn((_text: string) => new Promise<boolean>(resolve => { deliver = resolve; }));
    const decide = vi.fn(async () => {
      library = { ...library, version: library.version + 1, assets: library.assets.map(asset => ({ ...asset, approvedRevision: 1 })) };
      return library;
    });
    const client: ArtifactReviewPort = { list: async () => library, decide, file: vi.fn() };
    const show = (id: string) => act(async () => root.render(<ArtifactReviewWorkspace key={id} bootstrap={bootstrap}
      client={client} projectId={id} dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{ sendMessage }} canNotify
      onBack={vi.fn()} onClose={undefined} initial={{}} />));
    const button = (text: string) => [...element.querySelectorAll("button")].find(b => b.textContent === text);
    const click = (text: string) => act(async () => button(text)!.click());
    try {
      await show("pond");
      await click("Select all visible drafts (27)");
      await click("Approve collection");
      await click("Confirm and notify Manager");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const message = sendMessage.mock.calls[0][0];
      for (const asset of assets) expect(message).toContain("v1 (" + asset.id + ")");
      expect(message.length).toBeLessThan(64 * 1024);
      await show("different");
      expect(element.textContent).not.toContain("Notifying the Manager");
      await show("pond");
      expect(element.textContent).toContain("Notifying the Manager");
      expect(button("Retry message")).toBeUndefined();
      await act(async () => deliver(false));
      expect(element.textContent).toContain("Approval saved for 27 assets.");
      await show("different");
      await show("pond");
      expect(button("Retry message")?.disabled).toBe(false);
      // A superseding review between re-opening and retry must invalidate the entire batch.
      library = { ...library, version: 5, assets: [assets[0], ...library.assets.slice(1)] };
      await click("Retry message");
      expect(element.textContent).toContain("not all approved");
      expect(button("Retry message")).toBeUndefined();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: an incomplete save response cannot claim success, and a lost response checks the ledger", async () => {
    const element = document.createElement("div"), root = createRoot(element), sendMessage = vi.fn(async () => true);
    let library = state;
    const decide = vi.fn(async (): Promise<ReviewLibrary> => {
      library = { ...state, assets: [{ ...robot, approvedRevision: 1 }], version: 5 };
      throw new Error("Lost receipt");
    }).mockImplementationOnce(async () => (library = { ...state, version: 4 }));
    const click = (text: string) => act(async () => [...element.querySelectorAll("button")].find(b => b.textContent === text)!.click());
    const approve = async () => {
      await click("Select all visible drafts (1)");
      await click("Approve collection");
      await click("Confirm and notify Manager");
    };
    try {
      await act(async () => root.render(<ArtifactReviewWorkspace bootstrap={bootstrap} projectId="incomplete"
        client={{ list: async () => library, decide, file: vi.fn() }} initial={{}} commands={{ sendMessage }} canNotify
        dock={{ hidden: true, onHiddenChange: vi.fn() }} onBack={vi.fn()} onClose={undefined} />));
      await approve();
      expect(element.textContent).toContain("not all approved");
      expect(element.textContent).not.toContain("Approval saved");
      expect(sendMessage).not.toHaveBeenCalled();
      await approve();
      expect(element.textContent).toContain("Approval saved for 1 asset.");
      expect(sendMessage).not.toHaveBeenCalled();
      await click("Send message");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledTimes(2);
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: collection approval is explicit, exact and reconciled separately from Manager notification", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const sendMessage = vi.fn(async () => true).mockResolvedValueOnce(false);
    let library = state;
    const decide = vi.fn(async (_command: ReviewCommand) => (library = { ...state, assets: [{ ...robot, approvedRevision: 1 }], version: 4 }))
      .mockRejectedValueOnce(new Error("network"));
    const port: ArtifactReviewPort = { list: async () => library, decide, file: vi.fn() };
    const click = async (label: string) => {
      const button = [...element.querySelectorAll("button")].find(item => item.textContent === label);
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    try {
      await act(async () => root.render(<ArtifactReviewWorkspace bootstrap={bootstrap} client={port} projectId="p"
        dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{ sendMessage }} canNotify={true}
        onBack={vi.fn()} onClose={undefined} initial={{}} />));
      expect(element.textContent).toContain("Scout robot");
      await act(async () => element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await click("Approve collection");
      expect(decide).not.toHaveBeenCalled();
      await click("Confirm and notify Manager");
      expect(sendMessage).not.toHaveBeenCalled();
      await click("Approve collection");
      await click("Confirm and notify Manager");
      expect(decide.mock.calls[0][0]).toEqual(decide.mock.calls[1][0]);
      expect(decide.mock.calls[1][0]).toMatchObject({ action: "approve", expectedVersion: 3, selections: [{ assetId: "scout", revision: 1 }] });
      expect(element.textContent).toContain("✓ Approved");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      await click("Retry message");
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(decide).toHaveBeenCalledTimes(2);

      // An offline decision has not attempted a Chat send. Reconnecting alone must not send it.
      library = state;
      const initial = {};
      const review = (canNotify: boolean) => <ArtifactReviewWorkspace key="offline" bootstrap={bootstrap} client={port}
        projectId="p" dock={{ hidden: true, onHiddenChange: vi.fn() }} commands={{ sendMessage }} canNotify={canNotify}
        onBack={vi.fn()} onClose={undefined} initial={initial} />;
      await act(async () => root.render(review(false)));
      await act(async () => element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await click("Approve collection");
      await click("Confirm and notify Manager");
      expect(element.textContent).toContain("Message not sent");
      expect([...element.querySelectorAll("button")].find(item => item.textContent === "Send message")?.disabled).toBe(true);
      await act(async () => root.render(null));
      await act(async () => root.render(review(true)));
      expect(element.textContent).toContain("Approval saved for 1 asset.");
      expect(sendMessage).toHaveBeenCalledTimes(2);
      await click("Send message");
      expect(sendMessage).toHaveBeenCalledTimes(3);
      expect(decide).toHaveBeenCalledTimes(3);
    } finally { await act(async () => root.unmount()); }
  }, fixtures);
}
