/** Keep the service's runtime readiness snapshot for the model pickers, Team setup and the connection dialog (STAFF-120, UI-157). */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AutonomousCodingAgentReadiness, AutonomousCodingAgentReadinessPort } from "../core/coding-agent-readiness.js";
import type { useCodingAgentDiagnostics } from "./useCodingAgentDiagnostics.js";

const READINESS_UNREADABLE = "Saved provider status could not be loaded. Open Settings → Agents to refresh.";

/**
 * Read the snapshot on mount and after Settings closes, follow the port's updates, and read it again on request, recording a
 * bounded diagnostic when that read fails. A newer read supersedes an older one.
 */
export function useRuntimeReadiness(
  port: AutonomousCodingAgentReadinessPort | undefined,
  settingsOpen: boolean,
  setConnectionStatus: (status: string) => void,
  diagnostics: Pick<ReturnType<typeof useCodingAgentDiagnostics>, "clear" | "readiness">,
) {
  const [observations, setObservations] = useState<readonly AutonomousCodingAgentReadiness[]>([]);
  const latest = useRef(0);
  const { clear, readiness } = diagnostics;

  useEffect(() => port?.subscribe?.(setObservations), [port]);

  useEffect(() => {
    const request = ++latest.current;
    if (port === undefined) {
      setObservations([]);
      return;
    }
    let active = true;
    // Read providers on mount and after Settings closes; pickers retain the snapshot.
    if (settingsOpen) return;
    void port.observe().then(
      (value) => {
        if (!active || request !== latest.current) return;
        setObservations(value);
        setConnectionStatus("");
      },
      () => {
        if (!active || request !== latest.current) return;
        setConnectionStatus(READINESS_UNREADABLE);
      },
    );
    return () => {
      active = false;
    };
  }, [port, settingsOpen, setConnectionStatus]);

  /** Read the newest runtime snapshot and record bounded failure diagnostics. */
  const observe = useCallback(async (): Promise<void> => {
    if (port === undefined) return;
    const request = ++latest.current;
    clear();
    try {
      const value = await port.observe();
      if (request !== latest.current) return;
      setObservations(value);
      setConnectionStatus("");
    } catch {
      if (request !== latest.current) return;
      setConnectionStatus(READINESS_UNREADABLE);
      readiness("AUTONOMOUS_RUNTIME_OBSERVE_FAILED");
    }
  }, [port, clear, readiness, setConnectionStatus]);

  return { observations, observe } as const;
}
