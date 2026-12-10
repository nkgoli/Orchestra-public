/** ADR-327: the human's adjustable limits, supplied to the Settings view. */
import type { LimitSettingsView } from "@orchestra/schemas/wire/limits";

export interface LimitSettingsClientPort {
  /** Read every limit with its bounds and the value in force. */
  load(signal?: AbortSignal): Promise<LimitSettingsView>;
  /** Change Settings limits under the record version; null returns a limit to its default. */
  save(expectedVersion: number, values: Readonly<Record<string, number | null>>): Promise<LimitSettingsView>;
}
