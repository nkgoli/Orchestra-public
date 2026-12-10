/** Explicitly enabled local debug captures retain a bounded terminal-failure envelope outside operational logs. Capture failures remain nonfatal and retention keeps only the newest recognized directories. */
import {
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const CAPTURE_FLAG = "ORCHESTRA_DEBUG_RUNTIME_CAPTURE";
const MAX_CAPTURE_BYTES_PER_STREAM = 1024 * 1024;
const MAX_CAPTURE_DIRECTORIES = 16;
const DIAGNOSTIC_ID = /^diagnostic-[0-9a-f-]{36}$/u;

export interface DebugPersistentRuntimeCaptureOptions {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly diagnosticId: string | undefined;
  readonly runtimeKind: string;
  readonly terminalFailure: Buffer;
  readonly runtimeSessionId?: string;
  readonly runtimeTurnId?: string;
  readonly observedAt?: string;
}

/**
 * Persists only a persistent provider's terminal failure envelope. This is the
 * subscription equivalent of process stdout/stderr capture: explicitly enabled,
 * bounded, local-only, and never included in operational diagnostics.
 */
export async function captureDebugPersistentRuntimeFailure(
  options: DebugPersistentRuntimeCaptureOptions,
): Promise<boolean> {
  if (options.environment[CAPTURE_FLAG] !== "1") return false;
  if (
    options.diagnosticId === undefined ||
    !DIAGNOSTIC_ID.test(options.diagnosticId)
  ) {
    return false;
  }
  const dataRoot = resolveDataRoot(options.environment);
  if (dataRoot === null) return false;

  const captureRoot = join(dataRoot, "diagnostics", "runtime-captures");
  const captureDirectory = join(captureRoot, options.diagnosticId);
  try {
    await mkdir(captureDirectory, { recursive: true, mode: 0o700 });
    const terminalFailure = boundedTail(options.terminalFailure);
    await Promise.all([
      writeFile(
        join(captureDirectory, "terminal-failure.bin"),
        terminalFailure.bytes,
        { mode: 0o600 },
      ),
      writeFile(
        join(captureDirectory, "metadata.json"),
        `${JSON.stringify(
          {
            schemaVersion: "orchestra.debug-runtime-capture.v1",
            captureKind: "persistentTerminalFailure",
            diagnosticId: options.diagnosticId,
            runtimeKind: options.runtimeKind,
            ...(options.runtimeSessionId === undefined
              ? {}
              : { runtimeSessionId: options.runtimeSessionId }),
            ...(options.runtimeTurnId === undefined
              ? {}
              : { runtimeTurnId: options.runtimeTurnId }),
            observedAt: options.observedAt ?? new Date().toISOString(),
            terminalFailureBytes: options.terminalFailure.length,
            terminalFailureCapturedBytes: terminalFailure.bytes.length,
            terminalFailureTruncated: terminalFailure.truncated,
            warning:
              "Development-only raw provider terminal failure. May contain sensitive user or project data. Never attach automatically.",
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      ),
    ]);
    await pruneCaptureDirectories(captureRoot);
    return true;
  } catch {
    return false;
  }
}

/** Choose an absolute configured data root or Orchestra's standard folder (ADR-329); otherwise disable capture. */
function resolveDataRoot(
  environment: Readonly<Record<string, string | undefined>>,
): string | null {
  const configured = environment["ORCHESTRA_DATA_ROOT"];
  if (configured !== undefined && isAbsolute(configured)) return configured;
  const profile = environment["USERPROFILE"];
  return profile !== undefined && isAbsolute(profile)
    ? join(profile, ".orchestra")
    : null;
}

/** Retain at most the final stream-size budget and record whether earlier bytes were omitted. */
function boundedTail(bytes: Buffer): { bytes: Buffer; truncated: boolean } {
  if (bytes.length <= MAX_CAPTURE_BYTES_PER_STREAM) {
    return { bytes, truncated: false };
  }
  return {
    bytes: bytes.subarray(bytes.length - MAX_CAPTURE_BYTES_PER_STREAM),
    truncated: true,
  };
}

/** Keep the newest recognized capture directories by modification time without selecting unrelated directory names. */
async function pruneCaptureDirectories(captureRoot: string): Promise<void> {
  const entries = await readdir(captureRoot, { withFileTypes: true });
  const candidates = await Promise.all(
    entries
      .filter(
        (entry) => entry.isDirectory() && DIAGNOSTIC_ID.test(entry.name),
      )
      .map(async (entry) => ({
        name: entry.name,
        modifiedAt: (await stat(join(captureRoot, entry.name))).mtimeMs,
      })),
  );
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  await Promise.all(
    candidates.slice(MAX_CAPTURE_DIRECTORIES).map(({ name }) =>
      rm(join(captureRoot, name), { recursive: true, force: true }),
    ),
  );
}
