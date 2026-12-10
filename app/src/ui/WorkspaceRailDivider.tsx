/** Resize the navigation rail independently of the contextual pane, sharing width bounds across keyboard and captured-pointer input. */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  DEFAULT_WORKSPACE_RAIL_WIDTH,
  MAX_WORKSPACE_RAIL_WIDTH,
  MIN_WORKSPACE_RAIL_WIDTH,
  WORKSPACE_RAIL_WIDTH_STEP,
  availableWorkspaceRailWidth,
  clampWorkspaceRailWidth,
} from "./workspace-rail-layout.js";

/** Controlled rail width and its presentation-only update callback. */
export interface WorkspaceRailDividerProps {
  readonly railWidth: number;
  readonly onRailWidthChange: (width: number) => void;
}

/** Presentation-only splitter between the workspace navigation and primary surface. */
export function WorkspaceRailDivider({
  railWidth,
  onRailWidthChange,
}: WorkspaceRailDividerProps) {
  const separatorRef = useRef<HTMLDivElement>(null);
  const stopDragging = useRef<(() => void) | undefined>(undefined);
  const railWidthRef = useRef(railWidth);
  const onRailWidthChangeRef = useRef(onRailWidthChange);
  const [maximumWidth, setMaximumWidth] = useState(MAX_WORKSPACE_RAIL_WIDTH);
  railWidthRef.current = railWidth;
  onRailWidthChangeRef.current = onRailWidthChange;

  useEffect(
    () => () => {
      stopDragging.current?.();
    },
    [],
  );

  useEffect(() => {

    /** Shrink an oversized rail after a workspace resize without closing or switching its contents. */
    const reconcile = (): void => {
      const nextMaximum = measuredMaximumWidth(separatorRef.current);
      setMaximumWidth(nextMaximum);
      if (railWidthRef.current > nextMaximum) {
        onRailWidthChangeRef.current(nextMaximum);
      }
    };
    const ownerWindow =
      separatorRef.current?.ownerDocument.defaultView ?? window;
    const workspace = separatorRef.current?.closest<HTMLElement>(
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

  /** Clamp a requested width before notifying the parent layout. */
  const setWidth = (value: number, maximum = maximumWidth): void => {
    onRailWidthChange(clampWorkspaceRailWidth(value, maximum));
  };

  /** Move the left-hand rail boundary with arrow keys and support minimum/maximum shortcuts. */
  const onSeparatorKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        setWidth(railWidth - WORKSPACE_RAIL_WIDTH_STEP);
        break;
      case "ArrowRight":
        event.preventDefault();
        setWidth(railWidth + WORKSPACE_RAIL_WIDTH_STEP);
        break;
      case "Home":
        event.preventDefault();
        setWidth(MIN_WORKSPACE_RAIL_WIDTH);
        break;
      case "End":
        event.preventDefault();
        setWidth(maximumWidth);
        break;
      default:
        break;
    }
  };

  /** Capture one primary pointer and retain the starting width and measured maximum for its drag. */
  const beginDragging = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    stopDragging.current?.();
    const separator = event.currentTarget;
    const pointerId = event.pointerId;
    const ownerWindow = separator.ownerDocument.defaultView ?? window;
    const dragMaximum = measuredMaximumWidth(separator);
    const startX = event.clientX;
    const startWidth = railWidth;
    setMaximumWidth(dragMaximum);
    separator.setPointerCapture?.(pointerId);

    let frame: number | undefined;
    let pending = false;
    let latestClientX = startX;

    /** Coalesce this pointer movement to the latest horizontal offset for the next animation frame. */
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      latestClientX = moveEvent.clientX;
      if (pending) return;
      pending = true;
      frame = ownerWindow.requestAnimationFrame(() => {
        pending = false;
        frame = undefined;
        setWidth(startWidth + latestClientX - startX, dragMaximum);
      });
    };

    /** Release this gesture and cancel pending frame work on pointer completion, cancellation or component cleanup. */
    const stop = (stopEvent?: PointerEvent): void => {
      if (stopEvent !== undefined && stopEvent.pointerId !== pointerId) return;
      if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
      ownerWindow.removeEventListener("pointermove", move);
      ownerWindow.removeEventListener("pointerup", stop);
      ownerWindow.removeEventListener("pointercancel", stop);
      if (separator.hasPointerCapture?.(pointerId)) {
        separator.releasePointerCapture(pointerId);
      }
      document.body.classList.remove("factory-rail-resizing");
      stopDragging.current = undefined;
    };

    ownerWindow.addEventListener("pointermove", move);
    ownerWindow.addEventListener("pointerup", stop);
    ownerWindow.addEventListener("pointercancel", stop);
    document.body.classList.add("factory-rail-resizing");
    stopDragging.current = stop;
  };

  return (
    <div
      ref={separatorRef}
      className="factory-rail__resize-handle"
      data-testid="workspace-rail-divider"
      role="separator"
      aria-label="Resize workspace navigation"
      aria-orientation="vertical"
      aria-valuemin={MIN_WORKSPACE_RAIL_WIDTH}
      aria-valuemax={maximumWidth}
      aria-valuenow={railWidth}
      aria-valuetext={`${railWidth} pixels`}
      title="Drag to resize; double-click to reset"
      tabIndex={0}
      onDoubleClick={() => setWidth(DEFAULT_WORKSPACE_RAIL_WIDTH)}
      onKeyDown={onSeparatorKeyDown}
      onPointerDown={beginDragging}
    />
  );
}

/** Read the workspace width and reserve the shared content minimum when computing the rail limit. */
function measuredMaximumWidth(element: HTMLElement | null): number {
  const width = element
    ?.closest<HTMLElement>(".factory-workspace")
    ?.getBoundingClientRect().width;
  return availableWorkspaceRailWidth(width ?? Number.NaN);
}
