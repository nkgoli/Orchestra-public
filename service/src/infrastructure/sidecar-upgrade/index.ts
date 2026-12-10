/** Export upgrade journals, database recovery and development lifecycle composition; native release effects remain injected. */
export { FileUpgradeJournal } from "./file-upgrade-journal.js";
export { ModeASidecarUpgradeBackend } from "./mode-a-upgrade-backend.js";
export type {
  ModeASidecarUpgradeOptions,
  SidecarReleaseOperations,
  SqliteForwardMigration,
} from "./mode-a-upgrade-backend.js";
export {
  FileLifecycleConfirmation,
  FileStagedUpgradeCatalog,
} from "./file-helper-authority.js";
export { createDevelopmentSidecarLifecycleHelper } from "./development-lifecycle-composition.js";
export type { DevelopmentLifecycleCompositionOptions } from "./development-lifecycle-composition.js";
export { FileDevelopmentReleaseOperations } from "./development-release-operations.js";
