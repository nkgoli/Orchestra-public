/** Star courier. The little fox travels across a layered landscape drawn on a single pixel grid. */
import { brushes, TAU, fract, rand, clamp, type Painter } from "./brushes.js";
const S = Math.sin,
  C = Math.cos;
const foxHead = [
  "  kk         kk  ",
  "  kok       kok  ",
  "  krrk kkk krrk  ",
  "  kporooooorppk  ",
  "  kpooroooooppk  ",
  " krooooooyoooork ",
  " krooooooyooyook ",
  "krooyoookoooookok",
  "kroooowwkwoowwkwk",
  "kroooowwkwwwwwkwk",
  " koropwwwwwwkwppk",
  "  krwwwwwwwwwwwk ",
  "   kkrwwwwwwwkk  ",
  "     kkkkkkkk    ",
];
const foxTail = [
  " kkk         ",
  "kwwwkk       ",
  "kwwoook      ",
  "kwwoyookk    ",
  " kwyoorrrokk ",
  "  kroooooookk",
  "   kkroooorrk",
  "     kkkkkkk ",
];
const foxCoat = [
  "    kkkkkkkk    ",
  "  kkooroowwokk  ",
  " kooorroowwwook ",
  "kooorroorwwworrk",
  "krooorrrwwworrk ",
  " krrooorrrrork  ",
  "   kkkkkkkkkk   ",
];
const foxInk: Readonly<Record<string, string>> = {
  k: "#291934",
  r: "#c64827",
  p: "#ff9680",
  o: "#ff8838",
  y: "#ffc669",
  w: "#fff4ce",
};

