/** Share project creation, folder opening and definition review between workspace entry surfaces; only opaque folder selections cross the creation port. */
import type { ProjectEditor } from "./FactoryWorkspaceShared.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { useState, type Dispatch, type SetStateAction } from "react";
import { projectCreationFailureMessage, projectFolderFailureReason } from "../core/project-registry.js";
import { newProjectName } from "../core/project-team.js";

type ProjectEntryCommands = Pick<ProjectCockpitCommands, "createProject" | "importProjectDefinition" | "openProjectFolder">;

/** ADR-328: the project card's state and the entry actions both workspace surfaces share, kept outside the workspace controller. */
export function useProjectEntry(names: readonly string[], commands: ProjectEntryCommands) {
  const [editor, setEditor] = useState<ProjectEditor>();
  return {
    editor,
    setEditor,
    /** One click creates the next free "New project"; the card shows only its progress or why it failed. */
    create: (): void => {
      if (commands.createProject === undefined || editor?.pending === true) return;
      const draft: ProjectEditor = { mode: "create", name: newProjectName(names), definition: "", status: "" };
      setEditor(draft);
      void createProjectFromEditor(draft, commands.createProject, setEditor);
    },
    openFolder: (): void => void openFolderFromEditor(editor, commands.openProjectFolder, setEditor),
    openImport: (): void => setEditor({ mode: "import", name: "", definition: "", status: "" }),
    submit: (): void => void submitProjectEditor(editor, commands, setEditor),
  };
}

/** ADR-328/178: Open folder… opens the chosen folder as its project; the card appears with the service's stages and stays only to say why it failed. */
async function openFolderFromEditor(
  editor: ProjectEditor | undefined,
  open: ProjectEntryCommands["openProjectFolder"],
  update: (editor: ProjectEditor | undefined) => void,
): Promise<void> {
  if (open === undefined || editor?.pending === true) return;
  const draft: ProjectEditor = { mode: "folder", name: "Open folder", definition: "", status: "" };
  let pending = true;
  try {
    await open((creationProgress) => { if (pending) update({ ...draft, pending: true, creationProgress }); });
    update(undefined);
  } catch (error: unknown) {
    update({ ...draft, status: projectFolderFailureReason(error) ?? "Couldn’t open the folder. Your current project is unchanged. Try choosing the folder again." });
  } finally { pending = false; }
}

/** Keep explicit project-entry orchestration outside the workspace controller. */
export async function submitProjectEditor(
  editor: ProjectEditor | undefined,
  commands: ProjectEntryCommands,
  update: Dispatch<SetStateAction<ProjectEditor | undefined>>,
): Promise<void> {
  if (editor === undefined || editor.pending) return;
  if (editor.mode === "folder") {
    await openFolderFromEditor(editor, commands.openProjectFolder, update);
    return;
  }
  if (editor.mode === "create" && commands.createProject !== undefined) {
    await createProjectFromEditor(editor, commands.createProject, update);
    return;
  }
  if (editor.mode === "import" && commands.importProjectDefinition !== undefined) {
    if (editor.definition.trim().length === 0) return;
    if (editor.review === undefined) { await reviewProjectDefinition(editor, update); return; }
    // ADR-491: the import opens the project too, so the dialog takes no second click meanwhile.
    update({ ...editor, pending: true, status: "Importing definition…" });
    const imported = await commands.importProjectDefinition(editor.definition).catch(() => undefined);
    if (imported === undefined) {
      update({ ...editor, pending: false, status: "The definition could not be imported." });
      return;
    }
    update(undefined);
  }
}

/** The configuration-only parser is needed only for explicit definition review. */
export async function reviewProjectDefinition(
  editor: ProjectEditor,
  update: Dispatch<SetStateAction<ProjectEditor | undefined>>,
): Promise<void> {
  try {
    const { importDefinition } = await import("../core/project-definition.js");
    const inspected = importDefinition(editor.definition, { resolvesReference: () => false });

    update((current) => current !== editor ? current : inspected.ok
      ? { ...editor, review: inspected.diff, status: "Review the configuration changes, then confirm the import." }
      : { ...editor, status: `Definition rejected: ${inspected.reason}.` });
  } catch {

    update((current) => current !== editor ? current : {
      ...editor, status: "Definition review could not be loaded. Try again.",
    });
  }
}

/** ADR-328: one-click creation in an Orchestra workspace; folders open through their own command. */
export async function createProjectFromEditor(
  editor: ProjectEditor,
  create: NonNullable<ProjectCockpitCommands["createProject"]>,
  update: (editor: ProjectEditor | undefined) => void,
): Promise<void> {
  const name = editor.name.trim();
  if (editor.mode !== "create" || editor.pending || name.length === 0) return;
  update({ ...editor, pending: true, status: "Creating project…" });
  let pending = true;
  try {
    const created = await create(name, undefined,
      (creationProgress) => {
        if (pending) update({ ...editor, pending: true, status: "Creating project…", creationProgress });
      });
    if (created !== undefined) { update(undefined); return; }
  } catch (error: unknown) {
    update({ ...editor, pending: false, status: projectCreationFailureMessage(error) });
    return;
  } finally {
    pending = false;
  }
  update({ ...editor, pending: false, status: projectCreationFailureMessage(undefined) });
}
