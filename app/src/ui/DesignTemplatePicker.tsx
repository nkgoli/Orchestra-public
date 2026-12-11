/**
 * ADR-485/486: Choose the starting point of a design. Previewing a screen only reads its picture; the radio or Use template
 * selects what the form will create. The service supplies the template order, project purposes, screens and attribution.
 */
import { useEffect, useRef, useState } from "react";
import type { ProjectDesignTemplateEntry, ProjectDesignTemplatesView } from "../core/project-designs.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./design-templates.css";

export interface DesignTemplatePickerProps {
  readonly load: (signal: AbortSignal) => Promise<ProjectDesignTemplatesView>;
  /** Omit the screen to read the template's cover. */
  readonly picture?: (template: string, signal: AbortSignal, screen?: string) => Promise<Blob>;
  readonly value: string | undefined;
  readonly onChange: (template: ProjectDesignTemplateEntry | undefined) => void;
  /** What the first card, the choice without a template, is called; ADR-492's guide calls it a brand-new look. */
  readonly blank?: { readonly title: string; readonly summary: string };
}

const DEVICES = { desktop: "Desktop", tablet: "Tablet", phone: "Phone" } as const;

/** Blank and the templates, as one choice. */
export default function DesignTemplatePicker({ load, picture, value, onChange,
  blank = { title: "Blank", summary: "Start with an empty screen." } }: DesignTemplatePickerProps) {
  const [view, setView] = useState<ProjectDesignTemplatesView | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [purpose, setPurpose] = useState("");
  const [previewId, setPreviewId] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setView("loading");
    setPurpose("");
    setPreviewId(undefined);
    load(controller.signal).then((read) => { if (!controller.signal.aborted) setView(read); },
      () => { if (!controller.signal.aborted) setView("failed"); });
    return () => controller.abort();
  }, [load, attempt]);
  const templates = typeof view === "string" ? [] : view.templates;
  const purposes = [...new Set(templates.flatMap((template) => template.fits))];
  const filtered = purpose === "" ? templates : templates.filter((template) => template.fits.includes(purpose));
  const chosen = templates.find((template) => template.id === value);
  const preview = templates.find((template) => template.id === previewId);
  return (
    <fieldset className="design-templates">
      <legend>Start from</legend>
      {purposes.length > 0 && <div className="design-templates__toolbar">
        <label>Project purpose
          <select value={purpose} onChange={(event) => setPurpose(event.target.value)}>
            <option value="">All purposes</option>
            {purposes.map((fit) => <option key={fit} value={fit}>{fit.charAt(0).toUpperCase() + fit.slice(1)}</option>)}
          </select>
        </label>
        {chosen !== undefined && !filtered.includes(chosen) &&
          <span className="design-templates__note" role="status">Selected: {chosen.name}</span>}
      </div>}
      <ul className="design-templates__grid">
        <li className="design-template-card">
          <label className="design-template-card__blank">
            <span className="design-template-card__picture design-template-card__picture--blank" aria-hidden="true"><span>Aa</span></span>
            <span className="design-template-card__body">
              <span className="design-template-card__choice"><input type="radio" name="design-template" value="" checked={value === undefined} onChange={() => onChange(undefined)} /><strong>{blank.title}</strong></span>
              <span className="design-template-card__summary">{blank.summary}</span>
            </span>
          </label>
        </li>
        {filtered.map((template) => <li className="design-template-card" key={template.id}>
          <button className="design-template-card__open" type="button" aria-label={`Preview ${template.name}`} aria-haspopup="dialog" onClick={() => setPreviewId(template.id)}>
            <TemplateCover template={template} picture={picture} />
            <span className="design-template-card__preview-label">Preview</span>
          </button>
          <label className="design-template-card__body">
            <span className="design-template-card__choice">
              <input type="radio" name="design-template" value={template.id} checked={value === template.id} onChange={() => onChange(template)} />
              <strong>{template.name}</strong>
            </span>
            <span className="design-template-card__summary">{template.summary}</span>
            <span className="design-template-card__meta">{template.screens.length} {template.screens.length === 1 ? "screen" : "screens"} · {DEVICES[template.device]} · {template.themeName}</span>
            {template.source !== undefined && <span className="design-template-card__source">Adapted from {template.source.name} ({template.source.licence})</span>}
          </label>
        </li>)}
      </ul>
      {view === "loading" && <p className="design-templates__note" role="status">Reading the templates…</p>}
      {view === "failed" && (
        <p className="design-templates__note" role="alert">Couldn’t read the templates. <button type="button" onClick={() => setAttempt((count) => count + 1)}>Retry</button></p>
      )}
      {preview !== undefined && <TemplateDetail key={preview.id} template={preview} picture={picture} onClose={() => setPreviewId(undefined)}
        onChoose={() => { onChange(preview); setPreviewId(undefined); }} />}
    </fieldset>
  );
}

