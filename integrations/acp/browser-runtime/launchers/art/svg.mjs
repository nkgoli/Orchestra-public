/** Turn a validated recipe into a self-contained passive SVG. No imported markup, CSS, fonts or external resources. */
import { SceneInputError } from "../three-d/scene.mjs";

const invalid = (key, hint) => { throw new SceneInputError(key, hint); };
const color = /^#[a-fA-F0-9]{6}$/u;
const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Parse numeric segments rather than trusting arbitrary attribute text or silently rendering
// only a valid prefix of a path. Absolute and relative commands have identical arity.
function parsePath(source, field) {
  const invalidPath = () => invalid(field, "must start with M or m, with complete SVG commands M L H V C S Q T Z and decimal coordinates within ±16384");
  if (!source) invalidPath();
  const arity = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, Z: 0 };
  const tokens = source.match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)|[^\s,]/gu);
  if (tokens?.[0]?.toUpperCase() !== "M") invalidPath();
  let size = 0, count = 0;
  for (const token of tokens) {
    const command = token.toUpperCase();
    if (Object.hasOwn(arity, command)) {
      if (size && (!count || count % size)) invalidPath();
      size = arity[command];
      count = 0;
    } else {
      if (!size || !Number.isFinite(+token) || Math.abs(+token) > 16384) invalidPath();
      count++;
    }
  }
  if (size && (!count || count % size)) invalidPath();
  return tokens.join(" ");
}

const allowed = {
  rect: ["width", "height", "radius"], ellipse: ["width", "height"], path: ["d"], polygon: ["points"],
  text: ["text", "fontSize", "font"], pixels: ["rows", "pixelSize"],
};
const paint = ["fill", "fillEnd", "stroke", "strokeWidth"];
const common = ["id", "shape", "opacity", "frame", "x", "y", "rotate"];

/** Check cross-field and expansion bounds before accepting a revision. Save generated IDs for future edits. */
export function normalizeArt(recipe) {
  const { width, height, frames = 1, columns = frames, background = "none", palette = [] } = recipe;
  if (!recipe.layers.length && !recipe.ai) invalid("layers", "needs a layer unless ai is requested");
  if (recipe.ai) {
    if (width !== 1024 || height !== 1024 || frames !== 1) invalid("ai", "needs one 1024 by 1024 frame");
    // A plain text request must never select an additional local embedding or file.
    if (/[\\/:]/u.test(recipe.ai.prompt.normalize("NFKC")))
      invalid("ai.prompt", "must be plain visual words without paths, links, colons or embedding commands");
  }
  const crop = recipe.crop ?? { width, height };
  if ((crop.x ?? 0) + crop.width > width || (crop.y ?? 0) + crop.height > height)
    invalid("crop", "must lie entirely within each original frame");
  const target = recipe.resize ?? crop;
  const sheetWidth = target.width * columns, sheetHeight = target.height * Math.ceil(frames / columns);
  if (columns > frames) invalid("columns", "cannot exceed frames");
  if (Math.max(sheetWidth, sheetHeight) > 4096 || sheetWidth * sheetHeight > 8_388_608)
    invalid("sheet", "must fit within 4096 pixels per axis and 8 megapixels total");
  if (background !== "none" && !color.test(background)) invalid("background", "must be #RRGGBB or none");
  let drawn = 0, pixels = 0;
  const ids = new Set();
  for (const layer of recipe.layers) {
    if (!layer.id) continue;
    if (ids.has(layer.id)) invalid("layers", "must have unique IDs");
    ids.add(layer.id);
  }
  const layers = recipe.layers.map((layer, index) => {
    const { shape, frame, fill = "#000000", rows } = layer;
    const field = "layers[" + index + "]";
    const keys = [...common, ...allowed[shape], ...(shape === "pixels" ? [] : paint)];
    if (Object.keys(layer).some(key => !keys.includes(key))) invalid(field, "for this shape allows only " + keys.join(", "));
    if (frame > frames) invalid(field + ".frame", "cannot exceed the number of frames");
    if (fill !== "none" && !color.test(fill) && !(/^[a-fA-F0-9]$/u.test(fill) && palette[parseInt(fill, 16)]))
      invalid(field + ".fill", "must be #RRGGBB, none or one hex digit indexing palette");
    if (fill === "none" && layer.fillEnd) invalid(field + ".fillEnd", "needs a solid start color");
    if (layer.strokeWidth && !layer.stroke) invalid(field + ".strokeWidth", "needs a stroke color");
    if ((shape === "rect" || shape === "ellipse") && (!layer.width || !layer.height)) invalid(field, "needs width and height");
    if (shape === "polygon" && !layer.points) invalid(field, "needs points");
    if (shape === "text" && !layer.text) invalid(field, "needs text");
    if (shape === "path") parsePath(layer.d, field + ".d");
    const copies = frame ? 1 : frames;
    drawn += copies;
    if (shape === "pixels") {
      if (!rows || rows.some(row => row.length !== rows[0].length || !/^[.0-9a-fA-F]+$/u.test(row) ||
          [...row].some(ch => ch !== "." && !palette[parseInt(ch, 16)])))
        invalid(field + ".rows", "needs equal-width rows of dots and hex digits indexing the supplied palette");
      pixels += rows.length * rows[0].length * copies;
    }
    if (drawn > 4096 || pixels > 131072) invalid("layers", "expanded sheet cannot exceed 4096 layers or 131072 pixel cells");
    if (layer.id) return layer;
    let n = index + 1;
    while (ids.has("layer-" + n)) n++;
    const id = "layer-" + n;
    ids.add(id);
    return { ...layer, id };
  });
  const art = { ...recipe, layers };
  if (Buffer.byteLength(JSON.stringify(art)) > 112 * 1024) invalid("recipe", "must fit 112 KiB for reopening and editing");
  return art;
}

