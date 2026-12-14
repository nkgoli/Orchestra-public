/** Present project and agent drafts, native folder selection and explicit runtime connection controls. */

import { TEAM_ROLE_LABELS } from "../core/project-team.js";
import { lazy, Suspense, useState } from "react";
import { MAX_DEFINITION_BYTES } from "../core/project-definition-limits.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { ProviderAccountProjection } from "../core/provider-account.js";
import {
  AgentFace,
  FactoryIcon,
  MAX_ROLE_INSTRUCTIONS_LENGTH,
  type AgentEditor,
  type ProjectEditor,
  type RuntimeLaunchPreferences,
  type WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";
import { AGENT_CHARACTERS } from "./agent-character-catalog.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { ProjectCreationProgress } from "./ProjectCreationProgress.js";
import "./project-editor-layout.css";
import "./agent-connection.css";

const FactoryManagedRuntimeCards = lazy(async () => {
  const cards = await import("./FactoryManagedRuntimeCards.js");
  return { default: cards.FactoryManagedRuntimeCards };
});

export interface FactoryWorkspaceDialogsProps {
  readonly editor: AgentEditor | undefined;
  readonly projectEditor: ProjectEditor | undefined;
  readonly connectingAgent: WorkspaceAgent | undefined;
  readonly autonomousObservations: readonly AutonomousCodingAgentReadiness[];
  readonly providerAccounts?: ProviderAccountProjection | undefined;
  readonly providerAccountStatus?: "notConfigured" | "loading" | "ready" | "unavailable";
  readonly connectionStatus: string;
  readonly connectionDiagnosticId?: string;
  readonly onEditorChange: (editor: AgentEditor) => void;
  readonly onProjectEditorChange: (editor: ProjectEditor) => void;
  readonly onSaveEditor: () => void;
  readonly onSaveProject: () => void;
  readonly onCloseEditor: () => void;
  readonly onCloseProject: () => void;
  readonly onCloseConnection: () => void;
  readonly onConnectManaged: (
    agent: WorkspaceAgent,
    observation: AutonomousCodingAgentReadiness,
    preferences: RuntimeLaunchPreferences,
  ) => void;
  readonly onOpenProviderSettings?: () => void;
  readonly onOpenDiagnostics?: () => void;
}

/** Keep dialog drafts under parent ownership and guard native picker replies against a closed or replaced selection. */
export function FactoryWorkspaceDialogs({
  editor,
  projectEditor,
  connectingAgent,
  autonomousObservations,
  providerAccounts,
  providerAccountStatus = "notConfigured",
  connectionStatus,
  connectionDiagnosticId,
  onEditorChange,
  onProjectEditorChange,
  onSaveEditor,
  onSaveProject,
  onCloseEditor,
  onCloseProject,
  onCloseConnection,
  onConnectManaged,
  onOpenProviderSettings,
  onOpenDiagnostics,
}: FactoryWorkspaceDialogsProps) {
  const projectPending = projectEditor?.pending === true;
  const projectFormless = projectEditor !== undefined && projectEditor.mode !== "import";
  const [connectSlot, setConnectSlot] = useState<HTMLDivElement | null>(null);
  const [characterQuery, setCharacterQuery] = useState("");
  const normalizedCharacterQuery = characterQuery.trim().toLocaleLowerCase();
  const visibleCharacters = normalizedCharacterQuery.length === 0
    ? AGENT_CHARACTERS
    : AGENT_CHARACTERS.filter((character) =>
        [character.name, character.defaultRole, character.personality].some((value) =>
          value.toLocaleLowerCase().includes(normalizedCharacterQuery)
        )
      );

  return (
    <>
      {projectEditor !== undefined && (
        <div className="factory-dialog-backdrop">
          <section
            className={`factory-dialog${projectFormless ? " factory-project-editor--create" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="project-editor-title"
          >
            <header>
              <div>
                <h2 id="project-editor-title">
                  {projectEditor.mode === "import" ? "Import project definition" : projectEditor.name}
                </h2>
                {projectEditor.mode === "import" && <p>Definitions bring configuration only. Credentials, history, and authority are never imported.</p>}
              </div>
              <button
                type="button"
                aria-label="Close project editor"
                onClick={onCloseProject}
                disabled={projectPending}
              >
                <FactoryIcon name="x" />
              </button>
            </header>
            {projectFormless ? null : (
              <>
                <label>
                  Project definition JSON
                  <textarea
                    autoFocus
                    rows={10}
                    disabled={projectPending}
                    value={projectEditor.definition}
                    placeholder='{"schemaVersion":1,"projectName":"Imported project",...}'
                    onChange={(event) =>
                      onProjectEditorChange({
                        ...projectEditor,
                        definition: event.target.value,
                        status: "",
                        review: undefined,
                      })
                    }
                  />
                </label>
                <label className="factory-file-input">
                  Or choose a definition file
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={projectPending}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file === undefined) return;
                      if (file.size > MAX_DEFINITION_BYTES) {
                        onProjectEditorChange({
                          ...projectEditor,
                          status: "Definition rejected: tooLarge.",
                          review: undefined,
                        });
                        return;
                      }
                      void file.text().then((definition) =>
                        onProjectEditorChange({
                          ...projectEditor,
                          definition,
                          status: "",
                          review: undefined,
                        }),
                      );
                    }}
                  />
                </label>
              </>
            )}
            {projectEditor.mode === "import" &&
              projectEditor.review !== undefined && (
                <section
                  className="factory-project-review"
                  aria-label="Import review"
                >
                  <strong>{projectEditor.review.projectName}</strong>
                  <span>
                    {projectEditor.review.added.length} channels added;{" "}
                    {projectEditor.review.removed.length} removed;{" "}
                    {projectEditor.review.changed.length} settings changed.
                  </span>
                  <span>
                    {projectEditor.review.requiresAuthorization.length === 0
                      ? "No provider connections requested."
                      : `${projectEditor.review.requiresAuthorization.length} provider connections will remain unauthorized.`}
                  </span>
                </section>
              )}
            {projectFormless && projectEditor.pending ? (
              <ProjectCreationProgress progress={projectEditor.creationProgress} />
            ) : projectEditor.status.length > 0 && (
              <p role="status">{projectEditor.status}</p>
            )}
            {/* ADR-328 §1/ADR-491: while a project is prepared its card shows only the stages; Try again follows a failure. */}
            {!(projectFormless && projectPending) && <footer>
              <button type="button" onClick={onCloseProject} disabled={projectPending}>
                Cancel
              </button>
              <button
                type="button"
                className="is-primary"
                disabled={
                  projectPending || (projectEditor.mode === "import" && projectEditor.definition.trim().length === 0)
                }
                onClick={onSaveProject}
              >
                {projectFormless
                  ? "Try again"
                  : projectEditor.review === undefined
                    ? "Review definition"
                    : "Confirm import"}
              </button>
            </footer>}
          </section>
        </div>
      )}

      {editor !== undefined && (
        <div className="factory-dialog-backdrop">
          <section
            className="factory-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="agent-editor-title"
          >
            <header>
              <h2 id="agent-editor-title">
                {editor.mode === "addManager"
                  ? "New Agent"
                  : editor.mode === "addConsultant"
                    ? "New subagent profile"
                    : "Edit agent"}
              </h2>
              <button
                type="button"
                aria-label="Close agent editor"
                onClick={onCloseEditor}
              >
                <FactoryIcon name="x" />
              </button>
            </header>
            <label>
              Agent name
              <input
                value={editor.name}
                placeholder="e.g. Maya"
                onChange={(event) =>
                  onEditorChange({ ...editor, name: event.target.value })
                }
              />
            </label>
            <fieldset>
              <legend>Choose a character</legend>
              <div className="factory-character-search">
                <input
                  type="search"
                  value={characterQuery}
                  aria-label="Search characters"
                  aria-controls="factory-character-options"
                  placeholder={`Search ${AGENT_CHARACTERS.length} characters`}
                  onChange={(event) => setCharacterQuery(event.target.value)}
                />
                <span aria-live="polite">
                  {visibleCharacters.length} of {AGENT_CHARACTERS.length}
                </span>
              </div>
              <div
                className="factory-character-picker"
                id="factory-character-options"
              >
                {visibleCharacters.map((character) => (
                  <button
                    type="button"
                    key={character.id}
                    aria-label={`Choose ${character.name}, ${character.personality}`}
                    aria-pressed={editor.color === character.color}
                    onClick={() => onEditorChange({
                      ...editor,
                      color: character.color,
                      ...(editor.mode === "addManager" ||
                          editor.mode === "addConsultant"
                        ? { name: character.name }
                        : {}),
                    })}
                  >
                    <AgentFace
                      agent={{
                        id: `character:${character.id}`,
                        name: character.name,
                        role: character.defaultRole,
                        color: character.color,
                      }}
                    />
                    <span>
                      <strong>{character.name}</strong>
                      <small>{character.personality}</small>
                    </span>
                  </button>
                ))}
                {visibleCharacters.length === 0 && (
                  <p className="factory-character-picker__empty" role="status">
                    No characters match that search.
                  </p>
                )}
              </div>
            </fieldset>
            {/* ADR-499: the human gives a subagent profile the Designer or Code reviewer role; the Agent remains the Manager. */}
            {(editor.mode === "addConsultant" || editor.mode === "editConsultant") && (
              <fieldset className="factory-agent-editor__role factory-agent-editor__team-role">
                <legend>Role</legend>
                <select aria-label="Role" value={editor.teamRole ?? ""}
                  onChange={(event) => onEditorChange({ ...editor, teamRole: event.target.value === "designer" || event.target.value === "reviewer"
                    ? event.target.value : undefined })}>
                  <option value="">Any work</option>
                  <option value="designer">{TEAM_ROLE_LABELS.designer}</option>
                  <option value="reviewer">{TEAM_ROLE_LABELS.reviewer}</option>
                </select>
                <small className="factory-team-hint">
                  The Agent gives a Designer the design work and a Code reviewer each request's review and fixes, instead of doing them itself.
                </small>
              </fieldset>
            )}
            <fieldset className="factory-agent-editor__role">
              <legend>Profile instructions</legend>
              <textarea
                aria-label="Profile instructions"
                placeholder="Optional instructions every subagent from this profile follows"
                maxLength={MAX_ROLE_INSTRUCTIONS_LENGTH}
                rows={3}
                value={editor.roleInstructions ?? ""}
                onChange={(event) => onEditorChange({ ...editor, roleInstructions: event.target.value })}
              />
              <small className="factory-team-hint">
                Subagents spawned from this profile follow these instructions. The Agent decides what each Task does.
              </small>
            </fieldset>
            <footer>
              <button type="button" onClick={onCloseEditor}>
                Cancel
              </button>
              <button
                type="button"
                className="is-primary"
                disabled={
                  editor.name.trim().length === 0 ||
                  editor.role.trim().length === 0
                }
                onClick={onSaveEditor}
              >
                {editor.mode === "addManager"
                  ? "Assign Agent"
                  : editor.mode === "addConsultant"
                    ? "Add subagent profile"
                    : "Save changes"}
              </button>
            </footer>
          </section>
        </div>
      )}

      {connectingAgent !== undefined && (
        <SelectionSheet className="factory-connect-dialog" title={`Connect ${connectingAgent.name}`}
          headerIcon={<AgentFace agent={connectingAgent} />}
          onClose={onCloseConnection} closeLabel="Close connection dialog"
          footer={<footer className="factory-connect-dialog__footer">
            {onOpenProviderSettings !== undefined && (
              <button type="button" className="factory-connect-dialog__refresh"
                aria-label="Manage models in Settings" title="Manage models in Settings" onClick={onOpenProviderSettings}>
                <FactoryIcon name="settings" />
                <span>Manage models<span> in Settings</span></span>
              </button>
            )}
            <button type="button" onClick={onCloseConnection}>Cancel</button>
            <div className="factory-connect-dialog__submit" ref={setConnectSlot} />
          </footer>}>
            {autonomousObservations.length === 0 && connectionStatus === "" ? (
              <p role="status">
                No saved agents are available. Choose models in Settings → Agents.
              </p>
            ) : (
              <div className="factory-runtime-grid">
                <Suspense fallback={null}>
                  <FactoryManagedRuntimeCards
                    agent={connectingAgent}
                    connectSlot={connectSlot}
                    observations={autonomousObservations}
                    providerAccounts={providerAccounts}
                    providerAccountStatus={providerAccountStatus}
                    onConnect={onConnectManaged}
                  />
                </Suspense>
              </div>
            )}
            {connectionStatus !== "" && <p role="status">{connectionStatus}</p>}
            {connectionDiagnosticId !== undefined && (
              <div className="factory-connect-dialog__diagnostic">
                <span>
                  Diagnostic ID: <code>{connectionDiagnosticId}</code>
                </span>
                {onOpenDiagnostics !== undefined && (
                  <button type="button" onClick={onOpenDiagnostics}>
                    Open diagnostics
                  </button>
                )}
              </div>
            )}
        </SelectionSheet>
      )}
    </>
  );
}
