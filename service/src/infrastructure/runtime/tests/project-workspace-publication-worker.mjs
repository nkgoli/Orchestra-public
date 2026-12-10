/** Pause project publication after files are applied but before Git index replacement for crash-recovery tests. */

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { LocalProjectGitWorkspace } from "../../../../dist/infrastructure/runtime/local-project-git-workspace.js";

const [root, workspace, encoded, repairIndexLock, repairBoundary] = process.argv.slice(2);
const indexLock = repairIndexLock ?? join(await fs.promises.realpath(workspace), ".git", "index.lock");
const rename = fs.promises.rename;
const link = fs.promises.link;
// Intercept only this process's index promotion; other renames use the original implementation.
fs.promises.rename = async (source, destination) => {
  if (repairBoundary !== "beforeReceipt" && relative(String(source), indexLock) === "") {
    process.send({ boundary: "filesAppliedBeforeIndex" });
    await new Promise(() => { process.on("message", () => undefined); });
  }
  return rename(source, destination);
};
// The repair's result is published only after the file, index and branch effects.
fs.promises.link = async (source, destination) => {
  if (repairBoundary === "beforeReceipt" && String(destination).endsWith(".completed.json")) {
    process.send({ boundary: "headAppliedBeforeReceipt" });
    await new Promise(() => { process.on("message", () => undefined); });
  }
  return link(source, destination);
};
syncBuiltinESMExports();
const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "private"), workspaceRoot: join(root, "workspaces"),
  parentEnvironment: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "global.gitconfig") },
  now: () => "2026-09-08T12:00:00.000Z", createId: randomUUID });
if (repairBoundary) await custody.repairTaskDependencies(JSON.parse(encoded), async () => {});
else await custody.publish(JSON.parse(encoded));
