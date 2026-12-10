/** SQLite cockpit projection contracts for versioned content and subject grants. */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteCockpitProjectionStore } from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify atomic grant replacement, stale projection refusal and project-scoped deletion. */
export async function verifyContract() {

  /** Create a temporary projection database and register connection and directory cleanup. */
  async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-cockpit-"));
    const store = new SqliteCockpitProjectionStore(join(directory, "mode-a.db"));
    t.after(async () => {
      store.close();
      await rm(directory, { recursive: true, force: true });
    });
    return store;
  }

  /** Publish a baseline projection and reader grant with case-specific overrides. */
  function replace(store, overrides = {}) {
    store.replace({
      tenantId: "tenant-1",
      projectId: "project-1",
      version: 1,
      authorizationGeneration: "auth-1",
      updatedAt: "2026-07-25T01:00:00.000Z",
      projection: { projectId: "project-1", label: "First" },
      authorizedSubjectIds: ["user-1"],
      ...overrides,
    });
  }

  await assertContractCase("ADR-023/UI-101: projection bytes are returned only through current subject grants", async (t) => {
    const store = await fixture(t);
    replace(store);

    assert.deepEqual(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "user-1",
        projectId: "project-1",
      }),
      {
        version: 1,
        projection: { projectId: "project-1", label: "First" },
      },
    );
    assert.equal(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "other-user",
        projectId: "project-1",
      }),
      undefined,
    );
    assert.equal(
      await store.read({
        tenantId: "other-tenant",
        subjectId: "user-1",
        projectId: "project-1",
      }),
      undefined,
    );
  });

  await assertContractCase("NFR-SEC-001: replacement atomically revokes old readers and publishes new bytes", async (t) => {
    const store = await fixture(t);
    replace(store);
    replace(store, {
      version: 2,
      authorizationGeneration: "auth-2",
      updatedAt: "2026-07-25T01:01:00.000Z",
      projection: { projectId: "project-1", label: "Second" },
      authorizedSubjectIds: ["user-2"],
    });

    assert.equal(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "user-1",
        projectId: "project-1",
      }),
      undefined,
    );
    assert.deepEqual(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "user-2",
        projectId: "project-1",
      }),
      {
        version: 2,
        projection: { projectId: "project-1", label: "Second" },
      },
    );
  });

  await assertContractCase("ADR-001: stale or conflicting projectors cannot rewrite visible truth", async (t) => {
    const store = await fixture(t);
    replace(store, { version: 2 });
    assert.throws(
      () => replace(store, { version: 1 }),
      /COCKPIT_PROJECTION_STALE/,
    );
    assert.throws(
      () =>
        replace(store, {
          version: 2,
          projection: { projectId: "project-1", label: "Conflicting" },
        }),
      /COCKPIT_PROJECTION_VERSION_CONFLICT/,
    );
    assert.deepEqual(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "user-1",
        projectId: "project-1",
      }),
      {
        version: 2,
        projection: { projectId: "project-1", label: "First" },
      },
    );
  });

  await assertContractCase("MEM-105: project deletion cascades its readers without touching another project", async (t) => {
    const store = await fixture(t);
    replace(store);
    replace(store, {
      projectId: "project-2",
      projection: { projectId: "project-2", label: "Second project" },
    });

    store.deleteProject("tenant-1", "project-1");
    store.deleteProject("tenant-1", "project-1");

    assert.equal(
      await store.read({
        tenantId: "tenant-1",
        subjectId: "user-1",
        projectId: "project-1",
      }),
      undefined,
    );
    assert.equal(
      (await store.read({
        tenantId: "tenant-1",
        subjectId: "user-1",
        projectId: "project-2",
      }))?.projection.label,
      "Second project",
    );
  });
}
