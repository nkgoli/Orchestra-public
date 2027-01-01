/** Summit lift. Only a change of project stage or phase moves the gondola up the cable. */
import { brushes, fract, mix, rand, type Painter } from "./brushes.js";
import type { MotionState } from "./playback.js";

type Kit = ReturnType<typeof brushes>;
const ink = "#1d2b42", snow = "#fffdf4", gold = "#ffbd3e", red = "#ed503e";
const { sin, cos } = Math;

function mountain({ polygon }: Kit, far: boolean) {
  polygon(far ? "#a2c9da" : "#659cb4",
    -224, 280, -154, 130, -90, 81, -49, 39, -32, 36, 0, 0, 38, 52, 51, 47, 124, 126, 220, 226, 220, 300, -224, 300);
  polygon(far ? "#80afc8" : "#416f95",
    0, 0, 38, 52, 51, 47, 124, 126, 220, 226, -24, 249, 21, 142, 6, 123, 21, 91, -3, 49, 11, 38);
  polygon("#fffcf1", -78, 70, -49, 39, -32, 36, 0, 0, 38, 52, 51, 47, 80, 79, 51, 63, 48, 74,
    23, 63, 15, 69, -10, 40, -23, 61, -34, 52);
  polygon("#cee5f0", 0, 0, 38, 52, 51, 47, 80, 79, 51, 63, 48, 74, 23, 63, 15, 69, -2, 45, 10, 37);
}

function lodge({ box, line, polygon, glow }: Kit, time: number) {
  box(-38, -55, 76, 57, "#994b40", 3);
  box(-30, -47, 60, 34, ink, 4);
  for (const x of [-24, 3]) {
    box(x, -41, 21, 22, gold, 2);
    glow(x + 10, -30, 27, "#ffdb75", 0.48);
    line("#754235", 2, x + 10, -41, x + 10, -19);
    line("#754235", 2, x, -31, x + 21, -31);
  }
  polygon(ink, -50, -55, 0, -96, 50, -55);
  line(snow, 9, -49, -55, 0, -96, 49, -55);
  line(ink, 3, 0, -96, 0, -137);
  polygon(red, 0, -136, 31, -128 + sin(time * 5) * 4, 0, -117);
}

/** Keep the wheels parallel to the cable while the cabin sways around the hanger. */
function gondola(kit: Kit, time: number, state: MotionState, slope: number) {
  const { group, box, dot, ellipse, polygon, line, glow } = kit;
  const working = state !== "rest";
  const roll = working ? 0.032 * sin(time * 1.8) : 0;
  group(0, 0, 1, Math.atan(slope), () => {
    box(-17, -5, 34, 10, ink, 5);
    for (const x of [-10, 10]) dot(x, 0, 3, "#b3c6d6");
  });
  group(0, 0, 1, roll, () => {
    line(ink, 5, 1, 0, -13, 14, -13, 23, 0, 31);
    box(-48, 26, 96, 83, "#982d30", 18);
    box(-47, 25, 94, 79, red, 17);
    box(-43, 32, 86, 46, ink, 12);
    box(-40, 35, 80, 40, "#a0e5ed", 10);
    polygon("#dcf6f5", -20, 35, -11, 35, -32, 75, -40, 75);
    line(ink, 3, -26, 34, -26, 76);
    group(3, 69, 0.9, working ? 0.073 * sin(time * 3) : 0, () => {
      ellipse(0, -7, 21, 23, ink);
      for (const side of [-1, 1]) {
        ellipse(side * 7, -7, 10, 12, snow);
        ellipse(side * 7, -8, 2.2, !working || cos(time * 1.6 + 2) > 0.995 ? 0.55 : 2.8, ink);
        ellipse(side * 12, -3, 3.4, 1.9, "#ffac99");
      }
      polygon("#ed9123", -5, -4, 0, -7, 5, -4, 0, 0);
      ellipse(0, -25, 20, 12, gold);
      dot(2, -39, 5, snow);
      box(-22, -26, 44, 9, gold, 5);
      box(-20, -24, 40, 2, "#fff0b7", 1);
      for (let x = -16; x <= 16; x += 5) line("#bf752e", 1, x, -22, x, -19);
      const wave = working && fract(time / 6) < 0.4 ? sin(time * 10) * sin(Math.PI * fract(time / 6) / 0.4) : 0;
      group(17, 4, 1, working ? 0.72 + wave * 0.49 : 1.46, () => ellipse(0, -13, 6, 15, ink));
    });
    box(-45, 75, 90, 21, red, 5);
    box(-46, 74, 92, 5, ink, 2);
    for (let j = -2; j <= 2; j++) {
      const bar = 7 - 2 * Math.abs(j);
      line(snow, 3, j * 5, 90 - bar, j * 5, 90 + bar);
    }
    box(-50, 22, 100, 8, ink, 4);
    box(-47, 19, 94, 6, snow, 4);
    for (const x of [-34, 34]) {
      box(x - 5, 86, 10, 4, "#ffcd70", 2);
      if (state === "tools") glow(x, 88, 16, "#ffea9a", 0.7 + 0.22 * sin(time * 4));
    }
  });
}

