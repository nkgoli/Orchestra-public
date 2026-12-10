/**
 * ADR-484: colour arithmetic for the design theme catalog. Reads the CSS colours upstream themes write (hex, rgb(), hsl() and
 * oklch()), converts them to the sRGB hex a design's tokens hold (clipping what falls outside sRGB), mixes in OKLab and measures
 * WCAG 2 contrast. Pure functions only; the generator reads and writes files.
 */

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const COMPONENT = new RegExp(`^(${NUMBER})(%|deg)?$`, "iu");

/** One colour in gamma-encoded sRGB, each channel from 0 to 1, with its alpha. */
function color(r, g, b, alpha = 1) {
  return { r: clip(r), g: clip(g), b: clip(b), alpha: clip(alpha) };
}

function clip(value) {
  return Math.min(1, Math.max(0, value));
}

/** A CSS colour function's components, space- or comma-separated, with an optional `/ alpha`. */
function components(text, name) {
  const inner = text.slice(name.length + 1, -1).trim();
  const [main, alphaText] = inner.includes("/") ? inner.split("/").map((part) => part.trim()) : [inner, undefined];
  const parts = main.split(/[\s,]+/u).filter((part) => part !== "");
  if (parts.length !== 3) throw new Error(`DESIGN_THEME_COLOR_INVALID: ${text}`);
  const read = (part) => {
    const match = COMPONENT.exec(part);
    if (match === null) throw new Error(`DESIGN_THEME_COLOR_INVALID: ${text}`);
    return { value: Number(match[1]), unit: match[2]?.toLowerCase() };
  };
  const alpha = alphaText === undefined ? 1 : (({ value, unit }) => unit === "%" ? value / 100 : value)(read(alphaText));
  return { values: parts.map(read), alpha };
}

/** Parses a CSS colour into sRGB; refuses named colours, other functions and malformed input. */
export function parseColor(text) {
  const value = String(text).trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/u.exec(value);
  if (hexMatch !== null) {
    const digits = hexMatch[1].length <= 4 ? [...hexMatch[1]].map((digit) => digit + digit).join("") : hexMatch[1];
    const channel = (index) => parseInt(digits.slice(index * 2, index * 2 + 2), 16) / 255;
    return color(channel(0), channel(1), channel(2), digits.length === 8 ? channel(3) : 1);
  }
  if (/^rgba?\(.*\)$/u.test(value)) {
    const { values, alpha } = components(value, value.startsWith("rgba") ? "rgba" : "rgb");
    const [r, g, b] = values.map(({ value: channel, unit }) => unit === "%" ? channel / 100 : channel / 255);
    return color(r, g, b, alpha);
  }
  if (/^hsla?\(.*\)$/u.test(value)) {
    const { values: [hue, saturation, lightness], alpha } = components(value, value.startsWith("hsla") ? "hsla" : "hsl");
    return color(...hslToRgb(hue.value, saturation.value / 100, lightness.value / 100), alpha);
  }
  if (/^oklch\(.*\)$/u.test(value)) {
    const { values: [lightness, chroma, hue], alpha } = components(value, "oklch");
    // CSS Color 4: lightness 100% is 1 and chroma 100% is 0.4.
    const L = lightness.unit === "%" ? lightness.value / 100 : lightness.value;
    const C = chroma.unit === "%" ? chroma.value * 0.004 : chroma.value;
    const h = hue.value * Math.PI / 180;
    return { ...fromOklab({ L, a: C * Math.cos(h), b: C * Math.sin(h) }), alpha: clip(alpha) };
  }
  throw new Error(`DESIGN_THEME_COLOR_INVALID: ${text}`);
}

function hslToRgb(hue, saturation, lightness) {
  const h = ((hue % 360) + 360) % 360;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  const [r, g, b] = h < 60 ? [chroma, x, 0] : h < 120 ? [x, chroma, 0] : h < 180 ? [0, chroma, x]
    : h < 240 ? [0, x, chroma] : h < 300 ? [x, 0, chroma] : [chroma, 0, x];
  return [r + m, g + m, b + m];
}

/** A colour as the lowercase #rrggbb a design token holds. */
export function hex({ r, g, b }) {
  return `#${[r, g, b].map((channel) => Math.round(clip(channel) * 255).toString(16).padStart(2, "0")).join("")}`;
}

/** sRGB transfer functions, as WCAG 2.2 and CSS Color 4 define them. */
function decode(channel) {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function encode(channel) {
  return channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
}

/** A colour in OKLab (Björn Ottosson's matrices). */
export function toOklab({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map(decode);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

/** An OKLab colour in sRGB, each channel clipped to the sRGB gamut. */
export function fromOklab({ L, a, b }) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return color(
    encode(clip(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    encode(clip(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    encode(clip(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)),
  );
}

/** A colour's OKLCH lightness, chroma and hue in degrees. */
export function toOklch(value) {
  const { L, a, b } = toOklab(value);
  const hue = Math.atan2(b, a) * 180 / Math.PI;
  return { L, C: Math.hypot(a, b), h: hue < 0 ? hue + 360 : hue };
}

/** The colour `amount` of the way from one colour to another, mixed in OKLab. */
export function mix(from, to, amount) {
  const [x, y] = [toOklab(from), toOklab(to)];
  return fromOklab({ L: x.L + (y.L - x.L) * amount, a: x.a + (y.a - x.a) * amount, b: x.b + (y.b - x.b) * amount });
}

/** How far apart two colours are in OKLab. */
export function distance(first, second) {
  const [x, y] = [toOklab(first), toOklab(second)];
  return Math.hypot(x.L - y.L, x.a - y.a, x.b - y.b);
}

/** WCAG 2 relative luminance of a #rrggbb colour. */
export function luminance(hexColor) {
  const { r, g, b } = parseColor(hexColor);
  return 0.2126 * decode(r) + 0.7152 * decode(g) + 0.0722 * decode(b);
}

/** WCAG 2 contrast ratio between two #rrggbb colours, from 1 to 21. */
export function contrast(first, second) {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}
