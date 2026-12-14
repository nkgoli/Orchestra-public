/** Phase review links must preserve the exact submission even when several Tasks use the same filename. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { OpenAssetReview } from "../CanvasModePanes.js";
import { ReviewMedia, reviewedMedia } from "../PhaseReviewMedia.js";

const fixtures = { before: [], after: [] };
const output = { workItemId: "task:film", submissionId: "s1", outputRevision: "1".repeat(64) };
const delivery = (files: string[]) => ({ output, files, fileCount: files.length, title: "Film", summary: "Ready" });

/** Check whole-path matching, bounded disclosure and on-demand Studio navigation. */
export async function checkReviewMedia() {
  await assertUICase("UI-160: phase media links prefer cited files and never borrow another Task's output", () => {
    const path = "film/final cut.mp4";
    const first = delivery([path, "screenshots/pond.png", "test/final cut.mp4"]);
    const other = { ...first, output: { ...output, workItemId: "task:second", submissionId: "s2", outputRevision: "2".repeat(64) } };
    expect(reviewedMedia([first, other], ["Artifacts/deliverable:task:second/film/final%20cut.mp4"]))
      .toEqual([{ path, title: "Film", output: other.output, kind: "video" }]);
    expect(reviewedMedia([first], ["output/film/final cut.mp4", path])).toHaveLength(1);
    expect(reviewedMedia([first], ["output/missing.mp4"])).toEqual([]);
    expect(reviewedMedia([first], ["Artifacts/deliverable:task:second/film/final%20cut.mp4"])).toEqual([]);
    expect(reviewedMedia([{ ...first, filesUnavailable: true }], [path])).toEqual([]);
    expect(reviewedMedia([delivery(["README.md", "index.html", "other/recipe.json"])], [])).toEqual([]);

    const folder = "studio/01234567-89ab-4cde-8fab-0123456789ab/";
    expect(reviewedMedia([delivery([folder + "recipe.json"])], [])).toEqual([]);
    expect(reviewedMedia([delivery([folder + "recipe.json", folder + "index.html", "test.png"])], [folder + "index.html"]))
      .toEqual([{ path: folder + "recipe.json", title: "Film", output, kind: "studio" }]);
  }, fixtures);

  await assertUICase("UI-160: inspect submitted media directly from phase review without preloading bytes", async () => {
    const host = document.createElement("div"), root = createRoot(host), open = vi.fn();
    const files = ["final.mp4", "image.jpg", "sound.ogg", "pond.glb", "art.png"];
    const panel = <ReviewMedia deliveries={[delivery(files)]} artifacts={[]} />;
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".phase-media__file")];
    try {
      await act(async () => root.render(panel));
      expect(host.childElementCount).toBe(0);
      await act(async () => root.render(<OpenAssetReview.Provider value={open}>{panel}</OpenAssetReview.Provider>));
      expect(open).not.toHaveBeenCalled();
      expect(buttons().map(button => button.getAttribute("aria-label"))).toEqual(["Watch video final.mp4", "View image image.jpg", "Listen sound.ogg"]);
      for (const button of buttons()) await act(async () => button.click());
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Next media"]')!.click());
      expect(buttons()).toHaveLength(2);
      for (const button of buttons()) await act(async () => button.click());
      expect(open.mock.calls).toEqual(files.map(path => [{ ...output, path }]));
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Previous media"]')!.click());
      expect(buttons()[0].textContent).toContain("final.mp4");
    } finally {
      await act(async () => root.unmount());
    }
  }, fixtures);
}
