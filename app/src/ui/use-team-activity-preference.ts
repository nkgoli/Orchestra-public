/** Keep the Team Activity display toggle local to the selected project and expose it only in command or team views. */

import { useState } from "react";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";

/** UI-120/157/162, ADR-162: a local view preference, reset when the project changes. */
export function useTeamActivityPreference(projectId: string, channelKind: ChannelSelection["kind"], visible: boolean) {
  const [preference, setPreference] = useState({ projectId, enabled: true });
  if (preference.projectId !== projectId) {
    setPreference({ projectId, enabled: true });
  }
  if (channelKind !== "command" && channelKind !== "team") return undefined;
  return {
    projectId,
    enabled: preference.projectId !== projectId || preference.enabled,
    visible,
    onEnabledChange: (enabled: boolean) => setPreference({ projectId, enabled }),
  };
}
