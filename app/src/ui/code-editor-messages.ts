/** ADR-387: plain words for the refusals Code mode's file commands can receive; the codes come from the service's closed list. */

/** A refused save in plain words. */
export function saveFailureMessage(code: string): string {
  switch (code) {
    case "PROJECT_WORKSPACE_FILE_BUSY": return "Another program is using this file, or it is read-only. Close it there and save again.";
    case "PROJECT_WORKSPACE_FILE_REFUSED": return "Code mode doesn’t write here: the path is ignored by Git, private, or reached through a link.";
    case "PROJECT_WORKSPACE_FILE_TOO_LARGE": return "This file is larger than Code mode saves (1 MiB).";
    case "PROJECT_WORKSPACE_FILE_CREDENTIAL": return "This text looks like it contains a credential. Agents read project files, so Code mode won’t save it. Remove the secret and save again.";
    case "PROJECT_WORKSPACE_TEXT_UNSUPPORTED": return "This text has characters Code mode can’t save.";
    case "PROJECT_WORKSPACE_FILE_WRITE_FAILED": return "The disk refused the save. Check the free space and try again.";
    case "PROJECT_WORKSPACE_READ_ONLY": return "This file is read-only here.";
    default: return "Couldn’t save. The project folder isn’t available right now; try again.";
  }
}

/** A refused new file or deletion in plain words. */
export function fileCommandFailureMessage(code: string, command: "create" | "delete"): string {
  switch (code) {
    case "PROJECT_WORKSPACE_FILE_CHANGED": return command === "create" ? "A file with that name already exists."
      : "This file changed on disk since it was read. Open it to see the change, then delete it.";
    case "PROJECT_WORKSPACE_FILE_REFUSED": return "Code mode doesn’t write there: the path is ignored by Git, private, or reached through a link.";
    case "PROJECT_WORKSPACE_PATH_INVALID":
    case "PROJECT_WORKSPACE_REQUEST_INVALID": return "That isn’t a file name Code mode can use.";
    case "PROJECT_WORKSPACE_FILE_BUSY": return "Another program is using this file. Close it there and try again.";
    case "PROJECT_WORKSPACE_FILE_WRITE_FAILED": return "The disk refused the change. Check the free space and try again.";
    default: return "Couldn’t change the project folder right now. Try again.";
  }
}
