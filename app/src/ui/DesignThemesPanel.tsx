/**
 * ADR-484: Design mode's Themes. The themes the Agent suggested for the open design come first, each with why it fits, then the
 * catalog's themes that match the human's filters. Each card shows the theme in its own colours and fonts, and Apply saves it as the
 * design's next revision; the human adjusts the look afterwards under Look. The service filters the catalog and resolves the
 * suggestions; this panel renders what it reads and never ranks or picks a theme.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { DesignThemeFilter, ProjectDesignThemeEntry, ProjectDesignThemesView } from "../core/project-designs.js";
import { designScreenClass, designTokenStyle } from "./design-catalog.js";
import "./design-fonts.css";
import "./design-canvas.css";
import "./design-themes.css";

export interface DesignThemesPanelProps {
  /** Reads the catalog for the open design, filtered as asked. */
  readonly load: (filter: DesignThemeFilter, signal: AbortSignal) => Promise<ProjectDesignThemesView>;
  /** The revision shown; the catalog is read again when it changes, as after a theme is applied. */
  readonly revision: number;
  /** The human has unsaved edits, which a theme would not keep, so Apply waits for them to be saved. */
  readonly unsaved: boolean;
  readonly wireframe: boolean;
  /** The theme being applied, while it is. */
  readonly applying: string | undefined;
  readonly onApply: (theme: ProjectDesignThemeEntry) => void;
  readonly onClose: () => void;
}

const WORDS = (value: string) => value.replace(/^./u, (letter) => letter.toUpperCase());

