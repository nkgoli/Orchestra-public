/** P10IMAGEGEN-01: one exact-model image request through the native credential adapter. */
import type { ProviderAdapterAuthority, ProviderAdapterLauncherPort, ProviderCredentialBinding } from "./native-provider-adapter-launcher.js";
import { readProviderHttpBody } from "./provider-http-body.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";

/** The default largest image; ADR-327: the person sets it (generatedImageMegabytes) and the request timeout (imageGenerationSeconds). */
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

export interface GeneratedImage {
  readonly bytes: Buffer;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly extension: ".png" | ".jpg" | ".webp";
}

/** Reject malformed or oversized provider bytes before any project file is touched. */
export function decodeOpenRouterImage(value: unknown, maxImageBytes: number = MAX_IMAGE_BYTES): GeneratedImage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("IMAGE_RESPONSE_INVALID");
  const data = (value as Record<string, unknown>)["data"];
  if (!Array.isArray(data) || data.length !== 1 || typeof data[0] !== "object" || data[0] === null) throw new Error("IMAGE_RESPONSE_INVALID");
  const encoded = (data[0] as Record<string, unknown>)["b64_json"];
  if (typeof encoded !== "string" || encoded.length < 32 || encoded.length > Math.ceil(maxImageBytes * 4 / 3) + 8 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) throw new Error("IMAGE_RESPONSE_INVALID");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0 || bytes.length > maxImageBytes || bytes.toString("base64") !== encoded) throw new Error("IMAGE_RESPONSE_INVALID");
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  const webp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!png && !jpeg && !webp) throw new Error("IMAGE_FORMAT_UNSUPPORTED");
  // ADR-336: the image is saved as the type its bytes show, whatever type the provider declared.
  const mediaType = png ? "image/png" : jpeg ? "image/jpeg" : "image/webp";
  return { bytes, mediaType, extension: png ? ".png" : jpeg ? ".jpg" : ".webp" };
}

export class OpenRouterImageClient {
  constructor(private readonly launcher: ProviderAdapterLauncherPort, private readonly fetchImpl: typeof fetch = fetch,
    private readonly limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {}

  /** The adapter pins the human-selected model and keeps the account key outside the service and agent. */
  async generate(input: {
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
    readonly modelId: string;
    readonly prompt: string;
    readonly aspectRatio?: string;
  }): Promise<GeneratedImage> {
    const lease = await this.launcher.launch({ provider: "openrouter", purpose: "image", modelId: input.modelId,
      credential: input.credential, authority: input.authority });
    try {
      const body = JSON.stringify({ model: input.modelId, prompt: input.prompt,
        ...(input.aspectRatio === undefined ? {} : { aspect_ratio: input.aspectRatio }) });
      const response = await this.fetchImpl(`${lease.baseUrl}/images`, { method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${lease.routeToken}`, "Content-Type": "application/json", Accept: "application/json" },
        body, signal: AbortSignal.timeout(limitAmount(this.limits, "imageGenerationSeconds")) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`IMAGE_PROVIDER_HTTP_${response.status}`); }
      // Base64 adds a third, and the JSON around it is small: 9 MiB for a 6 MiB image.
      const maxImageBytes = limitAmount(this.limits, "generatedImageMegabytes");
      const raw = await readProviderHttpBody(response, Math.ceil(maxImageBytes * 4 / 3) + 1024 * 1024, "IMAGE_RESPONSE_TOO_LARGE");
      let value: unknown;
      try { value = JSON.parse(raw); } catch { throw new Error("IMAGE_RESPONSE_INVALID"); }
      return decodeOpenRouterImage(value, maxImageBytes);
    } finally { await lease.close().catch(() => undefined); }
  }
}
