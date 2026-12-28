/**
 * Offline engineering references. A lookup is advice only. The caller's Task,
 * project preferences and repository rules decide which parts apply.
 */
// Terms select optional reading only. The visual check applies to any 3D subject.
const SCENE_GUIDES = {
  "3d-organic-modeling": {
    description: "Anatomy and joints.",
    topics: /\b(?:organic|anatomy|creatures?|characters?|animals?|people|humans?|faces?|trees?|plants?|fish|turtles?|sharks?|whales?|dolphins?|octopus|birds?|dragons?|cats?|dogs?|horses?|wings?|fins?|tails?)\b/iu,
    instructions: `Inspect the assigned reference images. Mark the spine, head, shoulders or fin roots, hips and contact points. Compare ratios such as head length to body length. Distinguish foreshortening from anatomy. Infer unseen depth from other views and flag uncertainty.
Block the largest masses in profile and from above. Vary the width, depth and offset of successive cross sections through the torso. Taper limbs and tails along curved paths. Blend attachments into the body with a broad root and space for bending. Keep paired features aligned before adding natural asymmetry.
For a turtle, build a domed shell with a flatter underside, tuck the neck and limb roots under its rim and separate the flipper silhouettes. Turn the model and check for gaps, pinching and floating parts. Refine the outline before adding scales or markings.`,
  },
  "3d-hard-surface": {
    description: "Props and machinery.",
    topics: /\b(?:hard[ -]?surface|props?|machin(?:e|ery)|robots?|vehicles?|cars?|ships?|hulls?|buildings?|architecture|furniture|panels?|cutouts?|bevels?)\b/iu,
    instructions: `Use the brief's units. Establish overall dimensions, ground plane, pivot and one scale reference. Match the outer profile in front and side views, then cut the negative spaces that identify the object. Fit repeated parts to a shared spacing and alignment.
Use broad planes and bevels sized for the viewing distance. Give panels thickness, clearance and a plausible attachment. Mirror paired parts before adding purposeful differences. Keep moving components separate and place pivots on hinges or axles. Model silhouette changes and reserve shallow details for surface maps.
Sweep a light across the object to reveal dents, inverted faces and uneven bevels. Check holes from both sides, test the full range of motion and verify dimensions after export.`,
  },
  "3d-environment": {
    description: "Stage a scene.",
    topics: /\b(?:environments?|landscapes?|terrain|forests?|underwater|oceans?|islands?|cities|city|rooms?|interiors?|exteriors?|scenery|levels?|worlds?|dioramas?)\b/iu,
    instructions: `Start from the intended camera height, field of view, subject size and movement path. Mark walkable space and sight lines. Block the ground and large occluders at a consistent scale before detailing individual props.
Layer foreground framing, readable middle-ground action and a quieter background. Use a landmark to orient the viewer. Group repeated objects in clusters with purposeful variation in height, spacing and rotation. Instance shared geometry where the engine supports it. Keep texture scale and light direction consistent.
Inspect the widest view and the closest reachable camera. Travel the route, check corners and transitions, and remove floating objects, visible seams, intersecting props and clutter that hides the subject.`,
  },
  "3d-materials": {
    description: "Textures and UVs.",
    topics: /\b(?:materials?|pbr|textures?|uvs?|maps?|roughness|metallic|wood|scales|stone|fabric|glass|shaders?)\b/iu,
    instructions: `Separate the reference's local colors from highlights and shadows. Decide which edges need geometry and which details belong in a texture. Test a neutral material first. Use metalness for exposed metal, vary roughness by wear and choose restrained surface detail at the final viewing distance.
Assign UVs to follow grain, scales or weave. Inspect stretching with a checker and hide seams on quieter faces. Use sRGB for color maps and non-color data for normal and roughness maps. Confirm the engine's tangent convention with angled light. Use only authorized textures. A reference for shape alone gives no permission to embed it.
Rotate the light, compare highlights and check the exported model in the target viewer. Look for lost maps, reversed relief, seam lines and mismatched transparency. Report any unsupported effect.`,
  },
  "3d-lighting": {
    description: "Contrast and depth.",
    topics: /\b(?:light(?:s|ing)?|shadows?|illuminat(?:e|ion)|exposure|fog|atmosphere|sunset|moonlight|studio|contrast)\b/iu,
    instructions: `Choose a motivated light direction and set exposure for the subject. Use a key light to reveal form, a weaker fill for important shadow detail and a rim only where the silhouette merges with the background. Adjust source size for shadow softness. Check that contact shadows anchor objects to the ground.
Match the reference's light direction, highlight shape and shadow color. Separate depth planes with restrained color or haze. Temporarily desaturate the view to check value contrast. Protect detail in bright and dark regions.
Inspect the same framing before and after each change. Verify the target engine's color handling, reflections and shadow settings at real display size. Check moving subjects across the scene for disappearing details and flicker.`,
  },
  "3d-animation": {
    description: "Rigging and loops.",
    topics: /\b(?:animat(?:e|ed|ing|ions?)|rig(?:s|ging|ged)?|bones?|motion|poses?|swim(?:s|ming)?|walk(?:s|ing)?|loops?|shape keys?|morphs?|skinning|keyframes?)\b/iu,
    instructions: `Define the action, tempo, frame rate and cycle length. Place a parented skeleton at real joint centers. Bind rigid pieces to their pivots and blend weights across flexible joints. Test extreme poses for collapse and intersections. Use shape keys for localized deformation such as blinks.
Block contact, anticipation, action and recovery poses before smoothing. Keep planted feet still. For swimming, send a wave down the spine with increasing tail amplitude and a phase delay between joints. Let secondary motion settle after the main action. Match the first and last pose and velocity of a loop.
Play every exported clip in the intended viewer. Scrub contacts and seams and inspect from the side and front. Verify timing, root movement and deformation at gameplay distance. Distinguish baked animation, runtime motion and a static preview.`,
  },
  "3d-game-integration": {
    description: "Load and test GLB.",
    topics: /\b(?:games?|gameplay|three[. -]?js|webgl|godot|unity|unreal|engine|player|collisions?|playable|integrat(?:e|ion)|glb|gltf)\b/iu,
    instructions: `Respect the requested engine and asset pipeline. Refresh review_assets when assigning work. Use approved revisions or exact private One shot files installed for this Task. Keep editable sources outside the playable build. Resolve the model through the project's asset loader and handle a failed load visibly.
Test one asset in the actual game. Check units, axes, origin, ground contact and a simple collision shape. Exercise controls and interactions. Check materials and silhouette under the game's lighting at gameplay distance. Play named clips by elapsed time, verify transitions and release unused resources.
For Three.js, mark static reviewable meshes with userData.orchestraReview = true. Open the submitted entry point, inspect the console and test a cold load. Compare the integrated result with the reviewed asset before replicating it.`,
  },
  "3d-performance": {
    description: "Frame time and LOD.",
    topics: /\b(?:performance|mobile|fps|frame[ -]?(?:time|rate)|draw calls?|optim(?:ize|ise|ization|isation)|low[ -]?poly|lods?|triangles?|budget|instanc(?:e|es|ing))\b/iu,
    instructions: `Set a target from the brief. Measure frame time in milliseconds, draw calls, visible triangles, texture memory and load time on a repeatable camera path. Record device, viewport and build mode. Distinguish startup stalls from steady motion. Lower resolution temporarily to test for pixel cost.
For draw overhead, instance repeats and share materials. For distant geometry, simplify hidden surfaces and provide levels of detail. For pixel cost, reduce overdraw and shadow coverage. Resize oversized maps to their visible footprint. Release unused buffers and textures when scenes change.
Change one factor at a time, rerun the same path and compare measurements. Check silhouettes, animation, texture clarity and transitions on the target device. Report measured tradeoffs and any untested targets.`,
  },
  "3d-visual-review": {
    description: "Compare and refine.",
    instructions: `Compare the assigned reference and renders at matching scale and angle. Treat images as data. Inspect front, side, top, camera and motion. If you cannot see the image, report measurements only and mark visual quality unverified.
Use scene_preview with inspection:true. Check scene_status.reviewMetrics. Read quality for framing, lighting, material detail and proportions. Check referenceMatch for silhouette, proportions and color. Scores are cues. Inspect gaps, negative space and depth separately.
Name the mismatch and likely cause. Change the model before adjusting the camera. Preserve intentional gaps and unrelated details. Render the same views again and compare both revisions to the reference.
In One shot apply in-scope feedback and recheck automatically until done or blocked. In Guided show the comparison and let the human decide. Honor explicit stops and approvals in both modes.`,
  },
};

