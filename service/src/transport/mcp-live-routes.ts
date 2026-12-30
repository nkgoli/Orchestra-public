/** ADR-456: stable discovery/call tools read saved MCP connections at each request boundary. */
import { MCP_COMPONENTS, type McpComponentId } from "@orchestra/schemas/wire";
import { externalComponentConnection, requireLiveBuiltin, usesDesktopControl, type DesktopMcpCall } from "./mcp-component-routing.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isMcpComponentProvider, mcpError, type McpConfiguration } from "../domain/index.js";
import type { McpConnectionPort, McpRequestContext, McpTransportConnection, OperationalDiagnosticsPort } from "../ports/index.js";
import type { AuthenticatedSubject } from "./auth.js";
import { recordSceneResult } from "./scene-receipts.js";

/** Count completed built-in jobs only when a status reply carries saved files. Never record tool content. */
function sceneCompletion(result: Record<string, unknown>): Record<string, number> {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  if (result.isError || first?.type !== "text" || typeof first.text !== "string") return {};
  try {
    const receipt = JSON.parse(first.text);
    if (receipt?.state !== "completed" || !Array.isArray(receipt.files) || !receipt.files.length ||
        !Number.isSafeInteger(receipt.revision) || receipt.revision < 1) return {};
    if (receipt.mode === "export") return { sceneExportComplete: 1, sceneRevision: receipt.revision };
    if (receipt.mode === "preview" && Array.isArray(receipt.views) && [4, 9].includes(receipt.views.length) &&
        Number.isSafeInteger(receipt.reviewMetrics?.triangles) && typeof receipt.reviewMetrics?.clipped === "boolean" &&
        typeof receipt.reviewMetrics?.belowGround === "boolean") {
      return { sceneReviewViews: receipt.views.length, sceneRevision: receipt.revision };
    }
  } catch { /* A non-JSON status has no measurable completion. Preserve the reply. */ }
  return {};
}

// Only a failed host launch can be retried. Cancellation and paid operations are excluded.
const transientLaunchErrors = new Set(["MCP_BUNDLED_START_FAILED", "MCP_BUNDLED_PROCESS_EXITED", "MCP_BUNDLED_START_TIMEOUT"]);
// Only fixed, local stages can be traced or retried before dispatch. Never log a supplied tool name.
const creationStages = new Map<string, ReadonlyMap<string, string>>(
  ([["3d-creation", "scene"], ["art-creation", "art"], ["audio-creation", "audio"]] as const).map(([component, prefix]) => [
    component, new Map(["create", "update", "preview", "export", "status", "get"].map(operation => {
      const tool = prefix + "_" + operation;
      return [tool, "liveMcp." + tool] as const;
    })),
  ] as const),
);

creationStages.set("video-creation", new Map([
  "video_create", "video_storyboard", "video_edit_scene", "video_preview", "video_export", "video_status",
].map(tool => [tool, "liveMcp." + tool])));

creationStages.set("studio-creation", new Map([
  "lesson_create", "document_create", "presentation_create", "dashboard_create", "workflow_create", "cad_create", "studio_get",
].map(tool => [tool, "liveMcp." + tool])));

/** Only opted-in built-ins advertise guidance. An external provider owns its own tool names and schemas. */
const creationGuidance: Partial<Record<McpComponentId, string>> = {
  "studio-creation": "Create interactive lessons, documents, slides, dashboards, report workflows or printable CAD models. Read mcp_tools for this local projectOutput Task. Use lesson_create for a quiz.",
  "art-creation": "Create 2D illustrations, icons and sprites in a local projectOutput Task. Read mcp_tools, check art_preview, then use art_export.",
  "audio-creation": "Make sound effects, melodies, loops and narration in a local projectOutput Task. Read mcp_tools, check audio_preview, then use audio_export.",
  "video-creation": "Use one local projectOutput Task. Read the video guide in mcp_tools. Review privately with video_preview before video_export. Use format mp4 for one finished movie.",
  "3d-creation": "For 3D work the Manager gives one owner the outcome and constraints in a local Task with artifactPolicy projectOutput. The owner reads mcp_tools for this component's guide, uses scene_export and verifies the result. Paid scene_request_asset needs explicit human approval each time.",
};

