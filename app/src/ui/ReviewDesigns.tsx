/**
 * ADR-360 step 4: the design screens a phase built from, on its review above what its Tasks tried
 * in the browser. The service names each design the phase's Tasks and plan text cite, at the
 * revision current when the phase was submitted, and the screens those words name (UI-157). This
 * reads each design at that revision and draws those screens read only, as Design mode draws them,
 * so the human compares without switching modes. A screen opens in Design mode; a design saved
 * again or removed since says so.
 */
import { lazy, Suspense, useState } from "react";
import type { WorkPlanReviewDesign } from "@orchestra/schemas/wire";
import { useDesignView, type LoadDesign } from "./use-design-loader.js";
import { useDesignPictures } from "./use-design-pictures.js";
import { designScreenImages } from "../core/project-designs.js";

// Puck and the design's blocks load only when a review shows a design, outside the main bundle.
const DesignCanvas = lazy(() => import("./DesignCanvas.js"));

/** How many of a design's screens draw at first; the others wait until the human asks for them. */
const FIRST_SCREENS = 2;

/** The designs a phase review shows, each with the screens the phase built from. */
export function ReviewDesigns({ designs, onLoadDesign, onOpenDesign }: {
  readonly designs: readonly WorkPlanReviewDesign[];
  readonly onLoadDesign?: LoadDesign | undefined;
  /** Opens Design mode on a design's screen. */
  readonly onOpenDesign?: ((name: string, screenId?: string) => void) | undefined;
}) {
  return (
    <section className="review-designs" aria-label="Designed">
      <h4>Designed</h4>
      <p className="action-flyout__caption">The screens this phase built from, as Design mode draws them.</p>
      <ul>
        {designs.map((design) => <ReviewDesign key={design.name} design={design} load={onLoadDesign} onOpen={onOpenDesign} />)}
      </ul>
    </section>
  );
}

/** One design: its title and revision, what happened to it since, and its screens once read. */
function ReviewDesign({ design, load, onOpen }: {
  readonly design: WorkPlanReviewDesign;
  readonly load: LoadDesign | undefined;
  readonly onOpen: ((name: string, screenId?: string) => void) | undefined;
}) {
  // The design at the review's revision: undefined while it is read, null when it cannot be; a removed one is not read.
  const view = useDesignView(load, design.name, design.revision, design.removed === true);
  const [every, setEvery] = useState(false);
  // The named screens in the service's order, as the read revision holds them.
  const screens = view === undefined || view === null ? [] : design.screens.flatMap(({ id }) => view.screens.filter((screen) => screen.id === id));
  const shown = every ? screens : screens.slice(0, FIRST_SCREENS);
  // ADR-389 stage B: the pictures the shown screens show, their components' included.
  const pictures = useDesignPictures(load?.picture, view === undefined || view === null ? [] : designScreenImages(view, shown));
  return (
    <li className="review-designs__design">
      <p className="review-designs__title"><strong>{design.title}</strong> · revision {design.revision}</p>
      {design.removed === true && <p className="action-flyout__caption">This design was removed after the phase was submitted.</p>}
      {design.latestRevision !== undefined && (
        <p className="action-flyout__caption">Revision {design.latestRevision} was saved after the phase was submitted.</p>
      )}
      {design.removed !== true && view === undefined && <p className="action-flyout__caption" role="status">Reading the design…</p>}
      {view === null && <p className="action-flyout__caption">This design could not be read.</p>}
      {view !== undefined && view !== null && shown.map((screen) => (
        <figure key={screen.id} className="review-designs__screen">
          <figcaption>
            <span>{screen.title}</span>
            {onOpen !== undefined && (
              <button type="button" className="action-flyout__link" onClick={() => onOpen(design.name, screen.id)}>Open in Design mode</button>
            )}
          </figcaption>
          <Suspense fallback={<p className="action-flyout__caption">Drawing the screen…</p>}>
            <DesignCanvas screen={screen} tokens={view.tokens} wireframe={view.wireframe} components={view.components} pictures={pictures} readOnly />
          </Suspense>
        </figure>
      ))}
      {screens.length > shown.length && (
        <button type="button" className="action-flyout__link" onClick={() => setEvery(true)}>
          Show {screens.length - shown.length} more {screens.length - shown.length === 1 ? "screen" : "screens"}
        </button>
      )}
    </li>
  );
}