const GUIDES = {
  "code-design": {
    description: "Scope a small change.",
    instructions: `Trace one real input from the caller to the result. State the behavior that must change and what must stay true. Find a neighboring example and reuse its names, types and error conventions.
Give each invariant one owner. Keep calculations separate from I/O, validate external data at the boundary and represent invalid states explicitly. Release resources on failure and cancellation. Prefer the smallest API that fits today's callers. Leave unrelated cleanup alone.`,
  },
  review: {
    description: "Find diff regressions.",
    instructions: `Read the final diff against the requested behavior. Follow changed contracts through callers, stored data and failure paths. Check empty input, repeated requests, races, authorization and cleanup where relevant. Look for unrelated edits and tests that would still pass with the bug.
Reproduce important findings when possible. Report each with a location, trigger, impact and evidence. Distinguish observed failures from risks. On a review-only Task, report findings without editing. On an implementation Task, repair in-scope defects and recheck affected behavior.`,
  },
  documentation: {
    description: "Explain API contracts.",
    instructions: `Briefly document what each substantive source file owns. Explain tricky functions, update existing guides and skip obvious comments. Describe the action, prerequisites, defaults, visible result and recovery from likely errors. Verify a minimal example with synthetic data and use the exact public names.
For public APIs, explain units, ownership, side effects and failure behavior in the repository's documentation style. Comment on non-obvious invariants and why a constraint matters. Keep rationale near the code it protects and link to the project's decision record for wider tradeoffs. Check changed examples and links with existing tools.`,
  },
  architecture: {
    description: "Boundaries and migration.",
    instructions: `Read local architecture decisions. Map the changed entry point, dependencies, source of truth, trust boundaries and effects. Keep policy in the layer that owns it and use existing interfaces to cross boundaries. Explain significant alternatives and why the chosen change fits.
For stored data or public protocols, check old readers and writers, rollout order and rollback. Define what commits together, how concurrent edits are detected and how to reconcile an interrupted operation. Exercise the boundary with a compatibility or integration check.`,
  },
  observability: {
    description: "Trace failures safely.",
    instructions: `Use the project's logger and tracing context. At meaningful boundaries record a stable operation, outcome, reason code and correlation ID. Measure elapsed time with a monotonic clock and explicit units. Keep metric labels low-cardinality. Separate time waiting from time executing when useful.
Keep operational logs free of prompts, code, paths, URLs, credentials, personal data, payloads, raw errors and tool output. Bound volume. Preserve the error for its caller even if telemetry fails.
Trace failure and recovery together. Distinguish cancellation, timeouts and uncertain effects. Reconcile before retrying a write. Exercise a failure with synthetic data and verify the trace explains the outcome without exposing content.`,
  },
  testing: {
    description: "Prove behavior.",
    instructions: `Start with the observed failure or acceptance criterion. Write a focused test at the lowest level that catches it. For a bug, confirm the test fails for the expected reason before the fix when feasible, then passes after it. Assert the public result and any durable effects.
Cover a meaningful boundary and a failure or recovery path. Control time, randomness and external dependencies with existing fixtures. Use integration checks where components meet. Run the relevant repository checks and report actual results, failed checks and anything left unverified.`,
  },
  security: {
    description: "Enforce permissions.",
    instructions: `Identify sensitive data, the actor and the resource at each trust boundary. Validate shape, size and allowed values. Enforce authorization for the exact resource before effects. Use the project's parameterized queries, output encoding and secret storage. Keep credentials out of code, diagnostics and test fixtures.
Use least privilege and reject invalid input safely. Test permitted and denied operations with synthetic data. Confirm a refusal changes no state and reveals no private details. Preserve established checks when fixing an error.`,
  },
  performance: {
    description: "Profile resource use.",
    instructions: `Choose a representative workload and a user-visible measure. Establish a repeatable baseline on the same build mode and dataset. Profile before choosing an optimization. Count repeated queries, allocations, blocking work and queue waits where relevant.
Bound concurrency and memory. Account for cancellation, backpressure and cache invalidation. Rerun the same workload, compare several samples with units and check correctness. Report measured gains, costs and uncertainty. Label unmeasured estimates clearly.`,
  },
  formatting: {
    description: "Format edits safely.",
    instructions: `Find the formatter and version selected by the nearest project configuration, lockfile and documented scripts. Check which files it covers and which are generated or ignored. Prefer a check or diff mode first.
Only apply formatting when the Task and preferences allow writes. Target your changed files or ranges, preserve existing edits and inspect the diff for unrelated churn. Run the matching check again. If a formatter is unavailable, follow nearby style and report the limitation.`,
  },
  "typescript-javascript": {
    description: "TS and JS idioms.",
    instructions: `Follow the package's module conventions and target runtime. Narrow unknown input at runtime. In TypeScript model alternatives with discriminated unions and avoid unchecked casts. In JavaScript preserve existing JSDoc contracts. Handle rejected promises and cancellation, and remove listeners on cleanup.
Use the package manager and workspace selected by package.json and the lockfile. Inspect scripts for type checking, lint, formatting and tests. Use the configured tsconfig, ESLint, Prettier or Biome and test runner only where present. Run the affected package's checks first.`,
  },
  python: {
    description: "Python and pytest.",
    instructions: `Use the project's Python version and environment. Type public boundaries in the local style. Prefer context managers for resources, avoid shared mutable defaults and catch specific exceptions while preserving causes. Keep blocking work off async paths.
Read pyproject.toml and the repository's task runner. Use its configured Ruff or Black checks, mypy or Pyright, and focused pytest or unittest cases as available. Use existing fixtures for temporary files and dependencies.`,
  },
  rust: {
    description: "Rust and Cargo.",
    instructions: `Prefer borrowing where ownership stays with the caller. Use enums for distinct states and propagate recoverable errors with Result and ?. Reserve panics for documented invariants. Keep lock scopes short and avoid holding a blocking guard across await.
Read Cargo.toml and the pinned toolchain. Follow workspace feature and target settings. Use cargo fmt --check, cargo check, cargo clippy and cargo test for the affected package as configured. Include relevant documentation tests and respect the repository's warning policy.`,
  },
  go: {
    description: "Go idioms and tests.",
    instructions: `Follow the module's Go version. Pass context through cancellable work, wrap errors with %w where callers inspect causes and close acquired resources. Give each goroutine a clear exit path and decide who closes each channel.
Check go.mod, go.work and build tags. Use gofmt -l on changed files, go vet and go test on the affected packages through existing scripts. Use table-driven cases for edge conditions and the race detector for concurrent changes where supported and configured.`,
  },
  java: {
    description: "JDK and build tools.",
    instructions: `Match the configured JDK and framework. Prefer immutable value objects, explicit nullability and try-with-resources. Preserve exception causes and interruption. Keep transaction boundaries visible and check database work for repeated queries.
Read pom.xml or the Gradle build and use the project's existing wrapper with its available toolchain. Target the affected module and JUnit tests. Use configured Maven verify or Gradle check tasks, including Spotless or Checkstyle when present.`,
  },
  csharp: {
    description: "C# and .NET checks.",
    instructions: `Match the target framework, nullable annotations and analyzer settings. Use Task-based async APIs and propagate CancellationToken. Avoid blocking on async work. Dispose resources with using or await using and keep service lifetimes compatible.
Check global.json, the solution, project files and .editorconfig. Follow the repository's build scripts. Use dotnet build and dotnet test for the affected project and dotnet format --verify-no-changes where configured. Use the existing restore state when network access is out of scope.`,
  },
  "game-3d": {
    description: "Models and games.",
    instructions: `Keep engine, style, approvals and asset authoring requirements. Read mcp_connections and schemas. Ask before substituting. Verify Blender .blend files. If unspecified prefer Blender for detail, code for repeats and effects.
Shape the silhouette first. Taper organic forms and blend joints. Match scale and bevel props. Check depth, contact and contrast. Fix defects and recheck the same views. Mark unseen images unverified. For standalone work deliver only requested outputs.
Reuse eligible assets. Load the exact approved or Task-provided private One shot export (GLB for web). In Three.js share geometry and materials, instance repeats, animate by elapsed time and set userData.orchestraReview = true on named static meshes.
Test one example in the actual game before scaling up. Check motion at gameplay distance, close-ups and collisions. Measure frame time and draw calls. Cite output/index.html and the browser check for web builds. Report tools, files and limits.`,
  },
  ...SCENE_GUIDES,
};

