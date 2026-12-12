/**
 * ADR-498 (UI-175): the picture Orchestra drew of an HTML design's screen or of the running app's page, with a box over every element a
 * person can point at. Hovering or moving through the boxes with the arrow keys names each; a click or Enter points at it, and pointing at
 * it again lets it go. The picture and boxes are only what the service drew: nothing here reads or runs the page.
 */
import { useRef, useState } from "react";
import { pointedElementLabel, type PointableElement } from "../core/pointing.js";
import "./point-picker.css";

export interface PointPickerProps {
  /** An object URL of the picture's PNG. */
  readonly imageUrl: string;
  /** The picture's size in its own pixels, which the boxes are placed in. */
  readonly width: number;
  readonly height: number;
  readonly elements: readonly PointableElement[];
  /** What the picture shows, such as the screen's title or the page's path. */
  readonly title: string;
  /** The path of the element pointed at, if any. */
  readonly selected?: string | undefined;
  /** Points at an element, or lets the pointed one go. */
  readonly onPick: (element: PointableElement | undefined) => void;
  /** Escape: stop pointing. */
  readonly onDone?: () => void;
}

/** A position or size as a share of the picture, so the boxes stay on the picture at any drawn size. */
function share(value: number, of: number): string {
  return `${(value / of) * 100}%`;
}

/** The picture with its elements to point at, reachable by pointer and keyboard alike. */
export function PointPicker({ imageUrl, width, height, elements, title, selected, onPick, onDone }: PointPickerProps) {
  const [active, setActive] = useState<number>();
  const [focusIndex, setFocusIndex] = useState(() => Math.max(0, elements.findIndex(({ path }) => path === selected)));
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const chosen = elements.find(({ path }) => path === selected);
  const shown = active === undefined ? chosen : elements[active];
  /** Moves the keyboard to another element, wrapping at either end. */
  const move = (index: number): void => {
    const next = (index + elements.length) % elements.length;
    setFocusIndex(next);
    buttons.current[next]?.focus();
  };
  return (
    <div className="point-picker" onKeyDown={(event) => { if (event.key === "Escape" && onDone !== undefined) { event.preventDefault(); onDone(); } }}>
      <p className="point-picker__hint" aria-live="polite">
        {elements.length === 0 ? `Nothing on ${title} can be pointed at.`
          : shown === undefined ? `Click what you want changed on ${title}, then say how in the message box.`
          : shown === chosen ? `Pointing at ${pointedElementLabel(shown)}. Say what to change in the message box.`
          : `Point at ${pointedElementLabel(shown)}`}
      </p>
      <div className="point-picker__canvas" role="group" aria-label={`Elements of ${title}`}
        style={{ maxWidth: `${width}px`, aspectRatio: `${width} / ${height}` }} onMouseLeave={() => setActive(undefined)}>
        <img src={imageUrl} alt={`${title}, as drawn`} draggable={false} />
        {elements.map((element, index) => (
          <button key={element.path} ref={(node) => { buttons.current[index] = node; }} type="button" className="point-picker__target"
            style={{ left: share(element.box.x, width), top: share(element.box.y, height), width: share(element.box.width, width),
              height: share(element.box.height, height) }}
            aria-label={pointedElementLabel(element)} aria-pressed={element.path === selected} tabIndex={index === focusIndex ? 0 : -1}
            onMouseEnter={() => setActive(index)} onFocus={() => { setActive(index); setFocusIndex(index); }} onBlur={() => setActive(undefined)}
            onClick={() => onPick(element.path === selected ? undefined : element)}
            onKeyDown={(event) => {
              const to = event.key === "ArrowDown" || event.key === "ArrowRight" ? index + 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? index - 1
                : event.key === "Home" ? 0 : event.key === "End" ? elements.length - 1 : undefined;
              if (to === undefined) return;
              event.preventDefault();
              move(to);
            }} />
        ))}
      </div>
    </div>
  );
}
