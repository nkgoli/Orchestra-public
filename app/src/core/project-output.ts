/** Defines revision-pinned output history for the workspace UI. A submitted result is validated against its immutable output revision before it becomes a selectable source. */
import { validateSubmittedOutputReference } from "@orchestra/schemas/wire/records";
import type { SubmittedOutputReference } from '@orchestra/schemas/wire';
export type { SubmittedOutputReference } from '@orchestra/schemas/wire';

/** Combines the current published revision with a bounded list of attributed Task submissions. */
export interface ProjectOutputContext {
  readonly current: { readonly version: number; readonly revision: string | null; readonly result?: SubmittedOutputReference };
  readonly submissions: readonly (SubmittedOutputReference & { readonly taskVersion: number; readonly title: string;
    readonly agentId: string; readonly submittedAt: string; readonly accepted: boolean; readonly files: readonly string[]; readonly fileCount: number })[];
  readonly truncated: boolean;
}

/** Checks revision consistency, submission references and display bounds without treating a partial file list as the total file count. */
export function validateProjectOutputContext(value: unknown): asserts value is ProjectOutputContext {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  const context = value as ProjectOutputContext;
  if (!context.current || !Number.isSafeInteger(context.current.version) || context.current.version < 0 ||
    (context.current.revision !== null && (typeof context.current.revision !== "string" || !/^[a-f0-9]{64}$/u.test(context.current.revision))) ||
    typeof context.truncated !== "boolean" || !Array.isArray(context.submissions) || context.submissions.length > 128) invalid();
  if (context.current.result !== undefined) {
    validateSubmittedOutputReference(context.current.result);
    if (context.current.result.outputRevision !== context.current.revision) invalid();
  }
  for (const entry of context.submissions) {
    validateSubmittedOutputReference(entry);
    const result = entry as ProjectOutputContext["submissions"][number];
    if (!Number.isSafeInteger(result.taskVersion) || result.taskVersion < 1 || typeof result.title !== "string" ||
      result.title.length > 4_096 || typeof result.agentId !== "string" || result.agentId.length > 512 ||
      typeof result.submittedAt !== "string" || result.submittedAt.length > 128 || typeof result.accepted !== "boolean" ||
      !Array.isArray(result.files) || result.files.length > 128 || result.files.some((path) => typeof path !== "string" || path.length > 2_048) ||
      !Number.isSafeInteger(result.fileCount) || result.fileCount < result.files.length) invalid();
  }
}

/** Rejects malformed output coordinates before the UI can request a file. */
function invalid(): never { throw new Error("PROJECT_OUTPUT_REFERENCE_INVALID"); }
