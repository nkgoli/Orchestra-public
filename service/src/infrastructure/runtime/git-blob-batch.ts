/** Read immutable blobs in bounded batches, without a child process per file. */
export async function* readGitBlobBatches<T extends { readonly objectId: string; readonly sizeBytes: number }>(
  files: readonly T[],
  read: (input: Buffer, maxBuffer: number) => Promise<Buffer>,
  /** The largest blob the caller admits; Git custody passes its single-file limit (ADR-327). */
  maxFileBytes = 16 * 1_024 * 1_024,
): AsyncGenerator<{ readonly file: T; readonly bytes: Buffer }> {
  for (let start = 0; start < files.length;) {
    let end = start, size = 0;
    while (end < files.length && end - start < 256) {
      const file = files[end]!;
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(file.objectId) ||
          !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || file.sizeBytes > maxFileBytes) {
        throw new Error("GIT_BLOB_BATCH_INVALID");
      }
      if (end > start && size + file.sizeBytes > 8 * 1_024 * 1_024) break;
      size += file.sizeBytes;
      end++;
    }
    const batch = files.slice(start, end);
    const output = await read(Buffer.from(batch.map((file) => file.objectId).join("\n") + "\n"), size + batch.length * 128);
    let offset = 0;
    for (const file of batch) {
      const newline = output.indexOf(10, offset);
      if (newline < offset || output.toString("ascii", offset, newline) !== `${file.objectId} blob ${file.sizeBytes}`) {
        throw new Error("GIT_BLOB_BATCH_INVALID");
      }
      const begin = newline + 1, finish = begin + file.sizeBytes;
      if (output[finish] !== 10) throw new Error("GIT_BLOB_BATCH_INVALID");
      yield { file, bytes: output.subarray(begin, finish) };
      offset = finish + 1;
    }
    if (offset !== output.length) throw new Error("GIT_BLOB_BATCH_INVALID");
    start = end;
  }
}