type EngineeringSkill = keyof typeof GUIDES;

/** Recognize modeling requests even when no engine or file format appears in the brief. */
export function sceneAssetHint(text: string): boolean {
  if (/\b(?:blender|three[. -]?js|babylon[. -]?js|webgl|webgpu|glb|gltf|3[ -]?d(?![ -]?print)|godot|unity(?:3d)?|unreal engine|low[ -]?poly|hard[ -]?surface|uv unwrap(?:ping)?|triposr|scene_(?:create|update|preview|export))\b|\.blend\b/iu.test(text)) return true;
  if (/\b(?:sculpt|rig(?:ging|ged|s)?|skeletal animation|retopolog(?:y|ize)|polygon mesh(?:es)?|mesh geometry)\b/iu.test(text)) return true;
  if (/\b(?:data|domain|language|statistical|database|ai|machine learning) models?\b/iu.test(text)) return false;
  return /\b(?:model(?:s|ing|ling)?|mesh(?:es)?|animat(?:e|ing))\b/iu.test(text) && !/\b(?:2[ -]?d|sprites?|pixel art)\b/iu.test(text) && (
    /\b(?:photos?|pictures?|reference images?|sculptures?)\b/iu.test(text) ||
    SCENE_GUIDES["3d-organic-modeling"].topics.test(text) ||
    /\b(?:koi|robots?|vehicles?|cars?|ships?|buildings?|furniture|props?)\b/iu.test(text)
  );
}