/** Reuse one low-resolution surface per scene so the character stays crisp at any panel width. */
export function createPainter(): Painter {
  const surface = document.createElement("canvas");
  const g = surface.getContext("2d");
  if (!g) throw new Error("Could not create the courier scene layer");
  const { box, group, wash, glow, dot } = brushes(g);
  function sprite(img: string[], x: number, y: number, blink = false) {
    x = Math.round(x);
    y = Math.round(y);
    img.forEach((row, j) => {
      for (let i = 0; i < row.length; i++) {
        const c = row[i];
        if (c === " ") continue;
        box(
          x + i,
          y + j,
          1,
          1,
          blink && c === "k" && (i === 8 || i === 14) && (j === 7 || j === 9) ? (j === 7 ? foxInk.o : foxInk.w) : foxInk[c],
        );
      }
    });
  }
  function drawFox(x: number, y: number, t: number, lift: number, rest: boolean) {
    const beat = t * 11,
      blink = rest || S(t * 2.85) > 0.992;
    const hop = rest ? 0 : Math.floor(Math.abs(S(beat)) * 1.88);
    group(Math.round(x), Math.round(y), 1, 0, () => {
      const chest = -5 - hop + (rest ? 2 : 0);
      const k = foxInk.k;
      sprite(foxTail, -18, chest - 5 + Math.round(2 * S(t * 5)) + (rest ? 1 : 0));
      for (const side of [-1, 1]) {
        for (const foot of [-1, 1]) {
          const stride = side * foot * S(beat);
          const px = Math.round(foot * (rest ? 4 : 5) + stride * 2 + foot * lift * 1.8);
          const py = rest ? -2 : Math.round(-3 - Math.max(0, -stride) * 1.55 - lift);
          box(px - 2, py - 3, 4, 6, k);
          box(px - 1, py - 3, 2, 4, side === 1 ? foxInk.o : foxInk.r);
          box(px - 1, py + 1, 4, 2, k);
        }
      }
      sprite(foxCoat, -8, chest - 4);
      box(-8, chest - 6, 7, 7, "#281935", 1);
      box(-7, chest - 5, 5, 5, "#995033");
      box(-7, chest - 5, 5, 2, "#f3af54");
      box(-6, chest - 5, 3, 1, "#ffedaf");
      box(-5, chest - 3, 1, 2, "#ffcc66");
      for (let j = 0; j < 16; j++) {
        const yy = chest - 7 + Math.round(S(j * 0.53 - t * 9) * (j / 10)) + (rest ? Math.floor(j * 0.35) : 0);
        box(-j, yy, 1, 4, "#9a1532");
        box(-j, yy, 1, 2, "#ff4560");
      }
      sprite(foxHead, -4, chest - 17, blink);
      box(-1, chest - 5, 11, 3, "#930f36");
      box(0, chest - 5, 10, 2, "#ff3b50");
      box(-3, chest - 5, 4, 4, "#ff425a");
    });
  }

  return (parent, width, height, t, state) => {
    const W = Math.round((width * 118) / height),
      H = 118,
      rest = state === "rest";
    if (surface.width !== W || surface.height !== H) {
      surface.width = W;
      surface.height = H;
    }

    const fox = Math.round(W * 0.4),
      floor = 97,
      period = 185,
      distance = rest ? 76 : t * 34 - 14;
    const sky = ["#131642", "#343781", "#666fbc", "#ca91cf", "#ffb78f"];
    box(0, 0, W, H, wash(0, 88, ...sky));
    function star(x: number, y: number, k: number, c: string) {
      x = Math.round(x);
      y = Math.round(y);
      box(x - k, y, 2 * k + 1, 1, c);
      box(x, y - k, 1, 2 * k + 1, c);
    }
    for (let i = 0; i < 84; i++) {
      const u = rand(711 + i) * W,
        v = rand(6.5 * i) * 56;
      star(u, v, S(1.7 * t + i) > 0.84 ? 1 : 0, i % 4 ? "#ffe7cd" : "#d8dbff86");
    }
    const moon = Math.round(W * 0.733),
      my = 32;
    glow(moon, my, 44, "#ffccaa", 0.4);
    for (let j = -19; j <= 19; j++) {
      const r = Math.floor(Math.sqrt(19 ** 2 - j * j));
      box(moon - r, my + j, 2 * r + 1, 1, j < 6 ? "#fff1bd" : "#ffdaa8");
    }
    for (const [a, b, r] of [
      [-10, -4, 3],
      [4, 11, 2],
      [-3, -12, 2],
      [13, 3, 1],
      [-9, 2, 1],
    ])
      box(moon + a, my + b, 2 * r, r, "#f8cfa6");
    for (let i = 0; i < 4; i++) {
      const u = fract(t * 0.081 + 0.25 * i) * 4;
      if (u > 1) continue;
      let a = (0.16 + rand(i + 19) * 0.72) * W - 38 * u,
        b = 3 + rand(i * 33 + 18) * 19 + 19 * u;
      g.globalAlpha = S(u * Math.PI);
      for (let k = 0; k < 13; k++) box(Math.round(a + k * 2), Math.round(b - k), 3, 1, k < 5 ? "#ffe0bb" : "#ffe0bb65");
      star(a, b, 1, "#fff3ae");
      g.globalAlpha = 1;
    }
    for (let i = 0; i < 12; i++) {
      const x = Math.floor(fract((i * 85 - distance * 0.052) / (W + 90)) * (W + 90) - 50),
        y = 16 + Math.floor(rand(i * 3) * 43);
      const c = "#efabe39e";
      box(x, y, 34, 2, c);
      box(x + 8, y - 2, 16, 2, c);
      box(x + 12, y - 4, 7, 2, c);
      box(x + 34, y + 2, 12, 1, c);
      box(x - 5, y + 4, 14, 1, c);
    }
    for (let l = 0; l < 3; l++) {
      const tint = ["#725398", "#453c7d", "#2c295b"][l];
      const d = Math.floor(distance * (0.077 + l * 0.096));
      for (let x = 0; x < W; x++) {
        const v = x + d + l * 348,
          teeth = 1 - Math.abs(fract((v + l * 22) / 87) - 0.5) * 2;
        const y = Math.floor(67 + l * 12 - teeth * (22 - 3 * l) - 5 * S(v * 0.126) - 2 * S(v * 0.25));
        box(x, y, 1, H - y, tint);
        if (l === 0 && teeth > 0.72) box(x, y, 1, Math.floor(25 * (teeth - 0.72) + 1), "#e2aedac7");
      }
    }
    function pine(x: number, base: number, h: number, c: string) {
      box(x - 1, base - h, 2, h, c);
      for (let j = 0; j < h - 3; j++) {
        const w = Math.floor(j * 0.23 - (j % 5) * 0.38);
        if (w >= 0) box(x - w, base - h + j, w * 2 + 1, 1, c);
      }
    }
    for (let l = 0; l < 2; l++) {
      for (let j = -3; j < W / 8 + 7; j++) {
        const d = Math.floor(distance * (0.32 + l * 0.21));
        const x = j * 8 - (((d % 8) + 8) % 8),
          h = 7 + Math.floor(rand(j + Math.floor(d / 8) + l * 903) * 24);
        pine(x, 96 + l * 9, h, l ? "#1b1c43" : "#292655");
      }
    }
    // Move the platforms and stars in the same world coordinates as the jump arc.
    const base = fox - Math.round(distance),
      gap = Math.round(distance / period);
    const r = distance - gap * period;
    for (let i = gap - 4; i <= gap + 4; i++) {
      const x = base + i * period + 9;
      if (x + period < 0 || x > W) continue;
      const len = period - 18;
      box(x, floor, len, H - floor, "#17162f");
      for (let j = 0; j < len - 4; j += 5) {
        const h = 3 + Math.floor(rand(i * 18 + j) * 10);
        box(x + j, floor + 3, 4, h, "#372052");
        box(x + j + 1, floor + 4, 2, Math.round(h * 0.45), "#613367");
      }
      box(x, floor, len, 5, "#763772");
      box(x, floor, len, 3, "#d85687");
      box(x, floor, len, 1, "#ffb08a");
      for (let j = 1; j < len - 4; j += 3) {
        const h = Math.floor(rand(i * 23 + j) * 4);
        box(x + j, floor - h, 1, h + 1, "#ff996b");
        if (rand(j * 3 + i) > 0.85) {
          box(x + j, floor - h - 2, 1, h + 2, "#f26382");
          star(x + j, floor - h - 3, 1, "#ffe693");
        }
      }
    }
    const lift = rest ? 0 : Math.max(0, 1 - (r / 31) ** 2),
      y = floor - 1 - Math.round(23 * lift);
    if (!lift) box(fox - 9, floor - 1, 20, 1, "#2818369c");
    if (!rest) {
      for (let i = 0; i < 7; i++) {
        const f = fract(t * 1.3 + i * 0.1428);
        const x = fox - 6 - Math.floor(f * 32),
          v = Math.round(y - 1 - f * 6 + 2 * S(i));
        g.globalAlpha = 0.72 * (1 - f);
        box(x, v, 2, 1, "#fff5c8");
        g.globalAlpha = 1;
      }
      for (let j = gap - 1; j <= gap + 2; j++) {
        const sx = base + j * period + 7,
          sy = 57 + Math.round(S(t * 4 + j) * 2),
          d = fox - sx + 7;
        if (sx < -30 || sx > W + 15) continue;
        if (d < 0) {
          glow(sx, sy, 12, "#ffb555", 0.69);
          star(sx, sy, 5, "#ffac3e");
          box(sx - 2, sy - 2, 5, 5, "#ffdd51");
          star(sx, sy, 3, "#fff4b3");
          dot(sx, sy, 1.5, "#fffdef");
          star(sx + 6, sy - 5, 1, "#ffe2ab");
        } else if (d < 24) {
          const u = d / 24;
          for (let k = 0; k < 8; k++) {
            const a = (k * TAU) / 8 + 0.3,
              R = 10 + 14 * u;
            g.globalAlpha = clamp(1 - u);
            star(sx + C(a) * R, sy + S(a) * R + 8 * u * u, 1, k % 2 ? "#ffd16d" : "#fffdd0");
          }
          g.globalAlpha = 1;
        }
      }
    }
    drawFox(fox, y, t, lift, rest);
    if (rest) {
      const x = fox + 16;
      box(x - 1, y - 42, 17, 14, "#372649", 3);
      box(x, y - 43, 15, 14, "#fff5df", 3);
      box(x + 2, y - 31, 4, 4, "#fff5df");
      box(x + 5, y - 40, 5, 1, "#39275e");
      box(x + 9, y - 39, 2, 3, "#39275e");
      box(x + 7, y - 37, 2, 3, "#39275e");
      box(x + 7, y - 33, 2, 2, "#39275e");
    }
    parent.imageSmoothingEnabled = false;
    parent.drawImage(surface, 0, 0, width, height);
    parent.imageSmoothingEnabled = true;
  };
}
