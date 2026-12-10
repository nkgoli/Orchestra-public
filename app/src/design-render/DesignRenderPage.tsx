/**
 * ADR-366: one design revision drawn as reviews draw it: Design mode's own blocks, tokens and
 * stylesheet, read-only through the same canvas. The service's renderer captures each screen at its
 * device's width, and an agent opens the whole design in its own browser. Nothing here edits a design.
 * ADR-389 stage B: components draw where Component blocks place them, and pictures load from this
 * page's own grant, which serves only the images the revision shows.
 */
import { useEffect } from "react";
import type { ProjectDesignScreen, ProjectDesignView } from "@orchestra/schemas/wire/design";
import DesignCanvas from "../ui/DesignCanvas.js";
import { DESIGN_DEVICE_WIDTHS, type DesignPictures } from "../ui/design-catalog.js";

/** ADR-389 stage B: each picture from the grant's image route, beside the page; one the grant does not hold draws as its placeholder. */
const GRANTED_PICTURES: DesignPictures = { src: (image) => `./image?ref=${encodeURIComponent(image)}` };

/** The width each device draws at, as Design mode's frames do (ADR-402: one table for both). */
export { DESIGN_DEVICE_WIDTHS };

/** ADR-389: in the whole design, a link scrolls to the screen it names, when this page holds it. */
function scrollToScreen(screenId: string): void {
  document.querySelector(`[data-screen-id="${CSS.escape(screenId)}"]`)?.scrollIntoView({ block: "start" });
}

/** One screen, edge to edge, or the whole design with each screen's title, device and width. */
export function DesignRenderPage({ view, screens, single, onDrawn }: {
  readonly view: ProjectDesignView;
  readonly screens: readonly ProjectDesignScreen[];
  /** One screen fills the window, for the renderer. */
  readonly single: boolean;
  /** Called once the screens are in the page. */
  readonly onDrawn: () => void;
}) {
  useEffect(() => onDrawn(), [onDrawn]);
  return (
    <main className={single ? "design-render design-render--single" : "design-render"} aria-label={`${view.title}, revision ${view.revision}`}>
      {!single && (
        <header className="design-render__header">
          <h1>{view.title}</h1>
          <p>Designs/{view.name} · revision {view.revision}</p>
        </header>
      )}
      {screens.map((screen) => {
        const device = screen.device ?? "desktop";
        return (
          <section key={screen.id} className="design-render__screen" data-screen-id={screen.id} data-device={device} aria-label={screen.title}>
            {!single && <h2>{screen.title}<small>{device} · {DESIGN_DEVICE_WIDTHS[device]} px</small></h2>}
            <DesignCanvas screen={screen} tokens={view.tokens} wireframe={view.wireframe} components={view.components} pictures={GRANTED_PICTURES} readOnly
              onNavigate={single ? undefined : scrollToScreen} />
          </section>
        );
      })}
    </main>
  );
}