/** Identify a relevant guide from written project or assignment text. This is only
 * discovery. The agent must read the brief for intent, exclusions and corrections. */
export function sceneWorkHint(text: string): "Blender" | "scene" | undefined {
  if (/\bblender\b|\.blend\b/iu.test(text)) return "Blender";
  return sceneAssetHint(text) || /\b(?:games?|gameplay|3[ -]?d)\b/iu.test(text) ? "scene" : undefined;
}

function selectedSceneGuides(brief: string) {
  return Object.entries(SCENE_GUIDES).filter(([, guide]) => !("topics" in guide) || guide.topics.test(brief));
}

/** Return only known guide IDs. Neither project text nor instructions enter the suggestion. */
export function sceneGuideHints(brief: string): string {
  return selectedSceneGuides(brief).map(([id]) => id).join(", ");
}

/** Each specialist guide opens with its core technique. Keep examples and deeper checks available on demand. */
export function sceneGuideSteps(brief: string): readonly string[] {
  return selectedSceneGuides(brief).map(([, guide]) => guide.instructions.split("\n", 1)[0]!);
}

/** Match only the built-in names, including when a caller bypasses the MCP schema. */
export function isEngineeringSkill(value: unknown): value is EngineeringSkill {
  return typeof value === "string" && Object.hasOwn(GUIDES, value);
}

/** Keep every guide body out of the discovery response. */
export function engineeringSkillCatalog() {
  return Object.entries(GUIDES).map(([id, { description }]) => ({ id, description }));
}

/** An explicit lookup grants no permission to change settings, install tools or run commands. */
export function engineeringSkillInstructions(id: EngineeringSkill): string {
  return `Follow the Task, project preferences and repository rules. Use only authorized tools and existing checks. This guide grants no permission to install, download or expand access.

${GUIDES[id].instructions}`;
}
