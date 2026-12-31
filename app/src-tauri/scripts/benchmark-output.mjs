/** Read mixed Git and Output evidence only from the benchmark's own immutable deliveries. */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

/** Only the exact commit's root listing can prove output/ was omitted. File read failures cannot. */
export async function workspaceOmitsOutput(request, id, commit) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(commit)) return false;
  const tree = await request("/projects/" + id + "/workspace/tree?" + new URLSearchParams({ commit })).catch(() => undefined);
  return tree?.commitSha === commit && Array.isArray(tree.entries) && tree.entries.every(
    entry => typeof entry?.path === "string" && !!entry.path && !/[\\/]/u.test(entry.path) &&
      ["file", "directory"].includes(entry.kind) && entry.path.toLowerCase() !== "output",
  );
}

function requireValid(valid) {
  if (!valid) throw new Error("BENCHMARK_OUTPUT_UNVERIFIED");
}

// The fixture is stopped. Never follow a link from its store or guess from the last project Preview.
async function readRegular(file, limit) {
  const stat = await lstat(file);
  requireValid(stat.isFile() && stat.size <= limit && await realpath(file) === file);
  return readFile(file);
}

async function verifiedFiles(store, projectId, row) {
  const { attemptId, taskId } = row.report;
  const pin = join(store, "submissions", sha(attemptId).slice(0, 16) + ".json");
  const { assignment, workItemId, leaseId, revision, projectId: owner } = JSON.parse(await readRegular(pin, 16384));
  requireValid(owner === projectId && workItemId === row.id && taskId === row.id && assignment?.attemptId === attemptId &&
    Number.isSafeInteger(assignment.fence) && leaseId === "workspace-lease:" + attemptId + ":" + assignment.fence &&
    /^[a-f0-9]{64}$/u.test(revision));
  const expected = new Map();
  for (const file of row.report.files) {
    if (!file.path.startsWith("output/")) continue;
    requireValid(row.evidenceRefs?.includes(file.referenceId) && !expected.has(file.path));
    expected.set(file.path, file.digest);
  }
  requireValid(expected.size > 0 && expected.size <= 64);
  const verified = new Map();
  const seal = createHash("sha256");
  let remaining = 128 * 1024 * 1024;
  // Mirror the service's depth-first binary snapshot framing. Every companion,
  // including scripts and styles, must be reported and match this same seal.
  async function visit(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    requireValid(entries.length > 0 && entries.length <= expected.size);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix + entry.name;
      const file = join(directory, entry.name);
      requireValid(!/[\\:\x00-\x1f]|[. ]$/u.test(entry.name));
      if (entry.isDirectory()) {
        requireValid([...expected.keys()].some(key => key.startsWith("output/" + path + "/")));
        await visit(file, path + "/");
        continue;
      }
      const key = "output/" + path;
      requireValid(entry.isFile() && expected.has(key));
      const bytes = await readRegular(file, remaining);
      requireValid("sha256:" + sha(bytes) === expected.get(key));
      expected.delete(key);
      remaining -= bytes.length;
      const header = Buffer.alloc(12);
      header.writeUInt32BE(Buffer.byteLength(path), 0);
      header.writeBigUInt64BE(BigInt(bytes.length), 4);
      seal.update(header).update(path).update(bytes);
      if (/\.(?:html?|blend|glb)$/iu.test(path)) verified.set(key, bytes);
    }
  }
  const directory = join(store, "revisions", revision);
  requireValid(await realpath(directory) === directory);
  await visit(directory, "");
  requireValid(!expected.size && seal.digest("hex") === revision);
  return verified;
}

/** Read one tested build from its exact Task attempt. Keep only the current row's verified files. */
export function sealedWorkspaceReader(root, projectId) {
  const store = join(root, "workspaces/autonomous", sha(projectId).slice(0, 24), "project-output");
  let current, files;
  return async (row, path, expectedProject) => {
    requireValid(expectedProject === projectId && /^bench-[a-z][a-z0-9-]*-[a-f0-9]{8}$/u.test(projectId));
    if (current !== row) {
      current = row;
      files = verifiedFiles(store, projectId, row);
    }
    return (await files).get(path);
  };
}
