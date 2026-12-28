/** Read only the built-in catalog or one addressed guide through the authenticated agent bridge. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";
import * as z from "zod/v4";

// Keep discovery cheap. The service holds the descriptions and full guidance.
// A catalog test checks that these schema choices match the service exactly.
export const engineeringGuideSchema = z.strictObject({
  skill: z.enum(["code-design", "review", "documentation", "architecture", "observability",
    "testing", "security", "performance", "formatting", "typescript-javascript", "python", "rust", "go", "java", "csharp", "game-3d",
    "3d-organic-modeling", "3d-hard-surface", "3d-environment", "3d-materials", "3d-lighting", "3d-animation",
    "3d-game-integration", "3d-performance", "3d-visual-review"]).optional(),
});

/** Never follow a redirect with the agent credential or relay an untrusted error body. */
export async function engineeringGuideToolResult({ skill }, options) {
  try {
    const response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/engineering/skill", options.base), {
      method: "POST", redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ skill }),
      signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    if (response.ok) return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
    const payload = await response.json().catch(() => undefined);
    const code = typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)
      ? payload.code : `ENGINEERING_GUIDE_HTTP_${response.status}`;
    return { isError: true, content: [{ type: "text", text: code }] };
  } catch {
    return { isError: true, content: [{ type: "text", text: "ENGINEERING_GUIDE_READ_FAILED" }] };
  }
}