/** Loading a cover can start a Chromium render. Only ask when its card first enters the visible scroll area. */
function TemplateCover({ template, picture }: { readonly template: ProjectDesignTemplateEntry; readonly picture: DesignTemplatePickerProps["picture"] }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!frame.current || picture === undefined || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [picture]);
  return <span ref={frame} className={`design-template-card__picture design-template-card__picture--${template.device}`} aria-hidden="true">
    {visible && picture !== undefined && <TemplatePicture template={template.id} picture={picture} alt="" />}
  </span>;
}

/** A new screen mounts a fresh picture. Abort late reads and release this instance's blob URL on every change. */
function TemplatePicture({ template, screen, picture, alt }: {
  readonly template: string;
  readonly screen?: string;
  readonly picture: NonNullable<DesignTemplatePickerProps["picture"]>;
  readonly alt: string;
}) {
  const [result, setResult] = useState<{ loader: typeof picture; url?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let made: string | undefined;
    picture(template, controller.signal, screen).then((blob) => {
      if (controller.signal.aborted) return;
      made = URL.createObjectURL(blob);
      setResult({ loader: picture, url: made });
    }, () => { if (!controller.signal.aborted) setResult({ loader: picture }); });
    return () => {
      controller.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [picture, template, screen, retry]);
  if (result?.loader !== picture) return <span>Drawing…</span>;
  if (result.url !== undefined) return <img src={result.url} alt={alt} />;
  return <span>No picture{alt !== "" && <> · <button type="button" onClick={() => { setResult(undefined); setRetry((n) => n + 1); }}>Retry preview</button></>}</span>;
}

/** The native modal keeps preview navigation separate from selecting a template or submitting the surrounding form. */
function TemplateDetail({ template, picture, onClose, onChoose }: {
  readonly template: ProjectDesignTemplateEntry;
  readonly picture: DesignTemplatePickerProps["picture"];
  readonly onClose: () => void;
  readonly onChoose: () => void;
}) {
  const [screenId, setScreenId] = useState(template.screens[0]!.id);
  const screen = template.screens.find(({ id }) => id === screenId)!;
  return <SelectionSheet className="design-template-detail" title={template.name} description={template.summary} closeLabel="Close template preview" onClose={onClose}>
    <div className="design-template-detail__toolbar">
      <label>Screen
        <select data-sheet-autofocus value={screen.id} onChange={(event) => setScreenId(event.target.value)}>
          {template.screens.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </label>
      <button type="button" className="design-template-detail__choose" onClick={onChoose}>Use template</button>
    </div>
    <div key={screen.id} className={`design-template-detail__canvas design-template-detail__canvas--${template.device}`} aria-live="polite">
      {picture === undefined ? <span>Screen preview unavailable</span> : <TemplatePicture template={template.id} screen={screen.id}
        picture={picture} alt={`${screen.title} in ${template.name}`} />}
    </div>
  </SelectionSheet>;
}