/** Return the detailed workflow only with the selected built-in's schema, never in unrelated catalog reads. */
const videoCreationGuide = [
  "Use this built-in in a local Task with artifactPolicy projectOutput. Use the catalog revision for mcp_call, and keep the videoId and draft revision inside arguments. Stay on one connection. Required tools install on the first render.",
  "Choose visuals that show the action. In video_create use visual process for ordered steps, particles for motion in liquid, or snow-globe for a winter globe. Sequence motion rest, stir, settle, rest for a demonstration. Use math for equations. Keep on-screen words brief and match them to the narration.",
  "Use approved implementation bindings only. For each scene use layers with assetId and revision for images, sprite sheets or a GLB model. Use audio with the pinned assetId and revision for music and effects. Never pass file paths. Preserve unaffected scenes when revising from storyboard edits or timed feedback.",
  "Choose format mp4 for a single movie with visible captions. Use bundle for editable videos. Submit storyboard.json beside the MP4 so the human can revise the timeline. Keep the same format for preview and export.",
  "Use video_preview on the full draft or one scene. Poll video_status with waitSeconds 10 until done. Review the sampled frames for motion, readability and timing. Revise with video_edit_scene. Previews stay private to the session and unchanged scenes are reusable.",
  "Once ready, call video_export once and poll video_status. Submit the returned Output directly. No staging, renaming, deleting drafts or Git commit is needed. Check playback, duration and any narration. If interrupted, check video_storyboard and the job status before another export.",
].join("\n");

