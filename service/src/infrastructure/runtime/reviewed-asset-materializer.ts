/** Deliver exact reviewed files into the assigned local checkout. Drafts and approved inputs have disjoint directories. */
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reviewedProjectPath, validReviewedAssets, type ReviewedAssetBinding } from "../../domain/index.js";
import type { ReadReviewedAsset } from "../../ports/index.js";
import { excludeWorktreePaths, type BoundGitWorktree } from "./bound-git-worktree.js";

/**
 * Keep all inputs below 260 characters at the installed checkout depth. Include the ledger version so tasks
 * sharing a checkout cannot mix feedback. The shortened hash names a folder only. Every file is verified in full.
 */
export function reviewedAssetDirectory(asset: ReviewedAssetBinding): string {
  if (!validReviewedAssets([asset])) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  // Project pins change feedback provenance. Keep historical directories unchanged for older input-only pins.
  const key = JSON.stringify([asset.assetId, asset.revision, asset.reviewVersion, asset.purpose, asset.sha256,
    ...(asset.projectPath === undefined ? [] : [asset.projectPath, asset.oneShot === true])]);
  return "inputs/reviewed/" + createHash("sha256").update(key).digest("hex").slice(0, 28);
}

function conflict(): never { throw new Error("REVIEWED_ASSET_INPUT_CONFLICT"); }

async function directory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) conflict();
}

async function verify(path: string, files: ReadonlyMap<string, Uint8Array>) {
  await directory(path);
  // A stray recipe in a previously used checkout must not be mistaken for a sealed editing input.
  if ((await readdir(path)).length !== files.size) conflict();
  for (const [name, bytes] of files) {
    const file = join(path, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== bytes.length ||
        !(await readFile(file)).equals(bytes)) conflict();
  }
}

/** Atomic installation prevents a second Task from observing a partially written model during parallel preparation. */
async function install(workspace: string, relative: string, files: ReadonlyMap<string, Uint8Array>) {
  const parts = relative.split("/");
  const last = parts.pop()!;
  let root = await realpath(workspace);
  for (const part of parts) {
    root = join(root, part);
    await mkdir(root).catch(error => { if (error.code !== "EEXIST") throw error; });
    await directory(root);
  }
  const target = join(root, last);
  const present = await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
  if (present) return verify(target, files);
  const draft = await mkdtemp(join(root, ".pending-"));
  let installed = false;
  try {
    for (const [name, bytes] of files) await writeFile(join(draft, name), bytes, { flag: "wx" });
    try {
      await rename(draft, target);
      installed = true;
    } catch (error) {
      // Windows reports EPERM on a race to an existing directory. Accept only exactly matching bytes.
      if (!await lstat(target).catch(() => undefined)) throw error;
    }
    await verify(target, files);
  } finally {
    if (!installed) {
      // Limit cleanup to our temporary files even if another writer has touched the parent folder.
      await directory(draft);
      for (const name of files.keys()) {
        await unlink(join(draft, name)).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
      await rmdir(draft);
    }
  }
}

/** Refuse case-only collisions even on a case-sensitive checkout that might later move to Windows. */
async function projectChild(parent: string, name: string): Promise<string> {
  if ((await readdir(parent)).some(item => item !== name && item.toLowerCase() === name.toLowerCase())) conflict();
  return join(parent, name);
}

/** Validate the product copy independently. It cannot alias a reviewed input or another file. */
async function verifyProjectFile(path: string, bytes: Uint8Array) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== bytes.length ||
      await realpath(path) !== path || !(await readFile(path)).equals(bytes)) conflict();
}

