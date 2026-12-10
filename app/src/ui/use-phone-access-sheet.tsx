/** ADR-368: the Use on phone sheet's open state and dialog, kept out of the workspace controller. */
import { lazy, Suspense, useState } from "react";
import type { ConnectionBootstrap } from "../shell/ports.js";

const PhoneAccessSheet = lazy(() => import("./PhoneAccessSheet.js"));

/** Open the sheet from the toolbar; it pairs a phone with the project in view over the local service. */
export function usePhoneAccessSheet(bootstrap: ConnectionBootstrap | undefined, projectId: string | null | undefined,
  projectName: string, openSettings: () => void) {
  const [open, setOpen] = useState(false);
  const dialog = open && bootstrap !== undefined && (
    <Suspense fallback={<div role="status">Opening Use on phone…</div>}>
      <PhoneAccessSheet bootstrap={bootstrap} {...(projectId === undefined || projectId === null ? {} : { projectId, projectName })}
        onClose={() => setOpen(false)} onOpenSettings={() => { setOpen(false); openSettings(); }} />
    </Suspense>
  );
  return { open, dialog, toolbar: bootstrap === undefined ? {} : { onPhone: () => setOpen(true) } };
}