/** Build the tree silhouettes once per scene, reusing them at every depth and size. */
export function createPainter(): Painter {
  const fir = new Path2D("M0 -100L16 -55L10 -58L20 -34L13 -36L25 -7L0 -12L-25 -7L-13 -36L-20 -34L-10 -58L-16 -55Z");
  const frost = new Path2D("M0 -100L10 -72L2 -78L-10 -70ZM-5 -58L0 -67L12 -50L3 -54L-13 -47Z");
  return (g, w, h, time, state, position) => {
    const kit = brushes(g);
    const { box, dot, ellipse, glow, group, line, polygon, wash } = kit;
    box(0, 0, w, h, wash(0, 218, "#78bfd8", "#bde4ed", "#ffedce"));
    const sun = w * (0.76 - position * 0.26);
    glow(sun, 57, 81, "#fff2be", 0.82);
    dot(sun, 57, 29, "#ffdc79");
    for (let i = 0; i < 8; i++) {
      const x = fract(i * 0.618 + (time * 3 - position * 92) / (w + 150)) * (w + 150) - 75;
      group(x, 20 + rand(i + 8) * 77, 0.5 + 0.5 * rand(i), 0, () => {
        box(-43, 0, 98, 9, "#f6ffff", 6);
        dot(-13, -1, 12, "#f6ffff");
        dot(3, -5, 14, "#f6ffff");
        dot(20, 1, 8, "#f6ffff");
      });
    }

    // The ridges and the two tree lines shift at different rates between stops.
    for (const far of [true, false]) {
      const span = far ? 162 : 214, offset = position * (far ? 97 : 180) + (far ? 47 : 0);
      for (let i = -1; i * span - offset < w + 215; i++) {
        const peak = rand(i + (far ? 7 : 19));
        group(i * span - offset, (far ? 57 : 91) + peak * 58, 0.9 + rand(i + 3) * 0.24, 0, () => mountain(kit, far));
      }
    }
    const bank = (x: number) => h - 57 + 14 * sin((x + 286 * position) * 0.011) - 19 * x / w;
    g.beginPath();
    g.moveTo(0, h);
    for (let x = 0; x < w + 8; x += 8) g.lineTo(x, bank(x));
    g.lineTo(w, h);
    g.fillStyle = "#e3f3fa";
    g.fill();
    function forest(near: boolean) {
      const step = near ? 42 : 24, offset = position * (near ? 530 : 286);
      for (let i = Math.floor(offset / step); i * step - offset < w + step; i++) {
        const x = i * step - offset;
        const size = near ? 0.4 + rand(i + 81) * 0.64 : 0.22 + rand(i + 47) * 0.49;
        group(x, near ? h + 9 : bank(x) + 6, size, 0, () => {
          line("#354559", 5, 0, 0, 0, -18);
          g.fillStyle = near ? "#164857" : "#347584";
          g.fill(fir);
          g.fillStyle = "#f4fcff";
          g.fill(frost);
        });
      }
    }
    forest(false);
    const cabin = w * (0.853 + Math.max(0, 0.9 - position) * 0.72);
    if (cabin < w + 55) group(cabin, bank(cabin) + 3, 0.83, 0, () => lodge(kit, time));

    const start = w * 0.165, end = w * 0.755, slope = -72 / (end - start);
    const wire = (x: number) => 113 + (x - start) * slope;
    line(ink, 2.4, 0, wire(0), w, wire(w));
    for (const at of [0.055, 0.965]) {
      const x = at * w, y = wire(x);
      polygon("#415669", x - 2, y, x + 2, y, x + 7, h, x - 7, h);
      group(x, y, 1, Math.atan(slope), () => {
        box(-14, -4, 28, 8, ink, 3);
        for (const k of [-9, 0, 9]) dot(k, 0, 2.6, "#91aaba");
      });
    }
    for (const stop of [0, 0.2, 0.4, 0.6, 1]) {
      const x = mix(start, end, stop);
      dot(x, wire(x), 5.3, ink);
      dot(x, wire(x), 3, stop <= position ? gold : snow);
    }
    forest(true);
    for (let i = 0; i < 18; i++) ellipse(i * w / 17, h + 8 + 6 * sin(i * 0.7 + position * 4), w / 8, 21, "#f2fafc");

    const x = mix(start, end, position);
    group(x, wire(x), Math.min(1.08, w / 586), 0, () => gondola(kit, time, state, slope));
    for (let i = 0; i < 62; i++) {
      const u = fract(rand(i + 9) - (time * 6 + position * 192) / w);
      const v = fract(rand(i + 47) + time * (0.026 + 0.028 * rand(i + 31)));
      dot(u * w, v * h, 0.65 + rand(i + 117) * 1.65, "#ffffffbd");
    }
  };
}