/** Install one complete file without overwriting a local edit or exposing a partial asset to a sibling. */
async function installProjectFile(root: string, path: string, bytes: Uint8Array) {
  const parts = path.split("/");
  const name = parts.pop()!;
  let parent = root;
  for (const part of parts) {
    parent = await projectChild(parent, part);
    await mkdir(parent).catch(error => { if (error.code !== "EEXIST") throw error; });
    await directory(parent);
  }
  const target = await projectChild(parent, name);
  const present = await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
  if (present) return verifyProjectFile(target, bytes);

  // The temporary inode lives in the ignored input area. Link it exclusively, never
  // rename over a competing writer, and remove only the temporary name we created.
  const staging = join(root, "inputs", "reviewed");
  await directory(staging);
  const temporary = join(staging, ".asset-" + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await directory(parent);
    await directory(staging);
    await link(temporary, target).catch(error => { if (error.code !== "EEXIST") throw error; });
  } finally {
    await handle.close();
    await directory(staging);
    await unlink(temporary);
  }
  await directory(parent);
  await verifyProjectFile(target, bytes);
}

// Concurrent preparations of the same content wait until the temporary hard link is gone.
const installing = new Map<string, Promise<void>>();
async function installProjectAsset(workspace: string, path: string, bytes: Uint8Array) {
  const root = await realpath(workspace);
  const key = join(root, path);
  const active = installing.get(key);
  if (active) {
    await active;
    return verifyProjectFile(key, bytes);
  }
  const write = installProjectFile(root, path, bytes);
  installing.set(key, write);
  try { await write; } finally { installing.delete(key); }
}

/** Map only fixed, validated formats to well-known input names, including legacy 3D assignments. */
export function reviewedAssetFiles(asset: ReviewedAssetBinding): readonly [string, string?] {
  switch (asset.format) {
    case "png": case "jpg": case "jpeg": return ["art." + asset.format, "art.json"];
    case "wav": case "ogg": return ["audio." + asset.format, "audio.json"];
    case "mp4": return ["video.mp4", "storyboard.json"];
    case "studio": return ["recipe.json"];
    case undefined: return ["model.glb", "scene.json"];
    default: throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  }
}

/** Copy sealed inputs serially to bound peak memory. Never repair an altered input by overwriting its holder's work. */
export async function materializeReviewedAssets(read: ReadReviewedAsset, input: {
  readonly projectId: string; readonly workspace: string; readonly gitWorktree?: BoundGitWorktree;
  readonly assets: readonly ReviewedAssetBinding[];
  readonly validateProjectWrite?: () => Promise<void>;
}): Promise<void> {
  if (!validReviewedAssets(input.assets) || input.assets.some(asset => asset.projectPath !== undefined &&
      (!input.gitWorktree || !input.validateProjectWrite || asset.purpose !== "implementation" ||
        reviewedProjectPath(asset) !== asset.projectPath))) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  await excludeWorktreePaths(input.workspace, ["/inputs/"], input.gitWorktree);
  // The service verifies each submitted bundle once per checkout preparation. Never reuse on retry.
  const batch = {};
  for (const binding of input.assets) {
    const { model, recipe, feedback } = await read(input.projectId, binding, batch);
    if (createHash("sha256").update(model).digest("hex") !== binding.sha256) throw new Error("REVIEWED_ASSET_CHANGED");
    const [name, recipeName] = reviewedAssetFiles(binding);
    const files = new Map<string, Uint8Array>([[name, model], ["feedback.json", Buffer.from(feedback)]]);
    if (recipe !== undefined) {
      // The pinned Studio bytes are already the recipe. A second copy could replace the verified input.
      if (!recipeName) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
      files.set(recipeName, Buffer.from(recipe));
    }
    await install(input.workspace, reviewedAssetDirectory(binding), files);
    if (binding.projectPath !== undefined) {
      await input.validateProjectWrite!();
      await installProjectAsset(input.workspace, binding.projectPath, model);
    }
  }
}

/** Only approved implementation pins can become video layers. Never take names or paths from a model. */
export function reviewedVideoInputs(workspace: string, assets: readonly ReviewedAssetBinding[]) {
  return assets.flatMap(asset => {
    if (asset.oneShot || asset.purpose !== "implementation" || asset.format === "mp4" || asset.format === "studio") return [];
    const { assetId, revision, sha256 } = asset;
    return [{ assetId, revision, sha256, format: asset.format ?? "glb" as const,
      path: join(workspace, reviewedAssetDirectory(asset), reviewedAssetFiles(asset)[0]) }];
  });
}
