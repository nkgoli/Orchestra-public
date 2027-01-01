/** Project-local scene selection. Artwork loads only on an active or waiting progress surface. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { WorkFlow } from "./flow-steps.js";
import type { JourneyKind } from "./journey-profiles.js";
import { motionChoices, useProjectMotionPreference, type MotionChoice } from "./journey-motion-preference.js";
import { scenePosition, startPlayback, type MotionState } from "./journey-motion/playback.js";
import "./journey-motion.css";
import "./journey-dialogue.css";

const scenes = {
  brain: () => import("./journey-motion/brain.js"),
  summit: () => import("./journey-motion/summit.js"),
  courier: () => import("./journey-motion/courier.js"),
  cinema: () => import("./journey-motion/cinema.js"),
};

type Scene = keyof typeof scenes;

function resolve(choice: MotionChoice, kind: JourneyKind | undefined) {
  if (choice !== "auto") return choice;
  if (kind === "model") return "summit";
  return kind === "game" ? "courier" : kind === "video" ? "cinema" : "brain";
}

/** Let a project follow Settings, follow its own type, or remember a specific scene. */
export function useJourneyMotion(projectId: string, kind: JourneyKind | undefined, state: MotionState, visible: boolean, flow: WorkFlow | undefined) {
  const [local, setLocal, defaultChoice] = useProjectMotionPreference(projectId);
  const choice = local === "inherit" ? defaultChoice : local;
  const current = resolve(choice, kind);
  // Global Off temporarily overrides even a hand-picked scene.
  if (defaultChoice === "off") return { picker: null, picture: null };
  const defaultLabel = motionChoices.find(option => option.value === resolve(defaultChoice, kind))!.label;
  const picker = <label className="journey-motion__picker">Scene
    <select aria-label="Project animation" value={local}
      onChange={event => setLocal(event.currentTarget.value as typeof local)}>
      <option value="inherit">Default · {defaultLabel}</option>
      {motionChoices.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>;
  const picture = visible && current !== "off"
    ? <MotionCanvas key={projectId + "/" + current} scene={current} state={state} position={scenePosition(flow)} /> : null;
  return { picker, picture };
}

/** Keep the update selectable and announced once, independently of the decorative canvas. */
export function JourneyDialogue({ picture, speaker, children, guided }: {
  readonly picture: ReactNode;
  readonly speaker: string | undefined;
  readonly children: ReactNode;
  readonly guided?: boolean;
}) {
  return <div className="journey-dialogue" data-speaking={!!speaker}>
    {picture}
    <div className="journey-dialogue__slot">
      <div role="status" aria-atomic="true" className={guided ? "journey-dialogue__bubble journey-screen__progress" : "journey-dialogue__bubble"}>
        {speaker && <strong className="journey-dialogue__speaker">{speaker}<span aria-hidden="true"> · </span></strong>}
        <div className="journey-dialogue__copy">{children}</div>
      </div>
    </div>
  </div>;
}

function MotionCanvas({ scene, state, position }: { readonly scene: Scene; readonly state: MotionState; readonly position: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<ReturnType<typeof startPlayback> | undefined>(undefined);
  const latest = useRef({ state, position });
  const [failed, setFailed] = useState(false);

  // Updating a step or changing pace preserves the time and phase of the current animation.
  useEffect(() => {
    latest.current = { state, position };
    player.current?.setState(state, position);
  }, [state, position]);
  useEffect(() => {
    const node = canvas.current;
    if (!node || typeof CanvasRenderingContext2D === "undefined") return;
    let retired = false;
    void scenes[scene]().then(({ createPainter }) => {
      if (retired) return;
      const { state, position } = latest.current;
      player.current = startPlayback(node, createPainter(), state, position, () => setFailed(true));
    }).catch(() => {
      // An unavailable decorative chunk must never replace the status, chat, or feedback controls.
      if (!retired) setFailed(true);
    });
    return () => {
      retired = true;
      player.current?.dispose();
      player.current = undefined;
    };
  }, [scene]);
  return failed ? null : <canvas aria-hidden="true" ref={canvas} className="journey-motion"
    hidden={typeof CanvasRenderingContext2D === "undefined"} data-scene={scene} data-motion={state} />;
}
