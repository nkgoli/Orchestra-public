/** Exercise the public Design entry, sealed-file navigation and separate decision and notification receipts. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ReviewAsset, ReviewCommand, ReviewLibrary, ReviewRevision } from "@orchestra/schemas/wire/artifact-review";
import { artifactReviewClient, type ArtifactReviewPort } from "../../client/artifact-review.js";
import { assertUICase } from "../../tests/scenario-case.js";
import ArtifactReviewWorkspace from "../ArtifactReviewWorkspace.js";
import { reviewSource, revisionMessage } from "../ArtifactReviewPanel.js";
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
    const query = new URL(String(fetcher.mock.calls.at(-1)![0])).searchParams;
    expect(Object.fromEntries(query)).toEqual(reviewSource(file));
    fetcher.mockResolvedValueOnce(new Response("not a model", { headers: { "Content-Type": "text/html" } }));
    await expect(client.file(file, signal)).rejects.toThrow(/incomplete/u);
    expect(() => artifactReviewClient({ ...bootstrap, serviceBaseUrl: "https://example.invalid" }, "p")).toThrow();
    await expect(artifactReviewClient(bootstrap, "p", async () => Response.json({ version: 2 })).list(signal)).rejects.toThrow();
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
      const image = new Blob(["image"]);
      const draft = { note: "Wider visor", image };
      expect(revisionMessage(robot, 1, draft).image).toBeUndefined();
      expect(revisionMessage(robot, 1, { ...draft, share: true })).toMatchObject({ text: expect.stringContaining("Scout robot"), image });
    } finally { await act(async () => root.unmount()); }
  }, fixtures);

  await assertUICase("UI-160: collection approval is explicit, exact and reconciled separately from Manager notification", async () => {
    const element = document.createElement("div"), root = createRoot(element);
    const sendMessage = vi.fn(async () => true).mockResolvedValueOnce(false);
    const decide = vi.fn(async (_command: ReviewCommand) => ({ ...state, assets: [{ ...robot, approvedRevision: 1 }], version: 4 }))
      .mockRejectedValueOnce(new Error("network"));
    const port: ArtifactReviewPort = { list: async () => state, decide, file: vi.fn() };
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
      expect(element.textContent).toContain("Approved for game");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      await click("Retry message");
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(decide).toHaveBeenCalledTimes(2);

      // An offline decision has not attempted a Chat send. Reconnecting alone must not send it.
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
      await act(async () => root.render(review(true)));
      expect(sendMessage).toHaveBeenCalledTimes(2);
      await click("Send message");
      expect(sendMessage).toHaveBeenCalledTimes(3);
      expect(decide).toHaveBeenCalledTimes(3);
    } finally { await act(async () => root.unmount()); }
  }, fixtures);
}
