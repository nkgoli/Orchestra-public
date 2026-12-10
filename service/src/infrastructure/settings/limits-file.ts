/** ADR-327: read limits.json from the Orchestra data folder once, when Orchestra starts. Edits apply after the next start. */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS_FILE_NAME, parseLimitsFile, type LimitsFileReading } from "../../domain/index.js";

/** limits.json larger than this is skipped whole; a full file of every limit is a few kilobytes. */
const MAX_LIMITS_FILE_BYTES = 64 * 1024;

/** Read limits.json; a missing file means every file limit is at its default. */
export async function readLimitsFile(dataRoot: string): Promise<LimitsFileReading> {
  let text: string;
  try {
    text = await readFile(join(dataRoot, LIMITS_FILE_NAME), "utf8");
  } catch (error) {
    return absentOrUnreadable(error);
  }
  return parseBounded(text);
}

/** The same reading for the entry point, which sizes its diagnostic log before anything else starts. */
export function readLimitsFileSync(dataRoot: string): LimitsFileReading {
  let text: string;
  try {
    text = readFileSync(join(dataRoot, LIMITS_FILE_NAME), "utf8");
  } catch (error) {
    return absentOrUnreadable(error);
  }
  return parseBounded(text);
}

/** An oversized file is refused before parsing; a byte order mark from an editor is ignored. */
function parseBounded(text: string): LimitsFileReading {
  if (Buffer.byteLength(text, "utf8") > MAX_LIMITS_FILE_BYTES) return { status: "invalid", values: {}, rejected: [] };
  return parseLimitsFile(text.replace(/^﻿/u, ""));
}

/** No file is the usual case; a file that exists but cannot be read is reported as invalid so the person learns of it. */
function absentOrUnreadable(error: unknown): LimitsFileReading {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR"
    ? { status: "absent", values: {}, rejected: [] }
    : { status: "invalid", values: {}, rejected: [] };
}
