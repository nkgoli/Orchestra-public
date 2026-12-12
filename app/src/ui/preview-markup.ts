/** Image-space rectangles. Only this flattened, cropped canvas can be attached to chat. */
export type Tool = "Highlight" | "Redact" | "Crop";
export type Position = { x: number; y: number };
export type Rectangle = Position & { width: number; height: number };
export type Mark = Rectangle & { tool: Tool };

export function rectangle(a: Position, b: Position, tool: Tool): Mark {
  return {
    tool, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
  };
}

export function imageBounds(image: ImageBitmap, edits: readonly Mark[]): Rectangle {
  return edits.findLast((edit) => edit.tool === "Crop") ?? { x: 0, y: 0, width: image.width, height: image.height };
}

export function drawReview(canvas: HTMLCanvasElement, image: ImageBitmap, edits: readonly Mark[], drag?: Mark) {
  const bounds = imageBounds(image, edits);
  if (canvas.width !== bounds.width) canvas.width = bounds.width;
  if (canvas.height !== bounds.height) canvas.height = bounds.height;
  const context = canvas.getContext("2d");
  if (!context) return false;
  context.clearRect(0, 0, bounds.width, bounds.height);
  context.drawImage(image, -bounds.x, -bounds.y);
  const stroke = Math.max(2, Math.round(bounds.width / 260));
  for (const mark of drag ? [...edits, drag] : edits) {
    const { x, y, width, height, tool } = mark;
    if (tool === "Redact") {
      context.fillStyle = "#111216";
      context.fillRect(x - bounds.x, y - bounds.y, width, height);
    } else if (tool !== "Crop" || mark === drag) {
      context.strokeStyle = "#fff";
      context.lineWidth = stroke + 2;
      context.strokeRect(x - bounds.x, y - bounds.y, width, height);
      context.strokeStyle = tool === "Crop" ? "#185de0" : "#e12d43";
      context.lineWidth = stroke;
      context.strokeRect(x - bounds.x, y - bounds.y, width, height);
    }
  }
  return true;
}
