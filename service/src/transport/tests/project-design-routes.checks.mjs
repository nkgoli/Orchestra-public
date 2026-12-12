/**
 * Human design route contracts (ADR-360): read a design to draw it, save the human's edit at the revision edited, and remove one at the
 * revision seen, with stable rejection codes. ADR-366: read one screen as the image the packaged Chromium drew. ADR-485: list the design
 * templates with a picture of each, and start a new design from one.
 */

import assert from "node:assert/strict";
import { buildHttpServer, createLocalSessionAuthenticator, registerProjectDesignRoutes } from "../../../dist/transport/index.js";
import { ProjectDesignImageError } from "../../../dist/application/index.js";
import { ProjectDesignError } from "../../../dist/domain/index.js";
import { FakeProjectDesignFactory, fakeDesignScreenPng } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify that Design mode reads, saves and removes designs only through exact, revision-fenced commands. */
export async function verifyContract() {
  const TOKEN = "project-design-route-token-with-thirty-two-bytes";
  const headers = { "x-orchestra-session": TOKEN };
  const designs = new FakeProjectDesignFactory();
  const view = { name: "sign-in", revision: 2, ...designs.signIn(), savedAt: "2026-10-06T10:00:00.000Z", savedBy: "human" };

  /** A session-authenticated server whose ports record queries and commands or fail on script. */
  async function fixture(failure) {
    const reads = [];
    const saves = [];
    const removals = [];
    const catalogs = [];
    const themed = [];
    const listed = [];
    const pictured = [];
    const started = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-design-1" },
      correlationIds: { nextId: () => "correlation-design-1" },
      registerRoutes(instance) {
        registerProjectDesignRoutes(instance, {
          async read(query) { if (failure) throw new ProjectDesignError(failure); reads.push(query); return query.name === "sign-in" ? view : undefined; },
          async save(command) { if (failure) throw new ProjectDesignError(failure); saves.push(command); return { ...view, revision: command.expectedRevision + 1 }; },
          async remove(command) { if (failure) throw new ProjectDesignError(failure); removals.push(command); return { revision: command.expectedRevision + 1 }; },
          // ADR-484: the theme catalog for a design and the theme the human applies.
          async themes(query) { if (failure) throw new ProjectDesignError(failure); catalogs.push(query); return query.name === "sign-in" ? { design: "sign-in" } : undefined; },
          async applyTheme(command) { if (failure) throw new ProjectDesignError(failure); themed.push(command); return { ...view, revision: command.expectedRevision + 1 }; },
          // ADR-485: the templates, a picture of one, and a new design started from one.
          async templates(query) { if (failure) throw new ProjectDesignError(failure); listed.push(query); return { templates: [{ id: "dashboard" }] }; },
          async templateImage(query) {
            if (failure) throw failure === "DESIGN_TEMPLATE_UNKNOWN" ? new ProjectDesignImageError(failure) : new ProjectDesignError(failure);
            pictured.push(query);
            return { bytes: fakeDesignScreenPng(query.screen ?? "overview", 1280) };
          },
          async createFromTemplate(command) { if (failure) throw new ProjectDesignError(failure); started.push(command); return { ...view, name: command.name, revision: 1 }; },
        });
      },
    });
    return { server, reads, saves, removals, catalogs, themed, listed, pictured, started };
  }

  await assertContractCase("UI-175/UI-157: the human reads a design at its latest or an earlier revision, saves an edit at the revision edited, and removes one at the revision seen", async () => {
    const context = await fixture();
    try {
      const latest = await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in", headers });
      assert.equal(latest.statusCode, 200);
      assert.deepEqual(latest.json(), { design: view });
      assert.equal(latest.headers["cache-control"], "no-store");
      await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in?revision=1", headers });
      assert.deepEqual(context.reads, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in" },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", revision: 1 }]);
      const missing = await context.server.inject({ method: "GET", url: "/projects/project-1/designs/nothing", headers });
      // A missing resource answers with the server's uniform not-found envelope.
      assert.deepEqual([missing.statusCode, missing.json().code], [404, "RESOURCE_NOT_FOUND"]);
      // The human's save carries the whole design; revision 0 makes a new one.
      const saved = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in", headers,
        payload: { expectedRevision: 2, design: designs.signIn(), idempotencyKey: "save-1" } });
      assert.deepEqual([saved.statusCode, saved.json()], [202, { accepted: true, design: { ...view, revision: 3 } }]);
      const created = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/checkout", headers,
        payload: { expectedRevision: 0, design: designs.settings(), idempotencyKey: "save-2" } });
      assert.equal(created.statusCode, 202);
      assert.deepEqual(context.saves, [
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", expectedRevision: 2, design: designs.signIn(), idempotencyKey: "save-1" },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "checkout", expectedRevision: 0, design: designs.settings(), idempotencyKey: "save-2" },
      ]);
      const removed = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/remove", headers,
        payload: { expectedRevision: 3, idempotencyKey: "remove-1" } });
      assert.deepEqual([removed.statusCode, removed.json()], [202, { accepted: true, revision: 4 }]);
      assert.deepEqual(context.removals, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in",
        expectedRevision: 3, idempotencyKey: "remove-1" }]);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-175/NFR-SEC-001: malformed requests, unauthenticated calls and typed rejections keep their meaning", async () => {
    const context = await fixture();
    try {
      for (const url of ["/projects/project-1/designs/Bad-Name", "/projects/project-1/designs/sign-in?revision=0",
        "/projects/project-1/designs/sign-in?revision=one", "/projects/project-1/designs/sign-in?view=raw"]) {
        assert.equal((await context.server.inject({ method: "GET", url, headers })).statusCode, 400, url);
      }
      for (const payload of [{}, { expectedRevision: -1, design: designs.signIn(), idempotencyKey: "save-1" }, { expectedRevision: 1, design: "Sign in", idempotencyKey: "save-1" },
        { expectedRevision: 1, design: [], idempotencyKey: "save-1" }, { expectedRevision: 1, design: designs.signIn() },
        { expectedRevision: 1, design: designs.signIn(), idempotencyKey: "save 1" }, { expectedRevision: 1, design: designs.signIn(), idempotencyKey: "save-1", force: true }]) {
        const response = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in", headers, payload });
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
      }
      for (const payload of [{}, { expectedRevision: 0, idempotencyKey: "remove-1" }, { expectedRevision: 2 },
        { expectedRevision: 2, idempotencyKey: "remove-1", force: true }]) {
        const response = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/remove", headers, payload });
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in" })).statusCode, 401);
      assert.equal((await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in",
        payload: { expectedRevision: 1, design: designs.signIn(), idempotencyKey: "save-1" } })).statusCode, 401);
      assert.deepEqual([context.reads, context.saves, context.removals], [[], [], []]);
    } finally {
      await context.server.close();
    }
    for (const [code, status] of [["DESIGN_REVISION_CONFLICT", 409], ["DESIGN_LIMIT_REACHED", 409], ["DESIGN_NOT_FOUND", 404], ["DESIGN_PROP_INVALID", 400],
      ["DESIGN_TOO_LARGE", 400]]) {
      const failing = await fixture(code);
      try {
        const response = await failing.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in", headers,
          payload: { expectedRevision: 2, design: designs.signIn(), idempotencyKey: "save-1" } });
        assert.deepEqual([response.statusCode, response.json().code], [status, status === 404 ? "RESOURCE_NOT_FOUND" : code]);
      } finally {
        await failing.server.close();
      }
    }
  });

  await assertContractCase("ADR-366/UI-175/NFR-SEC-001: the human reads one screen as a PNG at the revision previewed; typed refusals keep their meaning", async () => {
    const images = [];
    let failure;
    const build = (image) => buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-design-2" },
      correlationIds: { nextId: () => "correlation-design-2" },
      registerRoutes(instance) {
        registerProjectDesignRoutes(instance, {
          async read() { return view; }, async save() { return view; }, async remove() { return { revision: 1 }; },
          ...(image ? { async image(query) {
            if (failure !== undefined) throw failure;
            images.push(query);
            return { revision: query.revision ?? 2, bytes: fakeDesignScreenPng(query.screen, 390) };
          } } : {}),
        });
      },
    });
    const server = await build(true);
    try {
      const shown = await server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image?revision=2", headers });
      assert.equal(shown.statusCode, 200);
      assert.deepEqual(new Uint8Array(shown.rawPayload), fakeDesignScreenPng("sign-in", 390));
      assert.deepEqual([shown.headers["content-type"], shown.headers["cache-control"], shown.headers["x-content-type-options"],
        shown.headers["content-security-policy"], shown.headers["x-orchestra-design-revision"]],
      ["image/png", "no-store", "nosniff", "default-src 'none'", "2"]);
      await server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image", headers });
      assert.deepEqual(images, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", screen: "sign-in", revision: 2 },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", screen: "sign-in" }]);
      // Screens are named by their id in the path; anything else is refused before the service runs.
      for (const url of ["/projects/project-1/designs/sign-in/screens/Sign%20in/image", "/projects/project-1/designs/sign-in/screens/sign-in/image?revision=0",
        "/projects/project-1/designs/sign-in/screens/sign-in/image?size=large", "/projects/project-1/designs/Bad/screens/sign-in/image"]) {
        assert.equal((await server.inject({ method: "GET", url, headers })).statusCode, 400, url);
      }
      assert.equal((await server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image" })).statusCode, 401);
      assert.equal(images.length, 2);
      for (const [code, status, envelope] of [["DESIGN_SCREEN_UNKNOWN", 404, "RESOURCE_NOT_FOUND"], ["DESIGN_NOT_FOUND", 404, "RESOURCE_NOT_FOUND"],
        ["DESIGN_RENDER_UNAVAILABLE", 503, "DESIGN_RENDER_UNAVAILABLE"], ["DESIGN_RENDER_FAILED", 503, "DESIGN_RENDER_FAILED"]]) {
        failure = new ProjectDesignImageError(code);
        const response = await server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image", headers });
        assert.deepEqual([response.statusCode, response.json().code], [status, envelope], code);
      }
      failure = new ProjectDesignError("DESIGN_REVISION_INVALID");
      assert.equal((await server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image", headers })).statusCode, 400);
    } finally {
      await server.close();
    }
    // Without the browser runtime pack the route says so with a typed refusal.
    const bare = await build(false);
    try {
      const response = await bare.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/screens/sign-in/image", headers });
      assert.deepEqual([response.statusCode, response.json().code], [503, "DESIGN_RENDER_UNAVAILABLE"]);
    } finally {
      await bare.close();
    }
  });

  await assertContractCase("ADR-498/UI-175/NFR-SEC-001: the human reads an HTML screen's elements at the revision shown; a block design and a malformed request are refused", async () => {
    const reads = [];
    let failure;
    const map = { name: "bakery", revision: 2, screenId: "home", width: 390, height: 844,
      elements: [{ path: "main > button", tag: "button", text: "Order now", box: { x: 24, y: 600, width: 160, height: 44 } }] };
    const build = (elements) => buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-design-elements" },
      correlationIds: { nextId: () => "correlation-design-elements" },
      registerRoutes(instance) {
        registerProjectDesignRoutes(instance, {
          async read() { return undefined; }, async save() { return {}; }, async remove() { return { revision: 1 }; },
          ...(elements ? { async elements(query) {
            if (failure !== undefined) throw failure;
            reads.push(query);
            return map;
          } } : {}),
        });
      },
    });
    const server = await build(true);
    try {
      const shown = await server.inject({ method: "GET", url: "/projects/project-1/designs/bakery/screens/home/elements?revision=2", headers });
      assert.deepEqual([shown.statusCode, shown.headers["cache-control"], shown.json()], [200, "no-store", { elements: map }]);
      assert.deepEqual(reads, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bakery", screen: "home", revision: 2 }]);
      for (const url of ["/projects/project-1/designs/bakery/screens/Home/elements", "/projects/project-1/designs/bakery/screens/home/elements?revision=0",
        "/projects/project-1/designs/bakery/screens/home/elements?at=1"]) {
        assert.equal((await server.inject({ method: "GET", url, headers })).statusCode, 400, url);
      }
      assert.equal((await server.inject({ method: "GET", url: "/projects/project-1/designs/bakery/screens/home/elements" })).statusCode, 401);
      failure = new ProjectDesignImageError("DESIGN_ELEMENTS_UNSUPPORTED");
      const blocks = await server.inject({ method: "GET", url: "/projects/project-1/designs/bakery/screens/home/elements", headers });
      assert.equal(blocks.statusCode, 409);
      assert.equal(reads.length, 1);
    } finally {
      await server.close();
    }
    const bare = await build(false);
    try {
      const response = await bare.inject({ method: "GET", url: "/projects/project-1/designs/bakery/screens/home/elements", headers });
      assert.deepEqual([response.statusCode, response.json().code], [503, "DESIGN_RENDER_UNAVAILABLE"]);
    } finally {
      await bare.close();
    }
  });

  await assertContractCase("ADR-404/UI-175/NFR-SEC-001: the human's client gets a live view link for an HTML design's screen, uncached; typed refusals keep their meaning", async () => {
    const views = [];
    let failure;
    const build = (granting) => buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-design-3" },
      correlationIds: { nextId: () => "correlation-design-3" },
      registerRoutes(instance) {
        registerProjectDesignRoutes(instance, {
          async read() { return view; }, async save() { return view; }, async remove() { return { revision: 1 }; },
          ...(granting ? { async view(query) {
            if (failure !== undefined) throw failure;
            views.push(query);
            const screen = query.screen ?? "home";
            return { url: `http://127.0.0.1:43210/d/${"v".repeat(43)}/?screen=${screen}`, expiresAtMs: Date.UTC(2026, 9, 13, 12), revision: query.revision ?? 4,
              screen: { id: screen, title: "Home", device: "phone", width: 390 }, width: 390 };
          } } : {}),
        });
      },
    });
    const server = await build(true);
    try {
      const granted = await server.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", headers, payload: { screen: "cart", revision: 3 } });
      assert.deepEqual([granted.statusCode, granted.headers["cache-control"], granted.json()], [200, "no-store", { url: `http://127.0.0.1:43210/d/${"v".repeat(43)}/?screen=cart`,
        expiresAt: "2026-10-13T12:00:00.000Z", revision: 3, screen: "cart", width: 390 }]);
      assert.equal((await server.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", headers, payload: {} })).json().screen, "home");
      assert.deepEqual(views, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bakery", screen: "cart", revision: 3 },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bakery" }]);
      // A screen is named by its id and a revision is a whole number; nothing else is taken, and the caller must be the human's session.
      for (const payload of [{ screen: "Cart" }, { revision: 0 }, { revision: 1.5 }, { screen: "cart", size: "large" }]) {
        assert.equal((await server.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", payload: {} })).statusCode, 401);
      assert.equal(views.length, 2);
      for (const [code, status, envelope] of [["DESIGN_SCREEN_UNKNOWN", 404, "RESOURCE_NOT_FOUND"], ["DESIGN_NOT_FOUND", 404, "RESOURCE_NOT_FOUND"],
        ["DESIGN_RENDER_UNAVAILABLE", 503, "DESIGN_RENDER_UNAVAILABLE"]]) {
        failure = new ProjectDesignImageError(code);
        const response = await server.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", headers, payload: {} });
        assert.deepEqual([response.statusCode, response.json().code], [status, envelope], code);
      }
    } finally {
      await server.close();
    }
    const bare = await build(false);
    try {
      const response = await bare.inject({ method: "POST", url: "/projects/project-1/designs/bakery/view", headers, payload: {} });
      assert.deepEqual([response.statusCode, response.json().code], [503, "DESIGN_RENDER_UNAVAILABLE"]);
    } finally {
      await bare.close();
    }
  });

  await assertContractCase("ADR-484/UI-175/NFR-SEC-001: the human reads a design's theme catalog with exact filters and applies a theme at the revision seen; malformed requests and typed refusals keep their meaning", async () => {
    const context = await fixture();
    try {
      const catalog = await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/themes?mode=dark&mood=calm&fits=dashboards&color=blue", headers });
      assert.deepEqual([catalog.statusCode, catalog.json(), catalog.headers["cache-control"]], [200, { catalog: { design: "sign-in" } }, "no-store"]);
      await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/themes", headers });
      assert.deepEqual(context.catalogs, [
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", filter: { mode: "dark", mood: "calm", fits: "dashboards", color: "blue" } },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", filter: {} },
      ]);
      const missing = await context.server.inject({ method: "GET", url: "/projects/project-1/designs/nothing/themes", headers });
      assert.equal(missing.statusCode, 404);
      for (const query of ["mode=sepia", "query=blue", "mood=calm&mood=bold", "color="]) {
        const refused = await context.server.inject({ method: "GET", url: `/projects/project-1/designs/sign-in/themes?${query}`, headers });
        assert.equal(refused.statusCode, 400, query);
      }
      // The missing design's read was asked for; no refused filter reached the port.
      assert.equal(context.catalogs.length, 3);
      const applied = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/theme", headers,
        payload: { theme: "nord", expectedRevision: 2, idempotencyKey: "theme-1" } });
      assert.deepEqual([applied.statusCode, applied.json()], [202, { accepted: true, design: { ...view, revision: 3 } }]);
      assert.deepEqual(context.themed, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "sign-in", expectedRevision: 2,
        theme: "nord", idempotencyKey: "theme-1" }]);
      for (const payload of [{ theme: "nord", expectedRevision: 0, idempotencyKey: "theme-2" }, { theme: "Nord", expectedRevision: 2, idempotencyKey: "theme-2" },
        { theme: "nord", expectedRevision: 2 }, { theme: "nord", expectedRevision: 2, idempotencyKey: "theme-2", tokens: {} }]) {
        const refused = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/theme", headers, payload });
        assert.equal(refused.statusCode, 400, JSON.stringify(payload));
      }
      assert.equal(context.themed.length, 1);
      // Deny by default: no session, no catalog and no change.
      const anonymous = await context.server.inject({ method: "GET", url: "/projects/project-1/designs/sign-in/themes" });
      const anonymousApply = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/theme",
        payload: { theme: "nord", expectedRevision: 2, idempotencyKey: "theme-3" } });
      assert.deepEqual([anonymous.statusCode, anonymousApply.statusCode], [401, 401]);
      assert.deepEqual([context.catalogs.length, context.themed.length], [3, 1]);
    } finally {
      await context.server.close();
    }
    // A missing design answers with the server's uniform not-found envelope.
    for (const [code, status, answer] of [["DESIGN_REVISION_CONFLICT", 409, "DESIGN_REVISION_CONFLICT"], ["DESIGN_THEME_UNKNOWN", 400, "DESIGN_THEME_UNKNOWN"],
      ["DESIGN_NOT_FOUND", 404, "RESOURCE_NOT_FOUND"]]) {
      const failing = await fixture(code);
      try {
        const refused = await failing.server.inject({ method: "POST", url: "/projects/project-1/designs/sign-in/theme", headers,
          payload: { theme: "nord", expectedRevision: 2, idempotencyKey: "theme-4" } });
        assert.deepEqual([refused.statusCode, refused.json().code], [status, answer], code);
      } finally {
        await failing.server.close();
      }
    }
  });

  await assertContractCase("ADR-485/UI-175/NFR-SEC-001: the human lists the design templates, reads a picture of one uncached and starts a new design from one; malformed requests and typed refusals keep their meaning", async () => {
    const context = await fixture();
    const project = { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1" };
    try {
      const listing = await context.server.inject({ method: "GET", url: "/projects/project-1/design-templates", headers });
      assert.deepEqual([listing.statusCode, listing.json(), listing.headers["cache-control"]], [200, { catalog: { templates: [{ id: "dashboard" }] } }, "no-store"]);
      assert.deepEqual(context.listed, [project]);
      assert.equal((await context.server.inject({ method: "GET", url: "/projects/project-1/design-templates?fits=games", headers })).statusCode, 400);
      const picture = await context.server.inject({ method: "GET", url: "/projects/project-1/design-templates/dashboard/image", headers });
      assert.equal(picture.statusCode, 200);
      assert.deepEqual(new Uint8Array(picture.rawPayload), fakeDesignScreenPng("overview", 1280));
      assert.deepEqual([picture.headers["content-type"], picture.headers["cache-control"], picture.headers["x-content-type-options"],
        picture.headers["content-security-policy"]], ["image/png", "no-store", "nosniff", "default-src 'none'"]);
      await context.server.inject({ method: "GET", url: "/projects/project-1/design-templates/dashboard/image?screen=settings", headers });
      assert.deepEqual(context.pictured, [{ ...project, template: "dashboard" }, { ...project, template: "dashboard", screen: "settings" }]);
      for (const url of ["/projects/project-1/design-templates/Dashboard/image", "/projects/project-1/design-templates/dashboard/image?screen=Settings",
        "/projects/project-1/design-templates/dashboard/image?theme=nord"]) {
        assert.equal((await context.server.inject({ method: "GET", url, headers })).statusCode, 400, url);
      }
      assert.equal(context.pictured.length, 2);
      const created = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/ledger/template", headers,
        payload: { template: "dashboard", title: "Ledger", idempotencyKey: "template-1" } });
      assert.deepEqual([created.statusCode, created.json()], [202, { accepted: true, design: { ...view, name: "ledger", revision: 1 } }]);
      await context.server.inject({ method: "POST", url: "/projects/project-1/designs/shop/template", headers, payload: { template: "shop", idempotencyKey: "template-2" } });
      assert.deepEqual(context.started, [{ ...project, name: "ledger", template: "dashboard", title: "Ledger", idempotencyKey: "template-1" },
        { ...project, name: "shop", template: "shop", idempotencyKey: "template-2" }]);
      for (const payload of [{ template: "dashboard" }, { template: "Dashboard", idempotencyKey: "template-3" }, { template: "dashboard", title: 7, idempotencyKey: "template-3" },
        { template: "dashboard", idempotencyKey: "template-3", theme: "nord" }, { template: "dashboard", idempotencyKey: "template-3", expectedRevision: 0 }]) {
        const refused = await context.server.inject({ method: "POST", url: "/projects/project-1/designs/ledger/template", headers, payload });
        assert.equal(refused.statusCode, 400, JSON.stringify(payload));
      }
      assert.equal(context.started.length, 2);
      // Deny by default: no session, no templates, no picture and no design.
      const anonymous = await Promise.all([
        context.server.inject({ method: "GET", url: "/projects/project-1/design-templates" }),
        context.server.inject({ method: "GET", url: "/projects/project-1/design-templates/dashboard/image" }),
        context.server.inject({ method: "POST", url: "/projects/project-1/designs/ledger/template", payload: { template: "dashboard", idempotencyKey: "template-4" } }),
      ]);
      assert.deepEqual(anonymous.map(({ statusCode }) => statusCode), [401, 401, 401]);
      assert.deepEqual([context.listed.length, context.pictured.length, context.started.length], [1, 2, 2]);
    } finally {
      await context.server.close();
    }
    // A name already taken conflicts and an unknown template is refused; a picture of an unknown template is not found.
    for (const [code, status, answer] of [["DESIGN_REVISION_CONFLICT", 409, "DESIGN_REVISION_CONFLICT"], ["DESIGN_TEMPLATE_UNKNOWN", 400, "DESIGN_TEMPLATE_UNKNOWN"],
      ["DESIGN_LIMIT_REACHED", 409, "DESIGN_LIMIT_REACHED"]]) {
      const failing = await fixture(code);
      try {
        const refused = await failing.server.inject({ method: "POST", url: "/projects/project-1/designs/ledger/template", headers,
          payload: { template: "dashboard", idempotencyKey: "template-5" } });
        assert.deepEqual([refused.statusCode, refused.json().code], [status, answer], code);
      } finally {
        await failing.server.close();
      }
    }
    const unknown = await fixture("DESIGN_TEMPLATE_UNKNOWN");
    try {
      const refused = await unknown.server.inject({ method: "GET", url: "/projects/project-1/design-templates/brochure/image", headers });
      assert.deepEqual([refused.statusCode, refused.json().code], [404, "RESOURCE_NOT_FOUND"]);
    } finally {
      await unknown.server.close();
    }
    // Without the browser runtime pack a template's picture says so with a typed refusal.
    const bare = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-design-4" },
      correlationIds: { nextId: () => "correlation-design-4" },
      registerRoutes(instance) {
        registerProjectDesignRoutes(instance, { async read() { return view; }, async save() { return view; }, async remove() { return { revision: 1 }; },
          async themes() { return undefined; }, async applyTheme() { return view; }, async templates() { return { templates: [] }; },
          async createFromTemplate() { return view; } });
      },
    });
    try {
      const response = await bare.inject({ method: "GET", url: "/projects/project-1/design-templates/dashboard/image", headers });
      assert.deepEqual([response.statusCode, response.json().code], [503, "DESIGN_RENDER_UNAVAILABLE"]);
    } finally {
      await bare.close();
    }
  });
}
