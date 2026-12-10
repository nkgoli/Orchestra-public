/** A durable at-most-once fence for billable image requests; uncertain effects are never replayed. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Receipt = { readonly path: string; readonly digest: string; readonly bytes: number; readonly mediaType: string };
type Record = { readonly version: 1; readonly inputDigest: string; readonly status: "started" | "completed";
  readonly result?: Receipt };

export async function generateImageOnce(input: { readonly dataRoot: string; readonly projectId: string;
  readonly attemptId: string; readonly requestKey: string; readonly modelId: string; readonly prompt: string;
  readonly aspectRatio?: string; readonly generate: () => Promise<Receipt> }): Promise<Receipt> {
  const directory = join(input.dataRoot, "image-generation");
  await mkdir(directory, { recursive: true });
  const identity = createHash("sha256").update([input.projectId, input.attemptId, input.requestKey].join("\0")).digest("hex");
  const inputDigest = createHash("sha256").update([input.modelId, input.prompt, input.aspectRatio ?? ""].join("\0")).digest("hex");
  const target = join(directory, `${identity}.json`);
  let created = false;
  try {
    const handle = await open(target, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify({ version: 1, status: "started", inputDigest } satisfies Record)); }
    finally { await handle.close(); }
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!created) {
    let record: Record;
    try { record = JSON.parse(await readFile(target, { encoding: "utf8" })) as Record; }
    catch { throw new Error("IMAGE_GENERATION_OUTCOME_UNCERTAIN"); }
    if (record.version !== 1 || record.inputDigest !== inputDigest) throw new Error("IMAGE_REQUEST_KEY_CONFLICT");
    if (record.status !== "completed" || !record.result) throw new Error("IMAGE_GENERATION_OUTCOME_UNCERTAIN");
    return record.result;
  }
  const result = await input.generate();
  const temporary = join(directory, `${identity}.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify({ version: 1, status: "completed", inputDigest, result } satisfies Record), { flag: "wx", mode: 0o600 });
  await rename(temporary, target);
  return result;
}
