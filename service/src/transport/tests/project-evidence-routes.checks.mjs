/** ADR-350: the screenshot route serves only kept images of an authorized project, by content digest. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildHttpServer,
  registerProjectEvidenceRoutes,
} from "../../../dist/transport/index.js";
import { FakeProjectEvidenceStore } from "../../../../testkit/src/fake-project-evidence-store.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Build a server whose local session reaches only project:one, with the given evidence store. */
async function evidenceServer(store) {
  return buildHttpServer({
    authenticator: {
      /** Accept only the fixture local-session header. */
      async authenticate(request) {
        return request.localSessionHeader === "session"
          ? { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method: "localSession" } }
          : { status: "denied" };
      },
    },
    requestIds: { nextId: () => "request:evidence" },
    correlationIds: { nextId: () => "correlation:evidence" },
    /** Bind the screenshot route to the store and the fixture project's visibility. */
    registerRoutes(instance) {
      registerProjectEvidenceRoutes(instance, {
        store,
        authorizer: {
          /** Expose screenshots only for the fixture project and its local human. */
          async authorize({ projectId, subjectId }) {
            return projectId === "project:one" && subjectId === "local-user";
          },
        },
      });
    },
  });
}

/** Verify authority before reads, exact headers on a kept image, and one response for every unavailable image. */
export async function verifyContract() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const sha256 = createHash("sha256").update(png).digest("hex");

  await assertContractCase("ADR-350/NFR-SEC-001/UI-123: kept screenshots need project authority and are served as inert images", async () => {
    const store = new FakeProjectEvidenceStore();
    await store.keep("project:one", { sha256, bytes: png, maxBytes: 1024 });
    await store.keep("project:other", { sha256, bytes: png, maxBytes: 1024 });
    const server = await evidenceServer(store);
    try {
      const unauthenticated = await server.inject({ method: "GET", url: `/projects/project:one/evidence/${sha256}` });
      assert.equal(unauthenticated.statusCode, 401);

      const hidden = await server.inject({ method: "GET", url: `/projects/project:other/evidence/${sha256}`,
        headers: { "x-orchestra-session": "session" } });
      assert.equal(hidden.statusCode, 404, "another project's screenshot reads as never kept");

      const missing = await server.inject({ method: "GET", url: `/projects/project:one/evidence/${"0".repeat(64)}`,
        headers: { "x-orchestra-session": "session" } });
      assert.equal(missing.statusCode, 404);

      for (const digest of ["ABC", "a".repeat(63), `${"a".repeat(64)}.png`]) {
        const invalid = await server.inject({ method: "GET", url: `/projects/project:one/evidence/${digest}`,
          headers: { "x-orchestra-session": "session" } });
        assert.equal(invalid.statusCode, 400, `refuses digest ${digest}`);
      }

      const response = await server.inject({ method: "GET", url: `/projects/project:one/evidence/${sha256}`,
        headers: { "x-orchestra-session": "session" } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"], "image/png");
      assert.equal(response.headers["content-length"], String(png.byteLength));
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["content-security-policy"], "default-src 'none'");
      assert.deepEqual(response.rawPayload, png);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-350: a screenshot that fails its integrity check is a conflict, not bytes", async () => {
    const store = new FakeProjectEvidenceStore();
    await store.keep("project:one", { sha256, bytes: png, maxBytes: 1024 });
    store.failReads = true;
    const server = await evidenceServer(store);
    try {
      const changed = await server.inject({ method: "GET", url: `/projects/project:one/evidence/${sha256}`,
        headers: { "x-orchestra-session": "session" } });
      assert.equal(changed.statusCode, 409);
      assert.notDeepEqual(changed.rawPayload, png);
    } finally {
      await server.close();
    }
  });
}