function pixels(layer, palette) {
  const size = layer.pixelSize ?? 1;
  const paths = palette.map(() => []);
  layer.rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      let end = x + 1;
      while (end < row.length && row[end] === ch) end++;
      if (ch !== ".") paths[parseInt(ch, 16)].push("M" + x * size + " " + y * size + "h" + (end - x) * size +
        "v" + size + "H" + x * size + "Z");
      x = end;
    }
  });
  return paths.map((path, i) => path.length
    ? '<path shape-rendering="crispEdges" fill="' + palette[i] + '" d="' + path.join("") + '"/>' : "").join("");
}

function geometry(layer, palette) {
  const { width, height } = layer;
  switch (layer.shape) {
    case "rect": return '<rect width="' + width + '" height="' + height + '" rx="' + (layer.radius ?? 0) + '"/>';
    case "ellipse": return '<ellipse rx="' + width / 2 + '" ry="' + height / 2 + '"/>';
    case "polygon": return '<polygon points="' + layer.points.map(p => p.join(",")).join(" ") + '"/>';
    case "path": return '<path d="' + parsePath(layer.d, "path") + '"/>';
    case "text": return '<text font-family="' + (layer.font ?? "sans-serif") + '" font-size="' + (layer.fontSize ?? 24) +
      '">' + escape(layer.text) + '</text>';
    case "pixels": return pixels(layer, palette);
  }
}

// One sheet-sized, clipped color pass for both exports. Preserve alpha so transparent
// backgrounds remain compositable even when contrast or brightness changes.
function filterDefinition(filters, width, height) {
  const { brightness = 1, contrast = 1, saturation = 1 } = filters;
  const channels = ["R", "G", "B"].map(channel => "<feFunc" + channel + ' type="linear" slope="' +
    brightness * contrast + '" intercept="' + (1 - contrast) / 2 + '"/>');
  return '<filter id="adjust" filterUnits="userSpaceOnUse" x="0" y="0" width="' + width +
    '" height="' + height + '" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="' +
    saturation + '"/><feComponentTransfer>' + channels.join("") + "</feComponentTransfer></filter>";
}

/** Serialize a normalized recipe into a fixed-size, row-major sheet. Nested SVGs clip shared layers per frame. */
export function drawArt(recipe, backgroundImage) {
  if (recipe.ai && (!Buffer.isBuffer(backgroundImage) || backgroundImage.length > 5 * 1024 * 1024))
    invalid("ai", "needs a verified preview image");
  const image = recipe.ai ? backgroundImage.toString("base64") : "";
  const { title, width, height, background = "none", frames = 1, columns = frames, layers, palette } = recipe;
  const crop = recipe.crop ?? { width, height }, target = recipe.resize ?? crop;
  const viewBox = [crop.x ?? 0, crop.y ?? 0, crop.width, crop.height].join(" ");
  const w = target.width * columns, h = target.height * Math.ceil(frames / columns);
  const adjust = recipe.filters && Object.values(recipe.filters).some(value => value !== 1);
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">',
    "<title>" + escape(title) + "</title>", "<defs>"];
  const parts = layers.map((layer, index) => {
    let fill = layer.fill ?? "#000000";
    if (fill.length === 1) fill = palette[parseInt(fill, 16)];
    if (layer.fillEnd) {
      const id = "gradient-" + index;
      out.push('<linearGradient id="' + id + '" x2="0%" y2="100%"><stop stop-color="' + fill +
        '"/><stop offset="1" stop-color="' + layer.fillEnd + '"/></linearGradient>');
      fill = "url(#" + id + ")";
    }
    return '<g transform="translate(' + (layer.x ?? 0) + " " + (layer.y ?? 0) + ') rotate(' + (layer.rotate ?? 0) +
      ')" opacity="' + (layer.opacity ?? 1) + '" fill="' + fill + '" stroke="' + (layer.stroke ?? "none") +
      '" stroke-width="' + (layer.strokeWidth ?? 1) + '" stroke-linejoin="round" stroke-linecap="round">' +
      geometry(layer, palette) + "</g>";
  });
  if (adjust) out.push(filterDefinition(recipe.filters, w, h));
  out.push("</defs>");
  if (adjust) out.push('<g filter="url(#adjust)">');
  for (let n = 0; n < frames; n++) {
    out.push('<svg x="' + n % columns * target.width + '" y="' + Math.floor(n / columns) * target.height +
      '" width="' + target.width + '" height="' + target.height + '" viewBox="' + viewBox +
      '" preserveAspectRatio="none" overflow="hidden">');
    if (background !== "none") out.push('<rect width="' + width + '" height="' + height + '" fill="' + background + '"/>');
    if (image) out.push('<image width="1024" height="1024" href="data:image/png;base64,' + image + '"/>');
    layers.forEach((layer, i) => {
      if (!layer.frame || layer.frame === n + 1) out.push('<g id="f' + (n + 1) + '-' + layer.id + '">' + parts[i] + "</g>");
    });
    out.push("</svg>");
  }
  if (adjust) out.push("</g>");
  out.push("</svg>");
  const svg = out.join("\n");
  if (Buffer.byteLength(svg) - image.length > 4 * 1024 * 1024) invalid("sheet", "expanded SVG must fit 4 MiB");
  return { svg, width: w, height: h };
}
