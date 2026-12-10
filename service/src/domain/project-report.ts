/** Report references are inert memory data; only the authorized read route resolves them. */
export function projectReportReference(content: string | undefined): {
  readonly kind: "projectReport"; readonly path: string; readonly title: string;
  readonly sha256: string; readonly byteLength: number; readonly summary?: string;
} | undefined {
  if (content === undefined || content.length > 2_048 || !content.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(content);
    if (value.kind !== "projectReport" || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
        value.path !== `Reports/${value.sha256}.md` || typeof value.title !== "string" ||
        value.title.length > 160 || !Number.isSafeInteger(value.byteLength) || value.byteLength < 1 ||
        value.byteLength > 262_144 || value.summary !== undefined &&
        (typeof value.summary !== "string" || value.summary.length > 400)) return undefined;
    return value;
  } catch { return undefined; }
}
