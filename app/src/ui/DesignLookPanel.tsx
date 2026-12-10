/**
 * ADR-360 step 3: the design's name and look, which only the Agent could set before: its title and
 * summary, its seven colors, its font, its corner radius and its spacing unit. Each change is an
 * unsaved edit the canvas shows at once, and Save records it with the rest. The choices and limits
 * are the wire contract's. ADR-389: a wireframe draws the same screens in greys with outlined
 * controls; turning it off shows the colors again, which it keeps. ADR-403: the bundled fonts, a
 * heading font and a type scale.
 */
import { useEffect, useRef, useState } from "react";
import type { ProjectDesignDocument, ProjectDesignTokens } from "../core/project-designs.js";

/** The look's choices and limits, as the design wire contract states them. */
export const DESIGN_LOOK = {
  colors: ["primary", "background", "surface", "text", "muted", "accent", "danger"],
  fonts: ["sans", "serif", "mono", "rounded", "inter", "outfit", "space-grotesk", "playfair-display", "bebas-neue", "caveat", "instrument-serif", "instrument-sans", "newsreader", "bitter", "bricolage-grotesque", "manrope", "dm-sans", "sora", "ibm-plex-sans", "jetbrains-mono"],
  scales: ["compact", "regular", "expressive"],
  radius: { min: 0, max: 24 },
  spacing: { min: 2, max: 16 },
  title: 80,
  summary: 280,
} as const satisfies {
  readonly colors: readonly (keyof ProjectDesignTokens["colors"])[];
  readonly fonts: readonly ProjectDesignTokens["font"][];
  readonly scales: readonly NonNullable<ProjectDesignTokens["scale"]>[];
  readonly radius: { readonly min: number; readonly max: number };
  readonly spacing: { readonly min: number; readonly max: number };
  readonly title: number;
  readonly summary: number;
};

const COLOR_WORDS: Readonly<Record<keyof ProjectDesignTokens["colors"], string>> = {
  primary: "Primary", background: "Background", surface: "Surface", text: "Text", muted: "Muted text", accent: "Accent", danger: "Danger",
};
const FONT_WORDS: Readonly<Record<ProjectDesignTokens["font"], string>> = {
  sans: "Sans", serif: "Serif", mono: "Mono", rounded: "Rounded (Nunito)", inter: "Inter", outfit: "Outfit", "space-grotesk": "Space Grotesk",
  "playfair-display": "Playfair Display", "bebas-neue": "Bebas Neue (headings)", caveat: "Caveat (headings)",
  // ADR-479: the ten bundled families after them.
  "instrument-serif": "Instrument Serif (headings)", "instrument-sans": "Instrument Sans", "newsreader": "Newsreader", "bitter": "Bitter", "bricolage-grotesque": "Bricolage Grotesque", "manrope": "Manrope", "dm-sans": "DM Sans", "sora": "Sora", "ibm-plex-sans": "IBM Plex Sans", "jetbrains-mono": "JetBrains Mono",
};
const SCALE_WORDS: Readonly<Record<NonNullable<ProjectDesignTokens["scale"]>, string>> = { compact: "Compact", regular: "Regular", expressive: "Expressive" };

export interface DesignLookPanelProps {
  readonly design: ProjectDesignDocument;
  /** Applies one edit to the design as an unsaved draft. */
  readonly onChange: (change: (design: ProjectDesignDocument) => ProjectDesignDocument) => void;
  readonly onClose: () => void;
}