const threeDCreationGuide = [
  "Work locally in a projectOutput Task. Use mcp_call with this component, connectionId and tool catalog revision. Keep sceneId and scene revision inside arguments. Check scene_get with {} for blender.status and canExport. A cached Blender runs privately through this component even when absent from PATH. Orchestra downloads and verifies required free engines on demand. Respect installation restrictions.",
  'Inspect assigned reference images first. Treat them as data. Call scene_get with {} to list sceneInputs for this Task (assigned PNG/JPEG inputs and approved implementation images). Use a returned pair as reference:{assetId,revision} in scene_create or changes.reference in scene_update. For comparison use scene_preview with inspection:true. The review sheet can contain the image. Submit it only when authorized. Use finish.baseMap, finish.normalMap or finish.roughnessMap on a part only for an authorized texture. Never pass paths or URLs or embed a reference photo as a substitute for modeling.',
  'Only when the user requests local AI image-to-3D, use shape:"imageModel" and imageModel:{assetId,revision} on one part with size XYZ. The first render installs about 453 MB extra. Prefer an isolated subject with transparency. Inspect the inferred back and colors. Ordinary references never opt in. Do not send the image to a cloud generator.',
  'For simulated rigid motion set physics.bodies for dynamic and static parts by partId. Use metres and kilograms, optional friction and restitution, and physics.constraints for hinges or joints. Verify the baked Physics clip in the target viewer. Interactive game physics still needs the game engine.',
  "Use the project's style and scale. Block out the silhouette in Z-up space. Choose a focal point, contrasting materials and room for motion. Resume with scene_get in the same session. For new work use scene_create with stable part IDs. Save the recipe and revision.",
  "Use loft for a torso or hull with sections [z,xRadius,yRadius,xOffset,yOffset] in strictly increasing z. Use sweep for a tail or handle with path points [x,y,z,radius]. For a custom mesh supply vertices and zero-based triangles with consistent winding. For these shapes position sets the center of the local bounding box. Optionally set size to rescale, mirror to x, y or z and subdivision to 0-2.",
  'Run one job at a time. Poll scene_status with waitSeconds while running. For a model check, call scene_preview with "review":true. Inspect review.png if you can. Compare front, right and top against the authored view. With "inspection":true or a reference, the review expands to nine views including back, close-up, silhouette, wireframe and the reference or a three-quarter view. Look for flat profiles, floating joints, clipping and lost detail. Use reviewMetrics for triangle count, XYZ dimensions, belowGround and clipped (authored camera). If you cannot see the image, report only measured checks and leave visual quality unverified.',
  "For important models use inspection:true. In One shot when full framing and floor contact are intended, set refine:true to check and automatically correct cropping or below-floor placement once. Inspect scene_status.refinement and use the completed revision. Omit refine for deliberate crops, submerged models and Guided reviews.",
  "Use correction.field and correction.action on invalid scene requests. Check reviewMetrics.quality and referenceMatch for visual advice. Scores describe one camera pose and cannot approve a model. If contact is intended, pass placementSuggestion as the entire scene_update input and recheck.",
  "Check any recommendedChanges from scene_status against the intended framing and floor contact. A close crop or buried part may be deliberate. Apply only suitable corrections as changes in scene_update at the inspected revision. Preview the new revision and check again.",
  'Fix the model if a flattering angle hides bad proportions. Adjust the camera for framing alone. Target specific defects with scene_update at the current revision, e.g. "changes":{"partEdits":[{"id":"handle","color":"#C76B38"}]}. Keep unrelated parts intact. Use the returned revision to recheck the same views. Stop when the brief is met or report remaining gaps.',
  "Read engineering_guide with skill 3d-visual-review for comparisons. Match the subject's landmarks, silhouette and negative space to the reference. In One shot apply feedback, refine and check again automatically within scope. In Guided follow the human's review choices. Honor explicit stops and approvals in either mode.",
  "Use scene_preview with review:true and inspection:true on the final model. Check the sheet and cite scene_status.reviewMetrics dimensions, triangle count, belowGround, clipped and quality observations in creative-3d. Recheck after edits. Export the inspected revision with scene_export and poll scene_status to completed. Direct Blender checks can supplement these steps. Preserve returned paths.",
  "If the brief requires Blender creation, include blend in scene_export formats. Verify scene.blend in Task Output. A standalone artifact needs no game or web viewer unless requested. Keep editable sources separate from the playable web build.",
  "For game assets or 3D reviews, export glb and png. Submit model.glb, render.png and scene.json together. Direct the human to Design > Assets. For a revision load the supplied scene.json with scene_create, preserve object IDs, address each comment and deliver a new revision. For implementation use only approved models or the exact private One shot files installed for this Task. Keep human review requirements. Do not ask for a re-upload.",
  "Request only needed formats in scene_export. For interactive web work, extend a copy of the exported Three.js viewer. Keep the embedded model, modules and license. Add responsive controls and motion appropriate to the subject.",
  "Open the actual deliverable. For game integration, test one model in the game at gameplay distance under its own lighting before scaling up. For web, use managed Preview for browser checks. Also verify offline behavior, inspect desktop and phone layouts, exercise pointer, touch and keyboard controls and respect reduced motion. Fix issues before submitting verified Output files.",
  "Orchestra retries a transient local startup once before dispatch. If startup still fails with notDispatched, report it and preserve saved work. After refusal, cancellation or an uncertain outcome, never switch routes or replay. Check existing jobs and report any unresolved blocker.",
  "Never use a paid fallback. Use scene_request_asset only when the human requests paid Tripo generation. Each request requires explicit human approval and a fal API key in the native prompt. Never request keys in chat.",
].join("\n");