/** The panel under the bar's Themes button; Escape, Done or a click outside closes it. */
export default function DesignThemesPanel({ load, revision, unsaved, wireframe, applying, onApply, onClose }: DesignThemesPanelProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<DesignThemeFilter>({});
  const [catalog, setCatalog] = useState<ProjectDesignThemesView | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCatalog((current) => current === "failed" ? "loading" : current);
    load(filter, controller.signal).then((view) => { if (!controller.signal.aborted) setCatalog(view); },
      () => { if (!controller.signal.aborted) setCatalog("failed"); });
    return () => controller.abort();
  }, [load, filter, revision, attempt]);
  useEffect(() => {
    panel.current?.querySelector<HTMLElement>("select, button")?.focus({ preventScroll: true });
    // The Themes button beside the panel toggles it, so a press there is not "outside".
    const away = (event: Event) => {
      if (event.target instanceof Node && !panel.current?.parentElement?.contains(event.target)) onClose();
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  const view = typeof catalog === "string" ? undefined : catalog;
  const choose = (key: keyof DesignThemeFilter, value: string) =>
    setFilter(({ [key]: _previous, ...rest }) => value === "" ? rest : { ...rest, [key]: value });
  const card = (theme: ProjectDesignThemeEntry, reason?: string) => (
    <DesignThemeCard key={`${reason === undefined ? "all" : "suggested"}:${theme.id}`} theme={theme} reason={reason} current={view?.theme?.id === theme.id}
      blocked={unsaved || applying !== undefined} applying={applying === theme.id} onApply={onApply} />
  );
  return (
    <div ref={panel} className="design-themes" role="dialog" aria-label="Themes">
      <header className="design-themes__head">
        <strong>Themes</strong>
        {view?.theme !== undefined && <span className="design-themes__started">Started from {view.theme.name}</span>}
        <button type="button" className="design-themes__done" onClick={onClose}>Done</button>
      </header>
      {unsaved && <p className="design-themes__note" role="status">Save your edits first: a theme is applied to the saved design.</p>}
      {wireframe && <p className="design-themes__note">This design is drawn as a wireframe. Turn off Wireframe under Look to see a theme.</p>}
      {catalog === "failed" ? (
        <p className="design-themes__note" role="alert">Couldn’t read the themes. <button type="button" onClick={() => setAttempt((count) => count + 1)}>Retry</button></p>
      ) : view === undefined ? <p className="design-themes__note" role="status">Reading the themes…</p> : (<>
        {view.suggestions.length > 0 && (
          <section className="design-themes__section" aria-label="Suggested for this design">
            <h3>Suggested for this design</h3>
            <ul className="design-themes__grid">{view.suggestions.map(({ theme, reason }) => card(theme, reason))}</ul>
          </section>
        )}
        <section className="design-themes__section" aria-label="All themes">
          <h3>All themes</h3>
          <div className="design-themes__filters">
            <label>Mode
              <select value={filter.mode ?? ""} onChange={(event) => choose("mode", event.target.value)}>
                <option value="">Light and dark</option><option value="light">Light</option><option value="dark">Dark</option>
              </select>
            </label>
            <label>Mood
              <select value={filter.mood ?? ""} onChange={(event) => choose("mood", event.target.value)}>
                <option value="">Any</option>{view.filters.moods.map((mood) => <option key={mood} value={mood}>{WORDS(mood)}</option>)}
              </select>
            </label>
            <label>For
              <select value={filter.fits ?? ""} onChange={(event) => choose("fits", event.target.value)}>
                <option value="">Any project</option>{view.filters.fits.map((fit) => <option key={fit} value={fit}>{WORDS(fit)}</option>)}
              </select>
            </label>
            <label>Color
              <select value={filter.color ?? ""} onChange={(event) => choose("color", event.target.value)}>
                <option value="">Any</option>{view.filters.colors.map((color) => <option key={color} value={color}>{WORDS(color)}</option>)}
              </select>
            </label>
          </div>
          {view.themes.length === 0 ? <p className="design-themes__note">No theme matches these filters.</p>
            : <ul className="design-themes__grid">{view.themes.map((theme) => card(theme))}</ul>}
        </section>
        <p className="design-themes__sources">Themes adapted from {view.sources.join(" and ")}.</p>
      </>)}
    </div>
  );
}

/** Each card is a small working example of its theme, including the action to apply it. */
function DesignThemeCard({ theme, reason, current, blocked, applying, onApply }: {
  readonly theme: ProjectDesignThemeEntry;
  readonly reason: string | undefined;
  readonly current: boolean;
  readonly blocked: boolean;
  readonly applying: boolean;
  readonly onApply: (theme: ProjectDesignThemeEntry) => void;
}) {
  const descriptionId = useId();
  const action = applying ? "Applying…" : current ? "Apply again" : "Apply";
  return (
    <li className="design-theme-card" aria-current={current ? "true" : undefined}>
      <button type="button" className={`design-theme-card__apply design-theme-card__preview ${designScreenClass(theme.tokens).replace(/(^|\s)design-screen(?=\s|$)/u, " ").trim()}`}
        style={designTokenStyle(theme.tokens)} disabled={blocked} aria-label={`${action} ${theme.name}`}
        title={current ? `Restore the original ${theme.name} look` : undefined}
        aria-describedby={reason === undefined ? descriptionId : `${descriptionId} ${descriptionId}-reason`} onClick={() => onApply(theme)}>
        <span className="design-theme-card__name"><strong>{theme.name}</strong></span>
        <span className="design-theme-card__description" id={descriptionId}>
          <span>{theme.mode === "dark" ? "Dark" : "Light"} · {theme.mood.map(WORDS).join(", ")}</span>{" "}
          <span>For {theme.fits.join(", ")}</span>
        </span>
        <span className="design-theme-card__footer">
          <span className="design-theme-card__swatches" aria-hidden="true">
            {(["primary", "accent", "danger", "text", "muted", "background"] as const).map((name) => (
              <span key={name} className={`design-theme-card__swatch design-theme-card__swatch--${name}`} />
            ))}
          </span>
          <span className="design-theme-card__button">{action}</span>
        </span>
      </button>
      {reason !== undefined && <span className="design-theme-card__reason" id={`${descriptionId}-reason`}>{reason}</span>}
    </li>
  );
}
