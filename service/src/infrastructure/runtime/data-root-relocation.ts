/** FR-RUNTIME-005/008, FR-GIT-001: resolve only native-proven owned locations; never rewrite authored records. */
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface DataRootRelocation {
  readonly from: string;
  readonly to: string;
}

/** Validate the private native bootstrap mapping without selecting or creating either folder. */
export function validateDataRootRelocation(value: DataRootRelocation | undefined): DataRootRelocation | undefined {
  if (value === undefined) return undefined;
  if (!isAbsolute(value.from) || !isAbsolute(value.to) ||
      value.from.includes("\0") || value.to.includes("\0") ||
      value.from.length > 4096 || value.to.length > 4096 ||
      resolve(value.from) === resolve(value.to)) throw new Error("DATA_ROOT_RELOCATION_INVALID");
  return { from: resolve(value.from), to: resolve(value.to) };
}

/** Return the same external path, or the equivalent exact descendant beneath the new owned root. */
export function relocatedOwnedPath(saved: string, relocation: DataRootRelocation | undefined): string {
  const mapping = validateDataRootRelocation(relocation);
  if (mapping === undefined || !isAbsolute(saved)) return saved;
  const suffix = relative(mapping.from, saved);
  if (suffix === "" || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return saved;
  return resolve(mapping.to, suffix);
}

/** Reconstruct a former owned coordinate from a current location for exact legacy receipt checks. */
export function previousOwnedPath(current: string, relocation: DataRootRelocation | undefined): string | undefined {
  if (relocation === undefined) return undefined;
  const previous = relocatedOwnedPath(current, { from: relocation.to, to: relocation.from });
  return previous === current ? undefined : previous;
}
