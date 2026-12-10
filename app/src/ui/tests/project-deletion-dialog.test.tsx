/** Checks duplicate clicks cannot submit another deletion while the first confirmation is pending. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ProjectDeletionDialog } from "../ProjectDeletionDialog.js";
import { assertUICase } from "../../tests/scenario-case.js";

it("UI-157/NFR-MNT-001: project-deletion-dialog scenario", async () => {
  {
    let container: HTMLDivElement;

    let root: Root;

    /** Creates the deletion-dialog mount. */
    const scenarioFixture0 = () => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
      };

    /** Unmounts the pending-dialog fixture and removes its container. */
    const scenarioFixture1 = () => {

        act(() => root.unmount());
        container.remove();
      };

    await assertUICase("MEM-105: submits deletion once while confirmation is pending", async () => {
        let resolveDelete: ((deleted: boolean) => void) | undefined;
        const deleteProject = vi.fn(
          () => new Promise<boolean>((resolve) => {
            resolveDelete = resolve;
          }),
        );
        const onClose = vi.fn();

        act(() => {
          root.render(
            <ProjectDeletionDialog
              candidate={{ id: "project-1", name: "Project Alpha", attentionCount: 0 }}
              deleteProject={deleteProject}
              onClose={onClose}
            />,
          );
        });

        const confirm = [...container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent?.trim() === "Delete project",
        ) as HTMLButtonElement;
        const cancel = [...container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent?.trim() === "Cancel",
        ) as HTMLButtonElement;

        act(() => confirm.click());
        expect(confirm.disabled).toBe(true);
        expect(cancel.disabled).toBe(true);
        confirm.click();
        expect(deleteProject).toHaveBeenCalledTimes(1);

        await act(async () => {
          resolveDelete?.(true);
          await Promise.resolve();
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