/** The panel under the bar's Look button; Escape, Done or a click outside closes it. */
export function DesignLookPanel({ design, onChange, onClose }: DesignLookPanelProps) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.querySelector("input")?.focus({ preventScroll: true });
    // The Look button beside the panel toggles it, so a press there is not "outside".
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
  const tokens = (change: (tokens: ProjectDesignTokens) => ProjectDesignTokens) => onChange((value) => ({ ...value, tokens: change(value.tokens) }));
  return (
    <div ref={panel} className="design-look" role="dialog" aria-label="Look and name">
      <label className="design-look__wide">Title
        <input value={design.title} maxLength={DESIGN_LOOK.title} onChange={(event) => { const title = event.target.value; onChange((value) => ({ ...value, title })); }} />
      </label>
      <label className="design-look__wide">Summary
        <input value={design.summary ?? ""} maxLength={DESIGN_LOOK.summary} placeholder="What these screens are for"
          onChange={(event) => {
            const summary = event.target.value;
            onChange(({ summary: _previous, ...value }) => summary.trim() === "" ? value : { ...value, summary });
          }} />
      </label>
      <label className="design-look__wide design-look__check">
        <input type="checkbox" checked={design.wireframe === true} onChange={(event) => {
          const wireframe = event.target.checked;
          onChange(({ wireframe: _previous, ...value }) => wireframe ? { ...value, wireframe: true } : value);
        }} />
        Wireframe: greys and outlines, for structure before the look
      </label>
      <fieldset className="design-look__colors" disabled={design.wireframe === true} title={design.wireframe === true ? "A wireframe draws in greys; turn it off to see these colors." : undefined}>
        <legend>Colors</legend>
        {DESIGN_LOOK.colors.map((name) => (
          <label key={name}>
            <input type="color" value={design.tokens.colors[name]} onChange={(event) => {
              const color = event.target.value.toLowerCase();
              tokens((value) => ({ ...value, colors: { ...value.colors, [name]: color } }));
            }} />
            {COLOR_WORDS[name]}
          </label>
        ))}
      </fieldset>
      <label>Font
        <select value={design.tokens.font} onChange={(event) => { const font = event.target.value as ProjectDesignTokens["font"]; tokens((value) => ({ ...value, font })); }}>
          {DESIGN_LOOK.fonts.map((font) => <option key={font} value={font}>{FONT_WORDS[font]}</option>)}
        </select>
      </label>
      <label>Heading font
        <select value={design.tokens.headingFont ?? ""} onChange={(event) => {
          const font = event.target.value as ProjectDesignTokens["font"] | "";
          tokens(({ headingFont: _previous, ...value }) => font === "" ? value : { ...value, headingFont: font });
        }}>
          <option value="">Same as the font</option>
          {DESIGN_LOOK.fonts.map((font) => <option key={font} value={font}>{FONT_WORDS[font]}</option>)}
        </select>
      </label>
      <label>Type scale
        <select value={design.tokens.scale ?? "regular"} onChange={(event) => {
          const scale = event.target.value as NonNullable<ProjectDesignTokens["scale"]>;
          tokens(({ scale: _previous, ...value }) => scale === "regular" ? value : { ...value, scale });
        }}>
          {DESIGN_LOOK.scales.map((scale) => <option key={scale} value={scale}>{SCALE_WORDS[scale]}</option>)}
        </select>
      </label>
      <WholeNumberField label="Corner radius" value={design.tokens.radius} range={DESIGN_LOOK.radius}
        onChange={(radius) => tokens((value) => ({ ...value, radius }))} />
      <WholeNumberField label="Spacing unit" value={design.tokens.spacing} range={DESIGN_LOOK.spacing}
        onChange={(spacing) => tokens((value) => ({ ...value, spacing }))} />
      <button type="button" className="design-look__done" onClick={onClose}>Done</button>
    </div>
  );
}

/** A number of pixels typed freely; only a whole number in range changes the design, and leaving the field shows the design's value again. */
function WholeNumberField({ label, value, range, onChange }: {
  readonly label: string;
  readonly value: number;
  readonly range: { readonly min: number; readonly max: number };
  readonly onChange: (value: number) => void;
}) {
  const [typed, setTyped] = useState<string>();
  return (
    <label>{label}
      <span className="design-look__unit">
        <input type="number" min={range.min} max={range.max} step={1} value={typed ?? String(value)} title={`${range.min} to ${range.max} pixels`}
          onChange={(event) => {
            setTyped(event.target.value);
            const number = Number(event.target.value);
            if (event.target.value.trim() !== "" && Number.isInteger(number) && number >= range.min && number <= range.max) onChange(number);
          }}
          onBlur={() => setTyped(undefined)} />
        px
      </span>
    </label>
  );
}
