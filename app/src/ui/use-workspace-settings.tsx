import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { WorkspaceAgentBinding } from "../core/project-registry.js";
import type { AgentTeamWorkspaceProps } from "./AgentTeamWorkspace.js";
import type { useProjectEntry } from "./project-creation.js";
import { useCodingAgentDiagnostics } from "./useCodingAgentDiagnostics.js";
import { useRuntimeReadiness } from "./use-runtime-readiness.js";

const FactoryWorkspaceSettings = lazy(() => import("./FactoryWorkspaceSettings.js"));

/** Isolate the settings lifecycle, runtime readiness and project import handoff from pane layout. */
export function useWorkspaceSettings({ projection, commands, onAppSettingsVisibilityChange, autonomousReadiness,
  diagnostics, remoteWorkers, providerAccountBootstrap, keychain, mcpBrowser, runtimeDependencies }: AgentTeamWorkspaceProps,
  setProjectEditor: ReturnType<typeof useProjectEntry>["setEditor"], setConnectionStatus: (message: string) => void) {
  const connectionDiagnostics = useCodingAgentDiagnostics(diagnostics);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { observations: autonomousObservations, observe: observeReadiness } =
    useRuntimeReadiness(autonomousReadiness, settingsOpen, setConnectionStatus, connectionDiagnostics);
  const [settingsLanding, setSettingsLanding] = useState<"personalization" | "general" | "data-support" | "agents" | "phone" | "token-budget">("personalization");
  const [initialProvider, setInitialProvider] = useState<WorkspaceAgentBinding>();
  const settingsScope = useMemo(
    () => projection.scope,
    [
      projection.scope.authorizationGeneration,
      projection.scope.dataClassification,
      projection.scope.environment,
      projection.scope.organization,
      projection.scope.projectId,
      projection.scope.projectName,
    ],
  );
  /** Keep local settings visibility and the parent’s modal visibility observation in sync. */
  const setAppSettingsVisible = useCallback(
    (visible: boolean) => {
      onAppSettingsVisibilityChange?.(visible);
      setSettingsOpen(visible);
    },
    [onAppSettingsVisibilityChange],
  );
  /** Dismiss settings through the shared visibility callback. */
  const closeSettings = useCallback(
    () => setAppSettingsVisible(false),
    [setAppSettingsVisible],
  );
  /** Dismiss settings and open an empty project-definition import draft. */
  const chooseSettingsImportFile = useCallback(() => {
    setAppSettingsVisible(false);
    setProjectEditor({ mode: "import", name: "", definition: "", status: "" });
  }, [setAppSettingsVisible]);
  useEffect(
    () => () => onAppSettingsVisibilityChange?.(false),
    [onAppSettingsVisibilityChange],
  );
  const settingsImportFile = commands.importProjectDefinition === undefined
    ? undefined
    : chooseSettingsImportFile;
  /** Refresh observed runtime choices after remote-worker settings report a change. */
  const handleRemoteWorkersChanged = useCallback(
    () => void observeReadiness(),
    [observeReadiness],
  );
  /** Select the requested settings landing page and open the settings surface. */
  const openAppSettings = (landing: typeof settingsLanding = "personalization", provider?: WorkspaceAgentBinding): void => {
    setInitialProvider(provider);
    setSettingsLanding(landing);
    setAppSettingsVisible(true);
  };
  const settingsDialog = settingsOpen && (
    <Suspense fallback={<div role="status">Opening Settings…</div>}>
      <FactoryWorkspaceSettings
        initialTab={settingsLanding}
        initialProvider={initialProvider}
        scope={settingsScope}
        {...(commands.projectArchive === undefined ? {} : { archiveControls: {
          archive: commands.projectArchive, openProject: commands.selectProject,
          knownProject: (projectId: string) => projection.projects.some(({ id }) => id === projectId),
        } })}
        {...(remoteWorkers === undefined ? {} : { remoteWorkers })}
        {...(providerAccountBootstrap === undefined ? {} : { providerAccountBootstrap })}
        {...(keychain === undefined ? {} : { keychain })}
        {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
        {...(diagnostics === undefined ? {} : { diagnostics })}
        {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
        onSelectProjectWorkspace={commands.selectProjectWorkspace}
        onRemoteWorkersChanged={handleRemoteWorkersChanged}
        onChooseImportFile={settingsImportFile}
        onClose={closeSettings}
      />
    </Suspense>
  );
  return { openAppSettings, settingsOpen, settingsDialog, connectionDiagnostics, autonomousObservations };
}
