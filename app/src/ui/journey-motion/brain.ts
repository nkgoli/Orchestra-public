/** Neural spark. A fixed map of cortical folds and axons carries moving pulses whenever work is live. */
import { brushes, clamp, mix, TAU, fract, rand, type Painter } from "./brushes.js";
import type { MotionState } from "./playback.js";
const S = Math.sin,
  C = Math.cos;
const ramp = (x: number) => {
  const n = clamp(x);
  return n * n * (3 - 2 * n);
};

// Draw the folds and branches once. Signals travel along the curved axons, including the forks.
const cortex =
  "M-144 -1 C-154 -14 -147 -33 -137 -40 C-138 -55 -124 -71 -109 -71 C-107 -83 -91 -94 -77 -93 C-68 -107 -47 -111 -34 -106 C-20 -117 0 -115 12 -108 C24 -114 46 -109 54 -102 C72 -104 90 -93 94 -80 C111 -79 124 -65 125 -55 C143 -48 149 -31 144 -19 C156 -6 152 11 142 20 C144 35 126 46 110 42 C97 52 81 43 71 38 C58 44 45 41 38 37 C32 50 16 54 4 49 C-8 63 -26 67 -42 59 C-57 67 -72 57 -74 43 C-76 37 -75 31 -73 27 C-85 36 -103 36 -110 29 C-125 35 -141 22 -138 12 Q-144 7 -144 -1 Z";
const cerebellum = "M35 35 C74 11 132 26 119 62 Q111 83 76 84 C44 83 24 60 35 35 Z";
const stem = "M-20 32 Q16 54 27 75 L45 107 Q50 111 63 104 L56 73 Q64 49 89 25Z";
const folds = [
  "M-137 -40 Q-126 -48 -114 -39 C-99 -29 -91 -52 -81 -51 C-70 -51 -69 -41 -75 -35",
  "M-108 -72 C-122 -61 -111 -39 -101 -58 Q-96 -67 -84 -66 Q-67 -66 -64 -80",
  "M-143 0 Q-137 -14 -120 -10 Q-104 -9 -112 -24 Q-120 -31 -129 -24",
  "M-110 29 Q-116 15 -99 10 C-89 8 -86 -4 -91 -12 C-100 -27 -77 -32 -62 -25 Q-45 -17 -46 -37",
  "M-72 28 Q-62 5 -44 10 Q-23 16 -15 1 Q-7 -8 4 -6 Q24 -5 14 -27 Q6 -39 22 -57",
  "M-77 -93 C-62 -91 -53 -76 -55 -62 Q-53 -54 -41 -59 Q-32 -63 -36 -73",
  "M-34 -106 C-47 -95 -18 -92 -24 -72 C-30 -53 -13 -47 -2 -59 Q5 -67 -3 -76",
  "M12 -108 Q-4 -95 10 -85 C23 -78 37 -57 31 -44 Q24 -25 40 -15 C51 -8 44 2 33 5",
  "M54 -102 Q32 -98 45 -73 C50 -59 64 -79 73 -68 Q81 -58 66 -49 Q54 -37 70 -30",
  "M94 -80 C83 -68 99 -50 86 -42 Q75 -32 92 -22 Q103 -13 116 -28 Q127 -38 132 -25",
  "M125 -55 C115 -59 100 -47 109 -38",
  "M144 -19 Q126 -15 132 2 M142 20 Q121 18 119 6 Q116 -9 100 -3 Q88 2 91 17",
  "M110 42 Q103 29 114 24 M71 38 Q63 29 76 17 Q84 -2 66 -6 Q53 -5 58 9",
  "M38 37 C40 20 20 30 27 18 Q16 9 5 18 Q-4 29 -13 24",
  "M-42 59 Q-53 37 -30 32 Q-16 28 -20 44 M4 49 Q-6 44 4 34",
  "M-67 44 Q-65 24 -49 26 M-27 -36 C-12 -40 -21 -14 -33 -11 Q-52 -13 -60 -4",
];
const nodes = [
  [-135, -17],
  [-113, -48],
  [-87, -73],
  [-56, -92],
  [-22, -100],
  [14, -92],
  [51, -86],
  [85, -74],
  [112, -53],
  [134, -22],
  [131, 12],
  [107, 26],
  [76, 30],
  [44, 20],
  [12, 37],
  [-23, 44],
  [-52, 38],
  [-59, 13],
  [-79, 6],
  [-104, 21],
  [-125, 11],
  [-94, -22],
  [-62, -48],
  [-35, -68],
  [-3, -62],
  [33, -63],
  [70, -46],
  [100, -20],
  [65, -7],
  [17, -35],
  [-7, -6],
  [-38, -20],
  [-21, 15],
  [-115, -11],
  [40, -10],
  [6, 9],
  [97, 2],
  [-8, -35],
  [-76, -24],
  [45, 54],
  [81, 62],
  [100, 52],
  [43, 84],
  [54, 103],
];
const chains = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 0],
  [0, 33, 21, 1],
  [2, 21, 38, 18, 33, 20],
  [3, 22, 2],
  [4, 23, 22, 38, 31, 17, 32, 15],
  [4, 24, 5, 25, 6, 26, 7],
  [8, 26, 27, 9],
  [10, 27, 36, 11],
  [26, 28, 36, 12, 28, 13, 34, 29, 25, 26, 34],
  [23, 24, 37, 31, 22],
  [29, 37, 23],
  [29, 24, 25],
  [30, 31, 32, 35, 14],
  [32, 16],
  [30, 37],
  [29, 30, 35, 34, 30],
  [35, 13],
  [14, 39, 40, 41, 12],
  [11, 41],
  [13, 39, 42, 43],
  [16, 15, 14],
  [19, 33],
  [21, 22],
  [27, 28, 34],
];
type Point = [number, number];
const axons = new Map<number, { a: number; pts: Point[] }>(),
  key = (a: number, b: number) => Math.min(a, b) * 100 + Math.max(a, b);
