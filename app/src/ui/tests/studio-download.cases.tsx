/** UI-160. Studio downloads are explicit, complete and inert in the app. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { StudioDownload } from "../StudioDownload.js";

/** Run the sealed Studio download checks in the project cockpit journey. */
export async function checkStudioDownload() {
  await assertUICase("downloads the selected file only on a click and never runs its contents", async () => {
    const rootNode = document.createElement("div");
    const root = createRoot(rootNode);
    const created = vi.fn((_blob: Blob) => "blob:test");
    const revoked = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: created, revokeObjectURL: revoked }));
    vi.useFakeTimers();
    try {
      const dir = "studio/889132bc-46d6-450b-847f-73a61021e549/";
      const html = { relativePath: dir + "index.html", content: "<script>bad()</script>", mediaType: "text/html",
        language: "html", truncated: false, byteLength: 22 };
      for (const file of [{ ...html, truncated: true }, { ...html, relativePath: dir + "other.html" },
        { ...html, relativePath: "other/" + dir + "index.html" }]) {
        act(() => root.render(<StudioDownload file={file} />));
        expect(rootNode.children.length).toBe(0);
      }
      act(() => root.render(<StudioDownload file={html} />));
      expect(rootNode.querySelector("script")).toBeNull();
      expect(created).not.toHaveBeenCalled();
      act(() => rootNode.querySelector("button")!.click());
      expect(click.mock.contexts[0]).toMatchObject({ download: "index.html" });
      expect(created.mock.calls[0][0].type).toBe("application/octet-stream");
      const model = { kind: "media", relativePath: dir + "model.stl", bytes: new Uint8Array([0, 255, 1]),
        mediaType: "model/stl", byteLength: 3, truncated: false } as const;
      act(() => root.render(<StudioDownload file={model} />));
      act(() => rootNode.querySelector("button")!.click());
      expect(click.mock.contexts[1]).toMatchObject({ download: "model.stl" });
      expect(created.mock.calls[1][0].size).toBe(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(revoked).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
      click.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }, { before: [], after: [] });
}
