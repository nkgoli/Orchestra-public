/** Select exact Task images by immutable revision. Keep paths and original image bytes out of recipes. */
import { isAbsolute, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { checkSceneBudget, readTrack } from "../video/tracks.mjs";

const denied = () => { throw new Error("THREE_D_IMAGE_UNAVAILABLE"); };
const key = ({ assetId, revision }) => JSON.stringify([assetId, revision]);

/** Expose only image identifiers for this Task. Never send local paths to the model. */
export function imageCatalog(grants = []) {
  return grants.map(({ assetId, revision, sha256, format }) => ({ assetId, revision, sha256, format }));
}

/** Resolve references before engine installation. Recheck grants and hashes each time a job starts. */
export async function resolveImages(scene, grants = [], review, signal) {
  const selected = new Map();
  const copy = structuredClone(scene);
  const use = value => {
    const found = grants.filter(g => key(g) === key(value));
    if (found.length !== 1 || !["png", "jpg", "jpeg"].includes(found[0].format) ||
        (found[0].purpose !== undefined && found[0].purpose !== "implementation") ||
        !isAbsolute(found[0].path ?? "") || !/^[a-f0-9]{64}$/u.test(found[0].sha256)) denied();
    if (!selected.has(key(value))) selected.set(key(value), { grant: found[0],
      name: "input-" + selected.size + (found[0].format === "png" ? ".png" : ".jpg") });
    return selected.get(key(value)).name;
  };
  if (review && copy.reference) copy.reference = use(copy.reference);
  else delete copy.reference;
  for (const part of copy.objects ?? []) {
    for (const field of ["baseMap", "normalMap", "roughnessMap"]) {
      if (part.finish?.[field]) part.finish[field] = use(part.finish[field]);
    }
    if (part.imageModel) part.imageModel = use(part.imageModel);
    if (part.relief) part.relief.image = use(part.relief.image);
  }
  const files = [...selected.values()];
  try {
    signal.throwIfAborted();
    await checkSceneBudget(files.map(file => file.grant));
    for (const file of files) file.bytes = await readTrack(file.grant, signal);
  } catch {
    signal.throwIfAborted();
    denied();
  }
  return { scene: copy, async write(dir) {
    for (const file of files) await writeFile(join(dir, file.name), file.bytes, { signal, flag: "wx" });
  } };
}