for (const chain of chains)
  for (let j = 1; j < chain.length; j++) {
    const a = chain[j - 1],
      b = chain[j],
      id = key(a, b);
    if (axons.has(id)) continue;
    const [x, y] = nodes[a],
      [u, v] = nodes[b],
      bend = (rand(id) - 0.5) * 0.68;
    const px = (q: number): Point => [
      mix(x, u, q) + (v - y) * bend * S(q * Math.PI),
      mix(y, v, q) - (u - x) * bend * S(q * Math.PI),
    ];
    const pts = Array.from({ length: 19 }, (_, i) => px(i / 18));
    axons.set(id, { a, pts });
  }
const routes = [
  [20, 33, 21, 22, 23, 24, 29, 34, 26, 7, 8],
  [5, 25, 29, 30, 31, 17, 16, 15, 14],
  [2, 3, 4, 24, 37, 23, 22, 38, 18],
  [43, 42, 39, 13, 28, 27, 9, 10],
  [10, 27, 26, 25, 24, 37, 31, 38, 21, 1, 0],
  [18, 17, 32, 35, 13, 39, 40, 41, 11],
  [12, 28, 34, 30, 29, 25, 6, 7],
  [1, 2, 3, 22, 31, 30, 35, 14, 39],
];
/** Interpolate the same samples that form the visible axon, in either direction. */
function signal(path: number[], at: number): Point {
  const i = Math.min(path.length - 2, Math.floor(at));
  const a = path[i],
    b = path[i + 1],
    e = axons.get(key(a, b))!;
  const fp = (e.a === a ? at - i : 1 - (at - i)) * 18;
  const k = Math.max(0, Math.min(17, Math.floor(fp)));
  const [x, y] = e.pts[k],
    [u, v] = e.pts[k + 1];
  return [mix(x, u, fp - k), mix(y, v, fp - k)];
}

