/** Share this device's activity animation choices between Settings and project views. */

import { useSyncExternalStore } from "react";

export type MotionChoice = "auto" | "brain" | "summit" | "courier" | "cinema" | "off";
type ProjectChoice = MotionChoice | "inherit";

export const motionChoices: readonly { value: MotionChoice; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "brain", label: "Neural spark" },
  { value: "summit", label: "Summit lift" },
  { value: "courier", label: "Star courier" },
  { value: "cinema", label: "Projection booth" },
  { value: "off", label: "Off" },
];

const defaultKey = "orchestra.journeyMotion.v1";
const sessionChoices = new Map<string, ProjectChoice>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  // The storage event only reaches other windows. Local changes notify subscribers directly.
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readChoice(key: string): MotionChoice | undefined {
  try {
    const saved = sessionChoices.get(key) ?? window.localStorage.getItem(key);
    return motionChoices.find(({ value }) => value === saved)?.value;
  } catch {
    return undefined;
  }
}

function writeChoice(key: string, choice: ProjectChoice): void {
  try {
    if (choice === "inherit") window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, choice);
    sessionChoices.delete(key);
  } catch {
    // A denied write, including removal, must still take effect for this session.
    sessionChoices.set(key, choice);
  }
  for (const listener of listeners) listener();
}

/** Read and set the device default, initially Automatic. A failed save lasts for this session. */
export function useMotionPreference(): readonly [MotionChoice, (value: MotionChoice) => void] {
  const choice = useSyncExternalStore(subscribe, () => readChoice(defaultKey), () => undefined);
  return [choice ?? "auto", value => writeChoice(defaultKey, value)];
}

/** Keep the project's override separate so global Off can suspend it without erasing it. Inherit clears it. */
export function useProjectMotionPreference(projectId: string): readonly [ProjectChoice, (value: ProjectChoice) => void, MotionChoice] {
  const [global] = useMotionPreference();
  const key = `${defaultKey}.project.${projectId}`;
  const override = useSyncExternalStore(subscribe, () => readChoice(key), () => undefined);
  return [override ?? "inherit", value => writeChoice(key, value), global];
}
