/** Canvas primitives shared by the project scenes. Every brush belongs to one drawing surface. */
import type { MotionState } from "./playback.js";

/** Use a 300-unit height. Time is in seconds. Position follows reported waypoints from 0 to 1. */
export type Painter = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  state: MotionState,
  position: number,
) => void;
type Fill = string | CanvasGradient;
export const TAU = Math.PI * 2;
/** Constrain a blend or light intensity to its valid unit interval. */
export const clamp = (n: number) => Math.max(0, Math.min(1, n));
/** Interpolate a position along a segment at fraction u. */
export const mix = (a: number, b: number, u: number) => a + (b - a) * u;
/** Wrap elapsed cycles to a phase in [0, 1), including negative offsets. */
export const fract = (x: number) => x - Math.floor(x);
/** Stable decoration positions avoid jitter when playback pauses or resizes. */
export const rand = (x: number) => fract(Math.sin(x * 34.529 + 2.16) * 24159.886);

/** Keep transforms local so the next object inherits the canvas scale, never a sibling's translation. */
export function brushes(g: CanvasRenderingContext2D) {
  function group(x: number, y: number, scale: number, theta: number, fn: () => void) {
    g.save();
    g.translate(x, y);
    g.rotate(theta);
    g.scale(scale, scale);
    fn();
    g.restore();
  }
  function line(color: string, sz: number, ...pts: number[]) {
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.strokeStyle = color;
    g.lineWidth = sz;
    g.stroke();
  }
  function polygon(color: Fill, ...pts: number[]) {
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.closePath();
    g.fillStyle = color;
    g.fill();
  }
  function box(x: number, y: number, w: number, h: number, c: Fill, r = 0) {
    g.fillStyle = c;
    if (r) {
      g.beginPath();
      g.roundRect(x, y, w, h, r);
      g.fill();
    } else g.fillRect(x, y, w, h);
  }
  function ellipse(x: number, y: number, w: number, h: number, c: Fill) {
    g.beginPath();
    g.ellipse(x, y, w, h, 0, 0, TAU);
    g.fillStyle = c;
    g.fill();
  }
  function dot(x: number, y: number, w: number, c: Fill) {
    ellipse(x, y, w, w, c);
  }
  function path(d: string, c: Fill, width = 1) {
    g.strokeStyle = c;
    g.lineWidth = width;
    g.stroke(new Path2D(d));
  }
  function shape(d: string, c: Fill) {
    g.fillStyle = c;
    g.fill(new Path2D(d));
  }
  function tones(grad: CanvasGradient, colors: string[]) {
    colors.forEach((c, i) => grad.addColorStop(i / (colors.length - 1), c));
    return grad;
  }
  function wash(y: number, h: number, ...colors: string[]) {
    return tones(g.createLinearGradient(0, y, 0, y + h), colors);
  }
  function glow(x: number, y: number, r: number, color: string, opacity = 1) {
    if (r < 0.15 || opacity <= 0) return;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, color);
    grad.addColorStop(0.22, color + "90");
    grad.addColorStop(1, color + "00");
    const before = g.globalAlpha;
    g.globalAlpha *= clamp(opacity);
    box(x - r, y - r, r * 2, r * 2, grad);
    g.globalAlpha = before;
  }
  function gleam(x: number, y: number, r: number, c: string) {
    polygon(
      c,
      x - r,
      y,
      x - r * 0.2,
      y - r * 0.18,
      x,
      y - r * 1.28,
      x + r * 0.2,
      y - r * 0.18,
      x + r,
      y,
      x + r * 0.2,
      y + r * 0.18,
      x,
      y + r * 1.28,
      x - r * 0.2,
      y + r * 0.18,
    );
  }

  return { group, line, polygon, box, ellipse, dot, path, shape, tones, wash, glow, gleam };
}
