/** ADR-329: words for the agent tools' first-launch setup, shared by the app's card and Settings. */
import type { RuntimeSetupStatus } from "../shell/ports.js";

const MEGABYTE = 1024 * 1024;

/** Whole megabytes, the way Windows shows file sizes. */
export function megabytes(bytes: number): string {
  return `${Math.round(bytes / MEGABYTE).toLocaleString("en-US")} MB`;
}

/** One line for a running setup: bytes while downloading, otherwise the file check. */
export function setupProgressText(status: Extract<RuntimeSetupStatus, { state: "running" }>): string {
  return status.stage === "downloading" && status.totalBytes > 0
    ? `${megabytes(status.completedBytes)} of ${megabytes(status.totalBytes)}`
    : "Verifying agent tool files…";
}

/** Plain words for a closed failure code; nothing from the code itself is shown. */
export function setupFailureText(code: string): string {
  switch (code) {
    case "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED":
    case "RUNTIME_DEPENDENCY_DOWNLOAD_UNAVAILABLE":
      return "Orchestra couldn’t download them. Check your connection and try again, or use packs you’ve already downloaded.";
    case "RUNTIME_DEPENDENCY_INTEGRITY_FAILED":
      return "A file didn’t match this release, so nothing was installed. Try again.";
    case "RUNTIME_DEPENDENCY_INSTALL_FAILED":
      return "They couldn’t be saved in your Orchestra folder. Check the free disk space and try again.";
    case "RUNTIME_DEPENDENCY_FOLDER_INVALID":
      return "That folder can’t be used. Choose the folder that holds the downloaded packs.";
    case "RUNTIME_DEPENDENCY_INSTALL_IN_PROGRESS":
      return "Installation is already running.";
    default:
      return "This copy of Orchestra couldn’t verify its agent tools. Reinstall Orchestra, then try again.";
  }
}

/** The closed code a rejected native action carries; anything else reads as unverifiable. */
export function actionFailureCode(error: unknown): string {
  return typeof error === "string" && /^[A-Z][A-Z0-9_]{0,95}$/u.test(error) ? error : "";
}