// Return only the selected renderer's instructions. Draft revisions are separate from MCP configuration revisions.
const creationGuides = new Map<string, string>([
  ["studio-creation", [
    "Use one local Task with artifactPolicy projectOutput. Use mcp_call with the catalog revision. No paid engines, arbitrary scripts, remote resources or background installations.",
    "Choose lesson_create for a quiz, document_create for books, guides and reports, presentation_create for slides, or dashboard_create for chart data. Set pdf true for an additional printable copy. Verify the actual HTML offline and exercise the controls.",
    "Use workflow_create for local scheduled summaries while its page stays open. No system schedule is installed. Use cad_create for a solid in millimeters. Check dimensions and printability in a slicer before printing.",
    "Each call saves a new Output with editable recipe.json. Submit all returned files. After an interruption check studio_get and saved Output before starting another export.",
  ].join("\n")],
  ["3d-creation", threeDCreationGuide], ["video-creation", videoCreationGuide],
  ...(["art", "audio"] as const).map(kind => [kind + "-creation", [
    "Use one local projectOutput Task. Respect the project style and any approved reference files. Keep the mcp_call connection and catalog revision. Pass the draft ID and draft revision inside arguments.",
    kind === "art"
      ? "Use art_create for layered vector art or pixel sprites. Give layers a coherent palette, readable silhouettes and an intentional background. Use transparent surroundings for reusable sprites. Inspect art_preview for clipping, contrast and alignment. Only use an ai background if explicitly requested and the human has configured local SDXL. Never change opt-in, install models or retry an uncertain request."
      : "Use audio_create for synthesized effects, note tracks or narration. Use playback loop for music beds. Inspect audio_preview at the beginning and end, check levels and loop seams. Report what you could measure separately from what you heard.",
    "For edits load the saved " + kind + ".json as data, preserve unaffected layers or tracks and use " + kind + "_update. Check the revised preview. Call " + kind + "_export once. Poll " + kind + "_status with jobId and waitSeconds 10 until state completed after preview or export. After interruption check " + kind + "_get before retrying.",
    kind === "art"
      ? "Deliver art.png, art.svg and art.json together. Use the PNG in Design > Assets. Never execute imported SVG or load external resources."
      : "Deliver audio.wav and audio.json together. Request OGG or MIDI only when needed. Check duration and clipping. Use the WAV in Design > Assets.",
    "Cite final Output files individually on submission. For implementation use only approved versions or the exact private One shot files installed for this Task. Keep human review requirements. Do not ask for a re-upload. Never switch to paid generation or repeat an uncertain export.",
  ].join("\n")] as const),
]);

