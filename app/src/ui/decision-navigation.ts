import { createContext, useContext } from "react";
import type { ProjectDecision } from "@orchestra/schemas/wire/tool-permissions";
import type { ConnectionBootstrap } from "../shell/ports.js";

export interface DecisionTarget {
  readonly projectId: string;
  readonly kind: ProjectDecision["kind"];
  readonly id: string;
}

export const DecisionNavigation = createContext<{
  bootstrap: ConnectionBootstrap;
  open: (target: DecisionTarget) => void;
  target: DecisionTarget | undefined;
  clear: () => void;
} | undefined>(undefined);

export function useDecisionNavigation(projectId?: string) {
  const navigation = useContext(DecisionNavigation);
  return navigation?.target && navigation.target.projectId === projectId ? navigation : undefined;
}
