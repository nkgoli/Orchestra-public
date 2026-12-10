/** Checks saved-output disclosure, explicit file/preview actions, and bounded service-projected file counts. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import {
  DeliveredFilesCard,
  displayOutputPath,
} from "../DeliveredFilesCard.js";
import type { ProjectDeliverySummaryProjection } from "../../core/delivery-summary.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Mounts an isolated delivery card fixture. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the delivery card and removes the fixture. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Builds delivery metadata with the first three files collapsed and exact remaining-file counts. */
function delivery(files: readonly string[]): ProjectDeliverySummaryProjection {
  return {
    title: "Build the web app",
    summary: "Delivered a self-contained web app.",
    files,
    fileCount: files.length,
    filePreview: {
      collapsedFiles: files.slice(0, 3),
      moreFileCount: Math.max(0, files.length - 3),
      omittedFileCount: 0,
    },
  };
}

it("UI-157/NFR-MNT-001: delivered-files-card scenario", async () => {
  {
    await assertUICase("shows a bounded relative file summary and expands on demand", () => {

        act(() =>
          root.render(
            <DeliveredFilesCard
              delivery={delivery([
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\index.html",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\styles.css",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\app.js",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\README.md",
              ])}
              onOpenPreview={vi.fn()}
            />,
          ),
        );

        expect(container.textContent).toContain("4 files saved in Output");
        expect(container.textContent).toContain("index.html");
        expect(container.textContent).toContain("styles.css");
        expect(container.textContent).toContain("app.js");
        expect(container.textContent).not.toContain("README.md");
        expect(container.textContent).not.toContain("AppData");

        const more = [...container.querySelectorAll("button")].find(
          ({ textContent }) => textContent === "View 1 more file",
        );

        act(() => more?.click());

        expect(container.textContent).toContain("README.md");
        expect(container.textContent).toContain("Show fewer files");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps Preview an explicit human action without replaying the submission narrative", () => {
        const onOpenPreview = vi.fn();

        act(() =>
          root.render(
            <DeliveredFilesCard
              delivery={delivery(["C:\\project\\output\\index.html"])}
              onOpenPreview={onOpenPreview}
            />,
          ),
        );

        expect(container.querySelector("section")?.getAttribute("aria-label"))
          .toBe("Delivery summary for Build the web app");
        expect(container.textContent).not.toContain("Delivered a self-contained web app.");
        expect(container.textContent).toContain("1 file saved in Output");
        expect(container.textContent).not.toContain("Preview available");
        const open = container.querySelector<HTMLButtonElement>('button[aria-label="Open Preview"]');
        expect(open?.textContent).toBe("Preview");
        expect(onOpenPreview).not.toHaveBeenCalled();

        act(() => open?.click());
        expect(onOpenPreview).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159 collapses the list independently of Preview and never opens a file on disclosure", () => {
        const onOpenPreview = vi.fn();
        const onOpenFile = vi.fn();
        const files = ["output/one.html", "output/two.css", "output/three.js", "output/four.md"];

        act(() => root.render(<DeliveredFilesCard delivery={delivery(files)}
          onOpenPreview={onOpenPreview} onOpenFile={onOpenFile} />));
        const toggle = container.querySelector<HTMLButtonElement>(".delivered-files-card__toggle")!;
        expect(toggle.getAttribute("aria-label")).toBe("4 files saved in Output, collapse file preview");
        const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
        expect(list.hidden).toBe(false);

        act(() => toggle.click());
        expect(list.hidden).toBe(true);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector('button[aria-label="Open Preview"]')?.closest("[hidden]")).toBeNull();

        act(() => toggle.click());

        act(() => container.querySelector<HTMLButtonElement>(".delivered-files-card__more")!.click());
        expect(onOpenPreview).not.toHaveBeenCalled();
        expect(onOpenFile).not.toHaveBeenCalled();
        const file = container.querySelector<HTMLButtonElement>('button[aria-label="Open four.md"]')!;

        act(() => file.click());
        expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("output/four.md");
        expect(onOpenPreview).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157 renders the service ordering and exposes omitted files without inventing diff totals", () => {
        const files = Array.from({ length: 128 }, (_, index) => `output/${index}.txt`);
        const value = { ...delivery(files), fileCount: 130,
          filePreview: { collapsedFiles: files.slice(0, 3), moreFileCount: 125, omittedFileCount: 2 } };

        act(() => root.render(<DeliveredFilesCard delivery={value} onOpenPreview={vi.fn()} />));
        expect(container.textContent).toContain("130 files saved in Output");
        expect(container.textContent).toContain("View 125 more files");
        expect(container.textContent).toContain("Additional files are not shown in this card.");

        expect([...container.querySelectorAll("code")].map((row) => row.textContent)).toEqual(["0.txt", "1.txt", "2.txt"]);

        act(() => container.querySelector<HTMLButtonElement>(".delivered-files-card__more")!.click());
        expect(container.querySelectorAll("code")).toHaveLength(128);
        expect(container.textContent).not.toMatch(/files changed|\+0|−0|Preview available/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-COMP-001 retains a bounded legacy-service list without deriving a numeric more-files label", () => {
        const { filePreview: _preview, ...legacy } = delivery(["z.md", "a.md", "b.md", "c.md"]);

        act(() => root.render(<DeliveredFilesCard delivery={legacy} onOpenPreview={vi.fn()} />));

        expect([...container.querySelectorAll("code")].map((row) => row.textContent)).toEqual(["z.md", "a.md", "b.md"]);
        expect(container.textContent).toContain("View more files");
        expect(container.textContent).not.toContain("View 1 more file");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123 keeps filenames inert and hides an empty list", () => {
        const onOpenPreview = vi.fn();

        act(() => root.render(<DeliveredFilesCard delivery={delivery(["<img src=x>.html"])}
          onOpenPreview={onOpenPreview} />));
        expect(container.querySelector("code")?.textContent).toBe("<img src=x>.html");
        expect(container.querySelectorAll("a, img")).toHaveLength(0);
        expect(onOpenPreview).not.toHaveBeenCalled();

        act(() => root.render(<DeliveredFilesCard delivery={delivery([])} onOpenPreview={onOpenPreview} />));
        expect(container.querySelector("section")).toBeNull();
        act(() => root.render(<DeliveredFilesCard delivery={{ ...delivery([]), filesUnavailable: true }} onOpenPreview={onOpenPreview} />));
        expect(container.textContent).toContain("Output submitted");
        expect(container.textContent).not.toContain("0 files saved in Output");
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Open Preview"]')!.click());
        expect(onOpenPreview).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("derives a compact display label without changing the canonical path", () => {
        expect(displayOutputPath("output/docs/résumé.md")).toBe("docs/résumé.md");
        expect(displayOutputPath("C:\\project\\output\\nested\\index.html")).toBe(
          "nested/index.html",
        );
        expect(displayOutputPath("C:\\project\\generated\\nested\\index.html")).toBe(
          "generated/nested/index.html",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
