/**
 * ADR-498: strict reads of the service's element maps, so a malformed reply never reaches the picker. Each element keeps its exact shape:
 * a path of tags ending at its own tag, words on one line, and a box of whole pixels at least four wide and high.
 */
import type { DesignScreenElements, PointableElement, PreviewSnapshot } from "../core/pointing.js";

const STEP = "[a-z][a-z0-9-]{0,31}(?::nth-of-type\\([1-9][0-9]{0,3}\\))?";
const ELEMENT_PATH = new RegExp(`^${STEP}(?: > ${STEP}){0,63}$`, "u");
const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/u;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const PAGE_PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,199}$/u;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const MAX_ELEMENTS = 400;

/** One HTML screen's element map as the design route returns it. */
export function parseDesignScreenElements(value: unknown): DesignScreenElements {
  const item = record(value, ["name", "revision", "screenId", "width", "height", "elements"]);
  const { name, revision, screenId } = item;
  if (typeof name !== "string" || !NAME.test(name) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || typeof screenId !== "string" || !NAME.test(screenId)) throw new Error("POINTING_RESPONSE_INVALID");
  return { name, revision, screenId, width: side(item.width), height: side(item.height), elements: elements(item.elements) };
}

/** The running Preview page as the snapshot route returns it: its path, picture and elements. */
export function parsePreviewSnapshot(value: unknown): PreviewSnapshot {
  const item = record(value, ["path", "width", "height", "image", "elements"]);
  const { path, image } = item;
  if (typeof path !== "string" || !PAGE_PATH.test(path) || typeof image !== "string" || image.length === 0 || image.length > 64 * 1024 * 1024
    || !BASE64.test(image)) throw new Error("POINTING_RESPONSE_INVALID");
  return { path, width: side(item.width), height: side(item.height), image, elements: elements(item.elements) };
}

/** Every element in its exact shape, in page order, at most four hundred. */
function elements(value: unknown): readonly PointableElement[] {
  if (!Array.isArray(value) || value.length > MAX_ELEMENTS) throw new Error("POINTING_RESPONSE_INVALID");
  return value.map((entry): PointableElement => {
    const item = record(entry, ["path", "tag", "text", "label", "box"], ["path", "tag", "box"]);
    const { path, tag, text, label } = item;
    if (typeof path !== "string" || path.length > 400 || !ELEMENT_PATH.test(path) || typeof tag !== "string" || !ELEMENT_TAG.test(tag)
      || path.split(" > ").at(-1)!.replace(/:nth-of-type\(\d+\)$/u, "") !== tag || !words(text) || !words(label)) throw new Error("POINTING_RESPONSE_INVALID");
    const box = record(item.box, ["x", "y", "width", "height"]);
    const [x, y] = [coordinate(box.x), coordinate(box.y)];
    const [width, height] = [side(box.width), side(box.height)];
    if (width < 4 || height < 4) throw new Error("POINTING_RESPONSE_INVALID");
    return { path, tag, ...(text === undefined ? {} : { text: text as string }), ...(label === undefined ? {} : { label: label as string }),
      box: { x, y, width, height } };
  });
}

/** An object with only these keys and at least the required ones. */
function record(value: unknown, keys: readonly string[], required: readonly string[] = keys): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("POINTING_RESPONSE_INVALID");
  const item = value as Readonly<Record<string, unknown>>;
  if (Object.keys(item).some((key) => !keys.includes(key)) || required.some((key) => item[key] === undefined)) throw new Error("POINTING_RESPONSE_INVALID");
  return item;
}

/** Undefined, or words on one line of at most 120 characters. */
function words(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 120
    && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value) && value.trim() === value);
}

/** A whole pixel count from 1 to 8192. */
function side(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 8192) throw new Error("POINTING_RESPONSE_INVALID");
  return value;
}

/** A whole pixel position, which may start above or left of the picture. */
function coordinate(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < -4096 || value > 8192) throw new Error("POINTING_RESPONSE_INVALID");
  return value;
}