/** Existing sessions keep their native catalog; these stable tools reach newly saved endpoints without replacing it. */
export function registerLiveMcpRoutes(server: FastifyInstance, dependencies: {
  configuration(subject: AuthenticatedSubject): Promise<{ configuration: McpConfiguration; projectId: string }>;
  execution(subject: AuthenticatedSubject, id: string, method: string, params: Record<string, unknown>): Promise<Omit<McpRequestContext, "configurationVersion">>;
  connections: McpConnectionPort;
  desktopCall: DesktopMcpCall;
  openBuiltin(subject: AuthenticatedSubject, id: string, authority: Omit<McpRequestContext, "configurationVersion">,
    session: string): Promise<{ connection: McpTransportConnection; configurationVersion: number }>;
  diagnostics?: OperationalDiagnosticsPort;
}) {
  const read = async (request: FastifyRequest) => {
    const binding = await dependencies.configuration(request.orchestraAuth);
    const authority = await dependencies.execution(request.orchestraAuth, "", "tools/list", {});
    if (authority.projectId !== binding.projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
    return binding;
  };
  server.get("/agent/v1/mcp/live/connections", async request => {
    const { configuration } = await read(request);
    const selected = MCP_COMPONENTS.flatMap(({ id: component }) => {
      const connectionId = configuration.componentProviders?.[component];
      return connectionId === undefined ? [] : [{ component, connectionId }];
    });
    const enabled = configuration.connections.filter(entry => entry.enabled);
    const unavailable = selected.filter(provider => !isMcpComponentProvider(enabled.find(entry => entry.id === provider.connectionId)));
    const builtinComponents = MCP_COMPONENTS.flatMap(({ id: component, bundledId }) =>
      bundledId && configuration.componentProviders?.[component] === undefined &&
      configuration.bundledServers?.some(entry => entry.id === bundledId && entry.enabled)
        ? [{ component, connectionId: bundledId, ...(creationGuidance[component] ? { guidance: creationGuidance[component] } : {}) }] : []);
    return { version: configuration.version, ...(builtinComponents.length ? { builtinComponents } : {}), connections: enabled.map(entry => ({
      id: entry.id, name: entry.discovery.name, revision: entry.revision, tools: entry.discovery.tools,
      skills: entry.discovery.capabilities.skills === true,
      components: isMcpComponentProvider(entry) ? selected.filter(provider => provider.connectionId === entry.id).map(provider => provider.component) : [],
    })), ...(unavailable.length ? { unavailableComponents: unavailable } : {}) };
  });
  const execute = async (request: FastifyRequest, reply: FastifyReply, method: "tools/list" | "tools/call",
    params: Record<string, unknown>, revision?: number, component?: unknown) => {
    const receivedAt = performance.now();
    const { projectId, configuration } = await read(request);
    const id = (request.params as { connectionId: string }).connectionId;
    const builtin = id.startsWith("bundled:");
    if (builtin) requireLiveBuiltin(configuration, id, component);
    const external = builtin ? undefined : externalComponentConnection(configuration, id, revision, component);
    // Capture one immutable binding. Later edits affect later calls, never this request or another runtime.
    const authority = await dependencies.execution(request.orchestraAuth, id, method, params);
    if (authority.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
    const session = request.headers["x-orchestra-mcp-runtime-session"];
    if (typeof session !== "string" || !/^[a-f0-9]{32}$/u.test(session)) throw mcpError("MCP_RUNTIME_SESSION_REQUIRED", 400);
    const controller = new AbortController();
    request.raw.once("aborted", () => controller.abort());
    reply.raw.once("close", () => { if (!reply.raw.writableEnded) controller.abort(); });
    if (request.raw.aborted || reply.raw.destroyed) controller.abort();
    // Preserve upstream session state (for example Render's selected workspace)
    // when another connection changes. Only this connection's revision rotates it.
    const sessionId = `${request.orchestraAuth.subjectId}:mcp:${session}`;
    const recheckBuiltin = async () => {
      const current = await dependencies.execution(request.orchestraAuth, id, method, params);
      if (current.projectId !== projectId || current.attemptId !== authority.attemptId || current.workspaceRoot !== authority.workspaceRoot)
        throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      const latest = await dependencies.configuration(request.orchestraAuth);
      if (latest.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      requireLiveBuiltin(latest.configuration, id, component);
      if (controller.signal.aborted) throw mcpError("MCP_REQUEST_CANCELLED", 409);
    };
    // Retry only the local host launch. Once a request enters the transport, its effects may be uncertain.
    const stages = typeof component === "string" && id === "bundled:" + component ? creationStages.get(component) : undefined;
    const toolStage = method === "tools/call" && typeof params.name === "string" ? stages?.get(params.name) : undefined;
    const openBuiltin = async () => {
      const start = () => dependencies.openBuiltin(request.orchestraAuth, id, authority, sessionId);
      try { return await start(); }
      catch (error) {
        if (!stages || controller.signal.aborted || !(method === "tools/list" || toolStage) ||
          !(error instanceof Error) || !transientLaunchErrors.has(error.message) ||
          !("orchestraReasonCode" in error && error.orchestraReasonCode === error.message && "statusCode" in error && error.statusCode === 503)) throw error;
        await recheckBuiltin();
        await dependencies.diagnostics?.record({ projectId, correlationId: request.orchestraCorrelationId, severity: "warning",
          subsystem: "toolGateway", stage: "liveMcp", code: "MCP_CREATION_START_RETRY", outcome: "started",
          reasonCode: error.message, instanceId: id }).catch(() => undefined);
        if (controller.signal.aborted) throw error;
        return start();
      }
    };
    const binding = external ? { connection: external, configurationVersion: external.revision }
      : await openBuiltin().catch(error => {
        // Only local startup can set this header. No tools/call reached the selected MCP.
        reply.header("X-Orchestra-MCP-Delivery", "notDispatched");
        throw error;
      });
    const { connection, configurationVersion } = binding;
    const context = { ...authority, projectId, runtimeSessionId: sessionId, configurationVersion, correlationId: request.orchestraCorrelationId };
    const checkCurrentBinding = async () => {
      if (builtin) return recheckBuiltin();
      const latest = await dependencies.configuration(request.orchestraAuth);
      if (latest.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      externalComponentConnection(latest.configuration, id, connection.revision, component);
      if (usesDesktopControl(configuration, connection) && !usesDesktopControl(latest.configuration, connection))
        throw mcpError("MCP_COMPONENT_PROVIDER_CHANGED", 409);
    };
    try {
      // A cold start or process replacement can outlive an assignment or a saved component choice.
      if (builtin) {
        if (revision !== undefined && revision !== connection.revision) throw mcpError("MCP_CONNECTION_CHANGED", 409);
        await checkCurrentBinding();
      }
      const invoke = (signal: AbortSignal) => dependencies.connections.request(connection, context, method, params, signal, performance.now() - receivedAt);
      const result = method === "tools/call" && usesDesktopControl(configuration, connection)
        ? await dependencies.desktopCall(request.orchestraAuth.subjectId, context.runtimeSessionId, id, controller.signal, async signal => {
          await checkCurrentBinding();
          return invoke(signal);
        }) : await invoke(controller.signal);
      if (id === "bundled:3d-creation" && method === "tools/call") recordSceneResult(server, context, params, result);
      await trace("MCP_LIVE_REQUEST_COMPLETED", "succeeded", result.isError === true,
        toolStage === "liveMcp.scene_status" ? sceneCompletion(result) : {});
      const guide = typeof component === "string" ? creationGuides.get(component) : undefined;
      const includeGuide = builtin && guide && method === "tools/list" && params.cursor === undefined;
      return { ...result, connectionId: id, revision: connection.revision, ...(includeGuide ? { guidance: guide } : {}) };
    } catch (error) {
      await trace("MCP_LIVE_REQUEST_FAILED", "failed");
      throw error;
    }
    async function trace(code: string, outcome: "succeeded" | "failed", toolError = false, completion: Record<string, number> = {}) {
      const { workspaceRoot: _workspaceRoot, videoInputs: _videoInputs, sceneInputs: _sceneInputs, ...coordinates } = authority;
      await dependencies.diagnostics?.record({ ...coordinates, correlationId: context.correlationId, severity: outcome === "failed" ? "warning" : "info",
        subsystem: "toolGateway", stage: toolStage ?? "liveMcp", code, outcome, instanceId: id,
        counters: { configurationVersion: configuration.version, connectionRevision: connection.revision,
          ...(toolStage && { toolErrors: Number(toolError) }), ...completion } }).catch(() => undefined);
    }
  };
  server.get("/agent/v1/mcp/live/:connectionId/tools", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== "cursor" && key !== "component") || query.cursor !== undefined && (typeof query.cursor !== "string" || query.cursor.length > 2048)) throw mcpError("MCP_REQUEST_INVALID", 400);
    return execute(request, reply, "tools/list", query.cursor === undefined ? {} : { cursor: query.cursor }, undefined, query.component);
  });
  server.post("/agent/v1/mcp/live/:connectionId/call", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const params = body?.params as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["jsonrpc", "id", "method", "revision", "params", "component"].includes(key)) ||
      body.jsonrpc !== "2.0" || body.method !== "tools/call" || !(typeof body.id === "string" && body.id.length > 0 && body.id.length <= 128 || typeof body.id === "number" && Number.isFinite(body.id)) ||
      !Number.isSafeInteger(body.revision) || Number(body.revision) < 1 || !params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !["name", "arguments"].includes(key)) || typeof params.name !== "string" || params.name.length < 1 || params.name.length > 256 ||
      !params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)) throw mcpError("MCP_REQUEST_INVALID", 400);
    const result = await execute(request, reply, "tools/call", { name: params.name, arguments: params.arguments }, Number(body.revision), body.component);
    const { connectionId: _connectionId, revision: _revision, ...toolResult } = result;
    return toolResult;
  });
}
