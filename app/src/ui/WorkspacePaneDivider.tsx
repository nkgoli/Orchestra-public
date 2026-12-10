/** Resize the contextual pane with bounded keyboard and captured-pointer gestures, coalescing drag updates to browser frames. */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  CANVAS_WIDTH_STEP,
  DEFAULT_CANVAS_WIDTH,
  MAX_CANVAS_WIDTH,
  MIN_CANVAS_WIDTH,
  availableCanvasWidth,
  clampCanvasWidth,
} from "./workspace-pane-layout.js";

/** Controlled canvas width and the callback that persists its presentation coordinate. */
export interface WorkspacePaneDividerProps {
  readonly canvasWidth: number;
  readonly onCanvasWidthChange: (width: number) => void;
}

/**
 * Presentation-only splitter between Project Chat and the contextual canvas.
 *
 * The divider persists a width coordinate, never project state. Pointer and keyboard
 * interactions use the same bounded update path so resizing cannot make either pane
 * unreachable.
 */
export function WorkspacePaneDivider({
  canvasWidth,
  onCanvasWidthChange,
}: WorkspacePaneDividerProps) {
  const stopDragging = useRef<(() => void) | undefined>(undefined);
  const dividerRef = useRef<HTMLDivElement>(null);
  const canvasWidthRef = useRef(canvasWidth);
  const onCanvasWidthChangeRef = useRef(onCanvasWidthChange);
  const [maximumWidth, setMaximumWidth] = useState(MAX_CANVAS_WIDTH);
  canvasWidthRef.current = canvasWidth;
  onCanvasWidthChangeRef.current = onCanvasWidthChange;

  useEffect(
    () => () => {
      stopDragging.current?.();
    },
    [],
  );

  useEffect(() => {

    /** Reduce an oversized canvas when its measured workspace shrinks, using the latest callback and width refs. */
    const reconcile = (): void => {
      const nextMaximum = measuredMaximumWidth(dividerRef.current);
      setMaximumWidth(nextMaximum);
      if (canvasWidthRef.current > nextMaximum) {
        onCanvasWidthChangeRef.current(nextMaximum);
      }
    };
    const ownerWindow = dividerRef.current?.ownerDocument.defaultView ?? window;
    const workspace = dividerRef.current?.closest<HTMLElement>(
      ".factory-workspace",
    );
    const observer =
      workspace != null && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(reconcile)
        : undefined;
    if (workspace != null) observer?.observe(workspace);
    ownerWindow.addEventListener("resize", reconcile);
    reconcile();

    return () => {
      observer?.disconnect();
      ownerWindow.removeEventListener("resize", reconcile);
    };
  }, []);

  /** Apply the shared width bounds before publishing a resize. */
  const setWidth = (value: number, maximum = maximumWidth): void => {
    onCanvasWidthChange(clampCanvasWidth(value, maximum));
  };

  /** Move the right-hand pane boundary with arrow keys or jump to its minimum and maximum. */
  const onSeparatorKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
  ): void => {
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        setWidth(canvasWidth + CANVAS_WIDTH_STEP);
        break;
      case "ArrowRight":
        event.preventDefault();
        setWidth(canvasWidth - CANVAS_WIDTH_STEP);
        break;
      case "Home":
        event.preventDefault();
        setWidth(MIN_CANVAS_WIDTH);
        break;
      case "End":
        event.preventDefault();
        setWidth(maximumWidth);
        break;
      default:
        break;
    }
  };

  /** Capture one primary-pointer gesture and snapshot its geometry and maximum until the gesture ends. */
  const beginDragging = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    stopDragging.current?.();
    const separator = event.currentTarget;
    const pointerId = event.pointerId;
    const ownerWindow = separator.ownerDocument.defaultView ?? window;
    const workspaceBounds = separator
      .closest<HTMLElement>(".factory-workspace")
      ?.getBoundingClientRect();
    const dragMaximum = measuredMaximumWidth(separator);
    setMaximumWidth(dragMaximum);
    const startX = event.clientX;
    const startWidth = canvasWidth;

    // Capturing the pointer keeps the resize gesture alive when the cursor crosses the
    // contextual child WebView. Deriving the width from the workspace's observed right
    // edge also keeps maximized and high-DPI windows independent of their prior size.
    separator.setPointerCapture?.(pointerId);

    // pointermove can fire far faster than the display refreshes. Coalescing to one
    // requestAnimationFrame per repaint -- applying only the latest position -- keeps the
    // drag from queuing more state updates (and native-webview re-layouts, if a preview
    // is docked) than the browser can actually paint.
    // `pending` (not the frame handle) guards re-entry: requestAnimationFrame's return
    // value is only meaningful for cancellation, and assigning it to the same variable
    // the callback clears would race a callback that fires within the same tick.
    let frame: number | undefined;
    let pending = false;
    let latestClientX = startX;

    /** Keep only the latest position for this pointer and publish at most one width update per frame. */
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      latestClientX = moveEvent.clientX;
      if (pending) return;
      pending = true;
      frame = ownerWindow.requestAnimationFrame(() => {
        pending = false;
        frame = undefined;
        setWidth(
          workspaceBounds !== undefined && workspaceBounds.width > 0
            ? workspaceBounds.right - latestClientX
            : startWidth + startX - latestClientX,
          dragMaximum,
        );
      });
    };

    /** Cancel queued painting and release pointer capture, window listeners and resize styling for this gesture. */
    const stop = (stopEvent?: PointerEvent): void => {
      if (stopEvent !== undefined && stopEvent.pointerId !== pointerId) return;
      if (frame !== undefined) {
        ownerWindow.cancelAnimationFrame(frame);
        frame = undefined;
      }
      ownerWindow.removeEventListener("pointermove", move);
      ownerWindow.removeEventListener("pointerup", stop);
      ownerWindow.removeEventListener("pointercancel", stop);
      if (separator.hasPointerCapture?.(pointerId)) {
        separator.releasePointerCapture(pointerId);
      }
      document.body.classList.remove("factory-pane-resizing");
      stopDragging.current = undefined;
    };

    ownerWindow.addEventListener("pointermove", move);
    ownerWindow.addEventListener("pointerup", stop);
    ownerWindow.addEventListener("pointercancel", stop);
    document.body.classList.add("factory-pane-resizing");
    stopDragging.current = stop;
  };

  return (
    <div
      ref={dividerRef}
      className="factory-pane-divider"
      data-testid="workspace-pane-divider"
    >
      <div
        className="factory-pane-divider__separator"
        role="separator"
        aria-label="Resize Project Chat and project panel"
        aria-orientation="vertical"
        aria-valuemin={MIN_CANVAS_WIDTH}
        aria-valuemax={maximumWidth}
        aria-valuenow={canvasWidth}
        aria-valuetext={`${canvasWidth} pixels`}
        tabIndex={0}
        onDoubleClick={() => setWidth(DEFAULT_CANVAS_WIDTH)}
        onKeyDown={onSeparatorKeyDown}
        onPointerDown={beginDragging}
      />
    </div>
  );
}

/** Measure available canvas space from the workspace and conversation bounds, with a fallback before DOM layout is available. */
function measuredMaximumWidth(element: HTMLElement | null): number {
  const workspace = element?.closest<HTMLElement>(".factory-workspace");
  const conversation = workspace?.querySelector<HTMLElement>(".factory-chat");
  const workspaceBounds = workspace?.getBoundingClientRect();
  const conversationBounds = conversation?.getBoundingClientRect();
  if (
    workspaceBounds === undefined ||
    conversationBounds === undefined ||
    workspaceBounds.width <= 0
  ) {
    return MAX_CANVAS_WIDTH;
  }
  return availableCanvasWidth(workspaceBounds.right, conversationBounds.left);
}
