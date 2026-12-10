/** Connect agent-readiness failures to bounded native diagnostics and an optional reveal action. */

import { useCallback, useState } from "react";

import type { DiagnosticsPort } from "../shell/ports.js";

/** Track the last resolved diagnostic receipt without letting diagnostic persistence failures replace the readiness UI. */
export function useCodingAgentDiagnostics(
  diagnostics: DiagnosticsPort | undefined,
) {
  const [diagnosticId, setDiagnosticId] = useState<string>();
  /** Clear the displayed diagnostic reference without removing the persisted record. */
  const clear = useCallback(() => setDiagnosticId(undefined), []);
  /** Request a bounded readiness diagnostic and expose the returned reference when recording succeeds. */
  const record = useCallback(
    (reasonCode: string): void => {
      setDiagnosticId(undefined);
      void diagnostics
        ?.record({
          code: "APP_CODING_AGENT_READINESS_FAILED",
          severity: "error",
          reasonCode,
        })
        .then((receipt) => setDiagnosticId(receipt.diagnosticId))
        .catch(() => undefined);
    },
    [diagnostics],
  );
  /** Report a readiness reason through the hook’s shared diagnostic callback. */
  const readiness = useCallback(
    (reasonCode: string) =>
      record(reasonCode),
    [record],
  );
  /** Expose native diagnostic reveal only when a diagnostics port exists. */
  const open =
    diagnostics === undefined ? undefined : () => void diagnostics.reveal();
  return {
    diagnosticId,
    clear,
    readiness,
    open,
  } as const;
}