/** Rasterize static folds and hundreds of cells once, keeping this layer local to the mounted scene. */
function makeLayer() {
  const layer = document.createElement("canvas");
  layer.width = 640;
  layer.height = 480;
  const g = layer.getContext("2d");
  if (!g) throw new Error("Could not create the neural scene layer");
  g.setTransform(2, 0, 0, 2, 320, 240);
  g.lineCap = "round";
  g.lineJoin = "round";
  const { line, dot, path, shape, wash, glow } = brushes(g);
  shape(stem, wash(30, 75, "#474993", "#392e6d", "#272458"));
  path(stem, "#9776e5", 1.5);
  for (let k = 0; k < 4; k++) path("M" + (14 + 8 * k) + " 48 Q 36 58 " + (48 + k * 3) + " 104", "#d8baff57", 1.3);
  shape(cerebellum, wash(28, 60, "#332773", "#484b96", "#2c265b"));
  path(cerebellum, "#7b93ed", 2);
  for (let k = 0; k < 8; k++) {
    const a = 37 + 1.8 * k,
      b = 41 + 3.9 * k;
    path(
      "M" + a + " " + b + " Q " + (68 + k) + " " + (66 + 5.3 * k) + " " + (119 - 1.88 * k) + " " + (35 + 4.9 * k),
      "#a295e2b0",
      1.8,
    );
  }
  shape(cortex, wash(-111, 169, "#50428d", "#362765", "#262151", "#191844"));
  g.save();
  g.clip(new Path2D(cortex));
  glow(-86, -54, 112, "#7446be", 0.52);
  glow(78, -43, 120, "#2658a5", 0.7);
  glow(-38, 40, 80, "#a0499b", 0.5);
  for (let i = 0; i < folds.length; i++) {
    const d = folds[i];
    path(d, "#161c4d66", 10);
    g.save();
    g.translate(0, -2.4);
    path(d, "#c7a6ff49", 3.4);
    g.restore();
    path(d, "#201a4a", 2.4);
  }
  for (let j = 0; j < 600; j++) {
    const x = rand(j + 70) * 300 - 150,
      y = rand(j * 7.1) * 170 - 111;
    dot(x, y, rand(j * 4.2) * 0.8 + 0.2, "#ccbaff63");
  }
  g.restore();
  path(cortex, "#8c76df72", 7);
  path(cortex, wash(-110, 154, "#dbc7ff", "#91caff", "#b081f4"), 1.9);
  g.globalCompositeOperation = "screen";
  for (const [id, e] of axons) {
    const c = e.pts[8][0] < 0 ? "#b990ff" : "#77c9ff";
    line(c + "93", 0.66 + rand(id) * 0.8, ...e.pts.flat());
    const [x, y] = e.pts[8],
      b = rand(id + 1) * TAU;
    line(c + "68", 0.8, x, y, x + 5 * C(b), y + 6 * S(b), x + 11 * C(b + 0.3), y + 10 * S(b + 0.3));
  }
  nodes.forEach(([x, y], i) => {
    const r = 1.45 + rand(i * 9) * 1.25;
    dot(x, y, r + 3, "#9898ff28");
    dot(x, y, r + 0.6, "#99aafe92");
    dot(x, y, r * 0.69, "#e0dafa");
  });

  return layer;
}
function sparks(g: CanvasRenderingContext2D, t: number, state: MotionState) {
  const { line, glow, gleam, dot } = brushes(g);
  g.globalCompositeOperation = "screen";
  const palette = ["#50eaff", "#ff9ece", "#b8a1ff", "#ffc273"];
  for (let j = 0; j < (state === "tools" ? 8 : 6); j++) {
    const path = routes[j],
      max = path.length - 1,
      period = 3.25 + rand(j + 32) * 1.75;
    const q = fract(t / period + 0.164 * j + 0.099) * 1.25;
    if (q >= 1) continue;
    const d = q * max,
      alpha = ramp(q * 9) * ramp((1 - q) * 8),
      color = palette[j % palette.length];
    for (let k = 0; k < 12; k++) {
      const u = d - k * 0.116;
      if (u < 0.01) continue;
      const a = signal(path, u),
        b = signal(path, Math.max(0, u - 0.116));
      g.globalAlpha = alpha * (1 - k / 12);
      line(color, 3.1 - k * 0.19, ...a, ...b);
    }
    g.globalAlpha = alpha;
    const [x, y] = signal(path, d),
      [u, v] = nodes[path[Math.floor(d)]],
      f = fract(d);
    glow(x, y, 21, color, 0.68);
    glow(x, y, 8, color, 0.89);
    dot(x, y, 2.2, "#fefffc");
    const hit = (1 - f) ** 1.45;
    glow(u, v, 14 + hit * 16, color, 0.79 * hit);
    gleam(u, v, 3 + hit * 4, color);
    dot(u, v, 1.9 + hit, "#fffcf7");
    if (f < 0.84) {
      for (let b = 0; b < 3; b++) {
        const theta = (b * TAU) / 3 + Math.floor(d) * 0.67,
          sz = 4 + f * 14;
        g.globalAlpha = alpha * (1 - f) * 0.85;
        line(
          color,
          1,
          u + sz * 0.45 * C(theta),
          v + sz * 0.45 * S(theta),
          u + sz * C(theta + 0.15),
          v + sz * S(theta + 0.15),
        );
      }
    }
    g.globalAlpha = 1;
  }
  g.globalCompositeOperation = "source-over";
}

