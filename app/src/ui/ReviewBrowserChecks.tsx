/**
 * ADR-350: what a phase's Tasks tried in the browser, on its review: each flow, its outcome, what
 * the subagent did and saw, and the screenshots Orchestra kept. These are the subagents' own
 * reports (UI-123, UI-131), and the section says so. A screenshot that was not kept says so too.
 * ADR-360 step 5: a check that names a design the review shows says what it compared with, and
 * the larger view draws the named screen, read only at the review's revision, beside the
 * screenshot, so the human compares what was built with what was designed. That is what the
 * subagent compared with, never a verdict. The service projects the list and pairs each check with
 * its design (UI-157); this only draws them.
 */
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { WorkPlanBrowserCheck, WorkPlanBrowserCheckDesign } from "@orchestra/schemas/wire";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { useDesignView, type LoadDesign } from "./use-design-loader.js";
import { useDesignPictures } from "./use-design-pictures.js";
import { designScreenImages } from "../core/project-designs.js";

// The design's canvas loads only when a larger view draws a design screen, outside the main bundle.
const DesignCanvas = lazy(() => import("./DesignCanvas.js"));

/** Authenticated bytes of one kept screenshot, or undefined when it was not kept. */
export type LoadScreenshot = (sha256: string, signal?: AbortSignal) => Promise<Blob | undefined>;

/** Opens Design mode on a design's screen. */
type OpenDesign = (name: string, screenId?: string) => void;

/** A design screen a check names. */
type DesignScreen = NonNullable<WorkPlanBrowserCheckDesign["screen"]>;

const OUTCOME: Readonly<Record<WorkPlanBrowserCheck["outcome"], string>> = {
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  notRun: "Not run",
};

/** The larger view: a screenshot, the design screen its check compared with, or both side by side. */
interface OpenView {
  readonly check: WorkPlanBrowserCheck;
  /** The screenshot opened; absent when only the design screen opens. */
  readonly shot?: { readonly url: string; readonly name: string };
}

