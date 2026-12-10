/** Checks the preview-confirmed diagnostic save flow through mocked service and native ports; no archive is written. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { SupportBundlePreview } from "../../core/support-bundle.js";
import { SettingsSupportBundle } from "../SettingsSupportBundle.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates an isolated Settings support-bundle mount. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for React unmount cleanup before removing the fixture. */
const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
};

const preview: SupportBundlePreview = {
  diagnosticId: "diagnostic-1",
  traceId: "trace-1",
  from: "2026-08-30T11:30:00.000Z",
  to: "2026-08-30T12:30:00.000Z",
  windowMinutes: 30,
  maxRecords: 10_000,
  linkDepth: 1,
  maxSegments: 6,
  records: 2,
  omittedRecords: 0,
  segments: 1,
  archiveBytes: 512,
  archiveSha256: "a".repeat(64),
  selectionSha256: "b".repeat(64),
  previewedAt: "2026-08-30T12:01:00.000Z",
  includedCategories: ["selectedTraceRecords"],
  omittedCategories: ["credentials", "prompts", "chatAndTranscripts"],
  retentionNotice: "The bundle is saved locally and never uploaded.",
};

it("UI-157/NFR-MNT-001: settings-support-bundle scenario", async () => {
  {
    await assertUICase("requires preview confirmation before the native save boundary", async () => {
        const client = { preview: vi.fn(async () => ({ status: "ready" as const, preview })) };
        const saveSupportBundle = vi.fn(async () => ({
          status: "created" as const,
          bytes: 512,
          sha256: "a".repeat(64),
          records: 2,
          omittedRecords: 0,
        }));
        await act(async () => {
          root.render(
            <SettingsSupportBundle
              client={client}
              diagnostics={{ record: vi.fn(), reveal: vi.fn(), saveSupportBundle }}
            />,
          );
        });
        expect(container.textContent).not.toContain("Save support bundle…");
        expect(container.querySelector("h2")).toBeNull();
        expect(container.querySelector("h3")?.textContent).toBe("Local support bundle");
        const input = container.querySelector<HTMLInputElement>('input[placeholder="diagnostic-…"]');
        await act(async () => {
          if (input !== null) {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
              ?.set?.call(input, "diagnostic-1");
            input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
          }
        });
        const previewButton = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Preview bundle");
        await act(async () => {
          previewButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(client.preview).toHaveBeenCalledWith(expect.objectContaining({ diagnosticId: "diagnostic-1" }));
        expect(container.textContent).toContain("prompts");
        expect(container.textContent).toContain("never uploaded");

        const saveButton = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Save support bundle…");
        await act(async () => {
          saveButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(saveSupportBundle).toHaveBeenCalledWith({
          scope: expect.objectContaining({ diagnosticId: "diagnostic-1" }),
          confirmed: preview,
        });
        expect(container.textContent).toContain("It was not uploaded");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
