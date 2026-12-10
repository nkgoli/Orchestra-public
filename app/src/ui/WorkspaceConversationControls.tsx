/** Present conversation filters, projected canvas choices and Preview launch; report menu visibility so native surfaces can respect DOM overlays. */
import { lazy, Suspense, useEffect, useRef } from "react";
import type { FactoryWorkspaceChatProps } from "./FactoryWorkspaceChat.js";

const ProjectPreviewLaunch = lazy(() => import("./ProjectPreviewLaunch.js"));
type Props = Pick<FactoryWorkspaceChatProps,
  "previewLaunch" | "liveActivity" | "showProvisional" | "onShowProvisional" | "canvases" | "onOpenCanvas"> & {
  readonly onOpenChange?: (open: boolean) => void;
};

/** UI-120/121/159: shared controls; report menu occupancy to native view lifecycle. */
export default function WorkspaceConversationControls({ previewLaunch, liveActivity, showProvisional,
  onShowProvisional, canvases = [], onOpenCanvas = () => undefined, onOpenChange }: Props) {
  const viewMenu = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const menu = viewMenu.current;
    if (menu === null) return;

    /** Close the menu on an outside pointer event without consuming the underlying action. */
    const dismiss = (event: PointerEvent): void => {
      if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };

    /** Close an open menu on Escape and return keyboard focus to its disclosure control. */
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !menu.open) return;
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    menu.ownerDocument.addEventListener("pointerdown", dismiss);
    menu.ownerDocument.addEventListener("keydown", escape);

    return () => {
      menu.ownerDocument.removeEventListener("pointerdown", dismiss);
      menu.ownerDocument.removeEventListener("keydown", escape);
      onOpenChange?.(false);
    };
  }, [onOpenChange]);
  return (
    <>
      {previewLaunch !== undefined && (
        <Suspense fallback={null}>
          <ProjectPreviewLaunch {...previewLaunch} />
        </Suspense>
      )}
      <details ref={viewMenu} className="factory-chat__view-menu"
        onToggle={(event) => onOpenChange?.(event.currentTarget.open)}>
        <summary aria-label="Project view options" data-tip="View options">
          &hellip;
        </summary>
        <div role="menu">
          {liveActivity !== undefined && <label className="factory-chat__live-activity-option">
            <input type="checkbox" role="menuitemcheckbox" aria-label="Show live activity"
              checked={liveActivity.enabled} aria-checked={liveActivity.enabled}
              onChange={(event) => liveActivity.onEnabledChange(event.target.checked)} />
            Show live activity
          </label>}
          <button type="button" role="menuitem" onClick={() => {
            onShowProvisional(!showProvisional);
            viewMenu.current?.removeAttribute("open");
          }}>
            {showProvisional ? "Conversation" : "Technical details"}
          </button>
          {canvases.map(({ envelope }) => (
            <button type="button" role="menuitem" key={envelope.viewKind} onClick={() => {
              onOpenCanvas(envelope.viewKind);
              viewMenu.current?.removeAttribute("open");
            }}>
              Open {envelope.viewKind === "vision" ? "Vision" : envelope.viewKind === "blueprint" ? "Blueprint" : envelope.viewKind}
            </button>
          ))}
        </div>
      </details>
    </>
  );
}
