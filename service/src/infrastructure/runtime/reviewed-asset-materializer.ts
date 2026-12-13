/** Deliver exact reviewed files into the assigned local checkout. Drafts and approved inputs have disjoint directories. */
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validReviewedAssets, type ReviewedAssetBinding } from "../../domain/index.js";
import type { ReadReviewedAsset } from "../../ports/index.js";
import { excludeWorktreePaths, type BoundGitWorktree } from "./bound-git-worktree.js";

/**
 * Keep all inputs below 260 characters at the installed checkout depth. Include the ledger version so tasks
 * sharing a checkout cannot mix feedback. The shortened hash names a folder only. Every file is verified in full.
 */
export function reviewedAssetDirectory(asset: ReviewedAssetBinding): string {
  if (!validReviewedAssets([asset])) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  const key = JSON.stringify([asset.assetId, asset.revision, asset.reviewVersion, asset.purpose, asset.sha256]);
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
}): Promise<void> {
  if (!validReviewedAssets(input.assets)) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  await excludeWorktreePaths(input.workspace, ["/inputs/"], input.gitWorktree);
  for (const binding of input.assets) {
    const { model, recipe, feedback } = await read(input.projectId, binding);
    if (createHash("sha256").update(model).digest("hex") !== binding.sha256) throw new Error("REVIEWED_ASSET_CHANGED");
    const [name, recipeName] = reviewedAssetFiles(binding);
    const files = new Map<string, Uint8Array>([[name, model], ["feedback.json", Buffer.from(feedback)]]);
    if (recipe !== undefined) {
      // The pinned Studio bytes are already the recipe. A second copy could replace the verified input.
      if (!recipeName) throw new Error("REVIEWED_ASSET_BINDING_INVALID");
      files.set(recipeName, Buffer.from(recipe));
    }
    await install(input.workspace, reviewedAssetDirectory(binding), files);
  }
}

/** Only approved implementation pins can become video layers. Never take names or paths from a model. */
export function reviewedVideoInputs(workspace: string, assets: readonly ReviewedAssetBinding[]) {
  return assets.flatMap(asset => {
    if (asset.purpose !== "implementation" || asset.format === "mp4" || asset.format === "studio") return [];
    const { assetId, revision, sha256 } = asset;
    return [{ assetId, revision, sha256, format: asset.format ?? "glb" as const,
      path: join(workspace, reviewedAssetDirectory(asset), reviewedAssetFiles(asset)[0]) }];
  });
}
