/** Projection booth. The reels, light and projected flight share the same playback clock. */
import { brushes, TAU, fract, rand, type Painter } from "./brushes.js";
const S = Math.sin,
  C = Math.cos;
/** Draw the booth at the current phase. Waiting turns off the lamp and turns the cat toward the viewer. */
const paintCinema: Painter = (g, W, H, t, state) => {
  const { box, group, wash, glow, dot, line, ellipse, shape, polygon, path, tones } = brushes(g);
  function reel(x: number, y: number, turn: number) {
    group(x, y, 1, turn, () => {
      dot(0, 0, 37, "#181a24");
      dot(0, 0, 34.5, "#d3bc98");
      dot(0, 0, 32, "#928366");
      dot(0, 0, 30, "#dac5a1");
      for (let j = 0; j < 5; j++)
        group(20 * C((j * TAU) / 5), 20 * S((j * TAU) / 5), 1, 0, () => {
          dot(0, 0, 8.8, "#5f533e");
          dot(0.9, 0.1, 7.6, "#2c2730");
        });
      dot(0, 0, 9, "#594a46");
      dot(0, 0, 6, "#201e25");
      dot(0, 0, 3, "#dfbb74");
      line("#a57547", 2, 0, -11, 0, -28);
    });
  }
  function airplane(t: number, bob: number) {
    const red = "#da412d",
      deep = "#923323",
      ink = "#282833",
      cream = "#ffebb2";
    line(ink, 4, -11, 10, -2, 28, 15, 10);
    dot(-2, 28, 8, ink);
    dot(-2, 28, 4, "#acaca1");
    dot(-2, 28, 2, "#4f4751");
    shape("M-60 -6 Q-79 -33 -62 -33 Q-51 -32 -44 -12 Z", red);
    line(cream, 3, -65, -23, -55, -23);
    shape("M-59 -10 Q-31 -21 23 -19 Q50 -17 42 10 Q35 23 -7 15 L-59 1 Z", red);
    shape("M-59 -3 Q-6 13 43 1 Q39 23 -7 15 L-59 1Z", deep);
    shape("M-59 -6 L42 -5 L40 0 L-58 -3Z", cream);
    ellipse(-57, -6, 18, 4, "#f3573b");
    ellipse(-14, -17, 12, 5, ink);
    line("#d73326", 4, -19, -24, -34, -24 + 2 * bob, -45, -26 - 2 * bob);
    dot(-14, -24, 8, "#8a482b");
    dot(-10, -25, 4, cream);
    dot(-10, -25, 2, ink);
    line("#8a482b", 3, -22, -25, -15, -25);
    box(32, -18, 11, 32, "#43434a", 4);
    box(36, -17, 2, 30, "#999494", 1);
    dot(45, -2, 6, ink);
    dot(48, -2, 4, "#efb041");
    ellipse(52, -2, 4, 32, "#fffef9a1");
    ellipse(52, -2, 3, 26 + 5 * S(t * 23), "#fffdf57a");
    for (const j of [0, 23]) {
      line(ink, 2, j - 6, -28, j - 3, 9);
      line(ink, 2, j + 5, -28, j - 3, 9);
    }
    box(-16, -32, 53, 6, red, 3);
    box(-17, -31, 55, 3, "#ff8359", 2);
    box(-23, 5, 56, 7, deep, 4);
    box(-25, 5, 59, 4, red, 2);
  }
  function skyMovie(x: number, y: number, w: number, h: number, t: number) {
    const blue = ["#298eaa", "#7acac7", "#f8e7b1"];
    const cream = "#fff4d1",
      trim = "#aad1c8";
    g.save();
    g.beginPath();
    g.roundRect(x, y, w, h, 9);
    g.clip();
    box(x, y, w, h, wash(y, h, ...blue));
    glow(x + w * 0.74, y + h * 0.28, 81, "#ffeba5", 0.39);
    dot(x + w * 0.74, y + h * 0.28, 25, "#ffecaa");
    for (let j = 0; j < 12; j++) {
      const xx = x + fract(rand(j * 94 + 4) - t * (0.018 + rand(j) * 0.03)) * (w + 155) - 78;
      const yy = y + h * (0.15 + rand(j + 445) * 0.65);
      group(xx, yy, 0.41 + rand(j) * 0.75, 0, () => {
        const c = "#fffae5af";
        shape("M-49 4 Q-46 -9 -31 -7 C-26 -30 -2 -32 6 -10 C14 -17 32 -15 35 0 Q49 -4 54 4Z", c);
      });
    }
    for (let j = 0; j < 2; j++) {
      g.beginPath();
      g.moveTo(x, y + h);
      for (let a = 0; a <= w + 3; a += 3) {
        const u = (a + t * (10 + j * 9) + j * 136) * 0.04;
        g.lineTo(x + a, y + h * (0.81 + j * 0.06) + S(u) * 8 + S(0.35 * u + 2) * 11 + S(u * 1.83) * 3);
      }
      g.lineTo(x + w, y + h);
      g.fillStyle = j ? "#38798a" : "#549aa7";
      g.fill();
    }
    const xx = x + w * (0.5 + 0.09 * S(0.73 * t)),
      yy = y + h * (0.444 + 0.097 * S(1.7 * t) + 0.03 * S(t * 3)),
      z = Math.min(1.11, w / 222);
    for (let i = 0; i < 16; i++) {
      const q = fract(i / 16 + t * 0.49);
      g.globalAlpha = (1 - q) * 0.7;
      dot(xx - z * 58 - q * 126, yy - 5 - 21 * q * C(t * 1.63) + 8 * S(q * 4 + t), 1.6 + q * 7, "#fff8e6");
    }
    g.globalAlpha = 1;
    group(xx, yy, z, 0.18 * C(t * 1.7), () => airplane(t, S(t * 13)));
    for (let k = 0; k < 13; k++) {
      const r = 20 + rand(k) * 26;
      const u = x - 55 + fract(k / 13 - t * 0.086) * (w + 110);
      dot(u, y + h + 12 + S(k * 2.6) * 9, r, trim);
      dot(u - 5, y + h + 18 + S(k * 2.6) * 9, r, cream);
    }
    for (let i = 0; i < 65; i++) {
      dot(x + rand(i * 5) * w, y + fract(rand(i * 4) + t * 0.015) * h, 0.6 + rand(i + 3), "#fffad642");
    }
    g.restore();
  }

  const rest = state === "rest";
  box(0, 0, W, H, wash(0, H, "#171d26", "#293c3f", "#a06039"));
  for (let j = -1; j < W / 21; j++) {
    box(j * 21, 0, 2, H, "#111c2340");
    box(j * 21 + 2, 0, 1, H, "#d89a600d");
  }
  glow(W * 0.23, H * 0.29, 151, "#a36d42", 0.35);
  const sx = W * 0.38,
    sw = W - sx - 17,
    sh = H * 0.73,
    sy = H * 0.105;
  box(sx - 11, sy - 10, sw + 19, sh + 23, "#11131d55", 17);
  box(sx - 7, sy - 7, sw + 14, sh + 14, "#53493b", 12);
  box(sx - 6, sy - 6, sw + 12, sh + 12, "#c2ab89", 12);
  box(sx - 5, sy - 4, sw + 10, sh + 10, "#202630", 11);
  if (!rest) skyMovie(sx, sy, sw, sh, t);
  else {
    box(sx, sy, sw, sh, "#363a41", 8);
    group(sx + sw * 0.5, sy + sh * 0.5, 0.92, 0, () => {
      for (let j = 0; j < 3; j++) dot((j - 1) * 26, 0, 6, "#f4d9a3");
    });
  }
  const x = W * 0.181,
    z = Math.min(1.04, W / 617),
    desk = H * 0.805,
    cy = desk - 69 * z;
  group(x, cy, z, 0, () => {
    line("#110f19", 6, -53, -89, 49, -89);
    line("#333440", 4, -52, -64, 48, -65);
    for (const u of [-45, 37]) box(u - 4, -84, 10, 54, "#33383a", 2);
    reel(-45, -78, t * 2.1);
    reel(38, -78, t * 2.24 + 1.4);
    for (const u of [-42, 20]) box(u, 43, 16, 25, "#171c23", 3);
    box(-64, -34, 110, 90, "#172026", 10);
    box(-61, -35, 105, 84, "#5caaa1", 8);
    box(-61, -29, 105, 77, "#35746f", 7);
    box(-57, -24, 91, 64, "#205955", 5);
    box(-55, -22, 88, 60, "#327b74", 4);
    for (let i = 0; i < 6; i++) box(-45, -12 + i * 6, 32, 3, "#18383d", 2);
    dot(10, 14, 11, "#173c3e");
    dot(10, 14, 8, "#fbcb7d");
    line("#9d5740", 2, 10, 14, 13, 9);
    dot(11, -8, 4, rest ? "#f48c58" : "#dcff9b");
    box(32, -26, 26, 40, "#171d28", 3);
    box(47, -20, 26, 29, "#34383d", 2);
    box(59, -23, 6, 36, "#ad8852", 2);
    box(67, -26, 9, 41, "#29242b", 3);
    ellipse(76, -5, 4, 16, rest ? "#4e5f62" : "#fff9bf");
    box(-76, 58, 122, 11, "#211b23", 4);
    box(-72, 59, 114, 4, "#745243", 1);
  });
  if (!rest) {
    const l = x + z * 76,
      k = cy - 5 * z;
    const light = tones(g.createLinearGradient(l, k, W, k), ["#ffeeba90", "#ffffc457", "#fffac80f"]);
    polygon(
      light,
      l,
      k - 13 * z,
      sx + 3,
      sy + 1,
      sx + sw,
      sy + 1,
      sx + sw,
      sy + sh - 2,
      sx - 1,
      sy + sh - 2,
      l,
      k + 13 * z,
    );
    glow(l, k, 38 + S(t * 5) * 2, "#ffdd82", 0.85);
    glow(l, k, 14, "#fffced", 0.87);
    for (let j = 0; j < 44; j++) {
      const u = fract(rand(j) + t * (0.055 + rand(j + 2) * 0.04)),
        v = fract(rand(j + 42) + t * 0.01 * S(j));
      dot(l + u * W * 0.37, k + (v - 0.54) * Math.min(202, 28 + u * 380), 0.49 + rand(j + 34) * 1.1, "#fff9d19e");
    }
  }
  box(0, desk, W * 0.351, H - desk, wash(desk, 50, "#633627", "#372633"));
  box(0, desk, W * 0.365, 6, "#bb7950", 2);
  box(0, desk + 6, W * 0.357, 8, "#4e2b28", 2);
  for (let i = 0; i < 4; i++) box(i * W * 0.087, desk + 14, 1, H - desk, "#2e1c2944");
  box(0, H - 13, W, 13, "#171824");
  box(0, H - 17, W, 5, "#392937");
  // The projectionist blinks and tracks the plane. The reels, sky and desk stay on separate planes.
  group(W * 0.102, H - 10, Math.min(1.06, W / 455), 0, () => {
    const fur = "#1e1b2b",
      blinking = !rest && S(2.65 * t) > 0.992,
      tilt = rest ? -0.08 : 0.04 * S(t * 1.6);
    ellipse(0, 2, 53, 6, "#00000033");
    g.beginPath();
    g.moveTo(13, -13);
    g.bezierCurveTo(52, -3, 66, -7, 55 + 9 * S(t * 2), -32);
    g.strokeStyle = fur;
    g.lineWidth = 13;
    g.stroke();
    dot(55 + 9 * S(t * 2), -32, 6.5, "#efc096");
    ellipse(0, -21, 29, 25, fur);
    ellipse(6, -16, 16, 17, "#fddeb0");
    ellipse(-12, -3, 10, 5, "#ffd6a0");
    ellipse(22, -3, 10, 5, "#ffd6a0");
    group(0, -48, 1, tilt, () => {
      for (let d of [-1, 1]) {
        polygon(fur, d * 29, -1, d * 26, -36, d * 5, -20);
        polygon("#b8615f", d * 24, -16, d * 23, -28, d * 13, -19);
      }
      ellipse(0, -1, 31, 26, fur);
      const dx = rest ? 0 : 5;
      for (let d of [-1, 1]) {
        const ex = dx + d * 12;
        ellipse(ex, -2, 7, blinking ? 0.8 : 8, "#ffcb64");
        if (!blinking) {
          ellipse(ex + dx * 0.49, -2.6 + 1.2 * S(t * 1.7), 3, 6, fur);
          dot(ex + dx * 0.49 + 1.8, -6, 1.8, "#fffce6");
        }
        for (const j of [0, 1]) line("#f1dcadab", 1, d * 21, 8 + j * 3, d * 38, 5 + j * 9);
      }
      polygon("#f9a18d", dx - 3, 6, dx + 3, 6, dx, 9);
      path("M-33 -3 C-38 -49 32 -51 33 -2", "#281c26", 6);
      path("M-32 -2 C-35 -47 30 -48 33 -1", "#ffad54", 3);
      for (let d of [-1, 1]) {
        box(d * 31 - 6, -10, 12, 23, "#412030", 5);
        box(d * 33 - 5, -10, 10, 20, "#e9723f", 4);
        box(d * 35 - 2, -8, 4, 14, "#ffb15f", 3);
      }
    });
  });
};

/** This scene needs no retained surfaces between frames. */
export function createPainter(): Painter {
  return paintCinema;
}