/** Build a neural scene. Resting keeps the outline and suspends all signal trails. */
export function createPainter(): Painter {
  const layer = makeLayer();
  return (g, W, H, t, state) => {
    const { box, wash, glow, gleam, dot, group, line } = brushes(g);
    const rest = state === "rest";
    box(0, 0, W, H, wash(0, H, "#0b0e22", "#141331", "#0d0e22"));
    const x = W / 2,
      y = H * 0.469;
    glow(x - 68, y, H * 0.75, "#472989", 0.52);
    glow(x + 70, y, H * 0.67, "#234e91", 0.36);
    const scale = Math.min(H / 286, W / 358);
    for (let j = 0; j < 130; j++) {
      const u = rand(j * 3 + 80) * W + 5 * S(t * 0.22 + j),
        v = rand(j + 11) * H + 7 * S(t * 0.45 + j * 5);
      if (Math.abs(u - x) < 122 * scale && Math.abs(v - y) < 84 * scale) continue;
      g.globalAlpha = 0.44 + 0.29 * S(t * 0.92 + j);
      if (j % 14 === 0) gleam(u, v, 2.3, "#b4c8ff");
      else dot(u, v, 0.35 + rand(j) * 1.15, "#9f9eda");
    }
    g.globalAlpha = 1;
    // Let signals arrive along curved paths from both edges. Use the same
    // position for the trail and its head, even when tool activity changes.
    const room = (W - 286 * scale) / 2;
    for (let k = 0; k < 2; k++) {
      group(k ? W : 0, H * 0.5, 1, 0, () => {
        if (k) g.scale(-1, 1);
        const color = k ? "#53e4fd" : "#be9aff";
        for (let i = 0; i < 7; i++) {
          const offset = i - 3;
          const start = offset * H * 0.17 + 12 * S(i + k);
          const end = offset * 16 * scale;
          const span = room + 27 * scale;
          const bend = 8 * S(i * 3.8 + k);
          // Use the curve’s actual control points so the stationary junction
          // and each pulse stay on the drawn path at any viewport width.
          const point = (f: number): Point => [
            span * f,
            mix(start, end, ramp(f)) + 3 * bend * f * (1 - f),
          ];
          g.beginPath();
          g.moveTo(0, start);
          g.bezierCurveTo(span / 3, start + bend, 2 * span / 3, end + bend, span, end);
          g.lineWidth = 1.2;
          g.strokeStyle = color + (rest ? "1d" : "38");
          g.stroke();
          const junction = 0.26 + 0.37 * rand(i + k * 9);
          const [a, b] = point(junction);
          dot(a, b, 4, color + "2a");
          dot(a, b, 1.7, color + "af");
          if (rest || (i % 2 && state !== "tools")) continue;
          const f = fract(t * (0.24 + 0.12 * rand(i + k * 9)) + i * 0.21 + k * 0.41);
          const [px, py] = point(f);
          const pulse = S(f * Math.PI);
          const hue = state === "tools" && i % 2 ? "#ffbf7e" : color;
          glow(a, b, 18, hue, clamp(1 - 9 * Math.abs(junction - f)) * 0.75);
          for (let n = 0; n < 5; n++) {
            const tail = Math.max(0, f - n * 0.032);
            g.globalAlpha = (1 - n / 5) * pulse;
            line(hue, 1.8, ...point(tail), ...point(Math.max(0, tail - 0.032)));
          }
          g.globalAlpha = pulse;
          glow(px, py, 13, hue, 0.88);
          dot(px, py, 1.8, "#fcffff");
          g.globalAlpha = 1;
        }
      });
    }
    group(x, H * 0.91, scale, 0, () => {
      g.save();
      g.scale(1, 0.096);
      glow(0, 0, 126, rest ? "#5d5474" : "#685de5", 0.56);
      g.restore();
      for (let i = 0; i < 3; i++) {
        g.beginPath();
        g.ellipse(0, 0, 58 + i * 22, 4 + i * 3, 0, 0, TAU);
        g.lineWidth = 0.8;
        g.strokeStyle = "#aea2ff4c";
        g.stroke();
      }
    });
    group(
      x,
      y + (rest ? 6 : 4 * S(t * 1.35)),
      scale * (rest ? 0.97 : 1 + 0.007 * S(0.97 * t)),
      rest ? -0.035 : 0.012 * S(t * 0.64),
      () => {
        if (rest) g.globalAlpha = 0.67;
        g.drawImage(layer, -160, -120, 320, 240);
        if (!rest) sparks(g, t, state);
      },
    );
  };
}