/** A kept screenshot's object URL while it is shown: undefined while loading, null when it was not kept. */
function useScreenshot(sha256: string, load: LoadScreenshot | undefined): string | null | undefined {
  const [url, setUrl] = useState<string | null>();
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    setUrl(undefined);
    const current = loadRef.current;
    if (current === undefined || typeof URL.createObjectURL !== "function") {
      setUrl(null);
      return;
    }
    const abort = new AbortController();
    let objectUrl: string | undefined;
    void current(sha256, abort.signal).then((blob) => {
      if (abort.signal.aborted) return;
      if (blob === undefined) {
        setUrl(null);
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }, () => {
      if (!abort.signal.aborted) setUrl(null);
    });
    return () => {
      abort.abort();
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [sha256]);
  return url;
}

/** One thumbnail that opens the larger view, a placeholder while it loads, or a note when it was not kept. */
function Screenshot({ shot, check, load, onOpen }: {
  readonly shot: WorkPlanBrowserCheck["screenshots"][number];
  readonly check: WorkPlanBrowserCheck;
  readonly load: LoadScreenshot | undefined;
  readonly onOpen: (open: OpenView) => void;
}) {
  const url = useScreenshot(shot.sha256, load);
  if (url === null) return <span className="browser-checks__missing">Screenshot not kept</span>;
  return (
    <button type="button" className="browser-checks__thumb" aria-label={`Open screenshot ${shot.name}`}
      disabled={url === undefined} onClick={() => { if (url !== undefined) onOpen({ check, shot: { url, name: shot.name } }); }}>
      {url !== undefined && <img src={url} alt="" />}
    </button>
  );
}

/** What a check compared with: a screen of a design, or the design as a whole, at the review's revision. */
function ComparedWith({ design, onOpenDesign }: { readonly design: WorkPlanBrowserCheckDesign; readonly onOpenDesign: OpenDesign | undefined }) {
  return (
    <p className="browser-checks__design">
      <span>
        Compared with <strong>{design.screen?.title ?? design.title}</strong>
        {design.screen !== undefined && <> in {design.title}</>} · revision {design.revision}
      </span>
      {onOpenDesign !== undefined && (
        <button type="button" className="action-flyout__link" onClick={() => onOpenDesign(design.name, design.screen?.id)}>Open in Design mode</button>
      )}
    </p>
  );
}

/** The design screen a check compared with, read when the larger view opens, at the review's revision. */
function DesignedScreen({ design, screen, load, onOpenDesign }: {
  readonly design: WorkPlanBrowserCheckDesign;
  readonly screen: DesignScreen;
  readonly load: LoadDesign | undefined;
  readonly onOpenDesign: OpenDesign | undefined;
}) {
  const view = useDesignView(load, design.name, design.revision);
  const drawn = view?.screens.find(({ id }) => id === screen.id);
  // ADR-389 stage B: the pictures the screen shows, its components' included.
  const pictures = useDesignPictures(load?.picture, view === undefined || view === null || drawn === undefined ? [] : designScreenImages(view, [drawn]));
  return (
    <figure className="browser-checks__designed">
      {view === undefined && <p className="browser-checks__note" role="status">Reading the design…</p>}
      {view === null && <p className="browser-checks__note">This design could not be read.</p>}
      {view !== undefined && view !== null && drawn === undefined && <p className="browser-checks__note">This screen is not in that revision.</p>}
      {view !== undefined && view !== null && drawn !== undefined && (
        <Suspense fallback={<p className="browser-checks__note">Drawing the screen…</p>}>
          <DesignCanvas screen={drawn} tokens={view.tokens} wireframe={view.wireframe} components={view.components} pictures={pictures} readOnly />
        </Suspense>
      )}
      <figcaption>
        <strong>As designed: {screen.title}</strong> · {design.title}, revision {design.revision}
        {onOpenDesign !== undefined && (
          <> · <button type="button" className="browser-checks__open-design" onClick={() => onOpenDesign(design.name, screen.id)}>Open in Design mode</button></>
        )}
      </figcaption>
    </figure>
  );
}

/** The browser checks of a phase review, each with its screenshots and the design it compared with; either opens larger above the app. */
export function ReviewBrowserChecks({ checks, onLoadScreenshot, onLoadDesign, onOpenDesign }: {
  readonly checks: readonly WorkPlanBrowserCheck[];
  readonly onLoadScreenshot?: LoadScreenshot | undefined;
  readonly onLoadDesign?: LoadDesign | undefined;
  readonly onOpenDesign?: OpenDesign | undefined;
}) {
  const [open, setOpen] = useState<OpenView>();
  const designed = open?.check.design?.screen;
  // A click on the backdrop around the pictures closes the larger view.
  const closeOutside = (event: MouseEvent<HTMLElement>) => { if (event.target === event.currentTarget) setOpen(undefined); };
  return (
    <section className="browser-checks" aria-label="Tested in the browser">
      <h4>Tested in the browser</h4>
      <p className="action-flyout__caption">Reported by the subagents, with screenshots from their own tests.</p>
      <ul>
        {checks.map((check, index) => (
          <li key={`${check.workItemId}:${index}`} data-outcome={check.outcome}>
            <details open={check.outcome !== "passed"}>
              <summary>
                <span className="browser-checks__outcome">{OUTCOME[check.outcome]}</span>
                <span className="browser-checks__name">{check.name}</span>
              </summary>
              <p className="browser-checks__task">{check.task}</p>
              <p>{check.details}</p>
            </details>
            {check.design !== undefined && <ComparedWith design={check.design} onOpenDesign={onOpenDesign} />}
            {(check.screenshots.length > 0 || check.design?.screen !== undefined) && (
              <div className="browser-checks__shots">
                {check.screenshots.map((shot) => (
                  <Screenshot key={shot.sha256} shot={shot} check={check} load={onLoadScreenshot} onOpen={setOpen} />
                ))}
                {check.design?.screen !== undefined && (
                  <button type="button" className="browser-checks__designed-tile" aria-label={`Open the design screen ${check.design.screen.title}`}
                    onClick={() => setOpen({ check })}>
                    <span>As designed</span>
                    <strong>{check.design.screen.title}</strong>
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {open !== undefined && createPortal(
        // Escape closes the larger view without also minimizing the flyout around it.
        <div className="browser-checks__viewer" role="dialog" aria-modal="true"
          aria-label={open.shot === undefined && designed !== undefined ? `As designed: ${designed.title}` : `Screenshot of ${open.check.name}`}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(undefined);
          }}
          onClick={closeOutside}>
          <div className="browser-checks__compare" onClick={closeOutside}>
            {open.shot !== undefined && (
              <figure>
                <img src={open.shot.url} alt={`Screenshot of ${open.check.name}`} />
                <figcaption>
                  <strong>{open.check.name}</strong> · {OUTCOME[open.check.outcome]} · {open.check.task}
                </figcaption>
              </figure>
            )}
            {designed !== undefined && (
              <DesignedScreen design={open.check.design!} screen={designed} load={onLoadDesign}
                onOpenDesign={onOpenDesign === undefined ? undefined : (name, screenId) => { setOpen(undefined); onOpenDesign(name, screenId); }} />
            )}
          </div>
          <button type="button" className="browser-checks__close" aria-label="Close" autoFocus onClick={() => setOpen(undefined)}>
            <FactoryIcon name="x" size={16} />
          </button>
        </div>,
        document.body,
      )}
    </section>
  );
}
