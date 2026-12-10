/** Temporary-file contracts for diagnostic rotation, retention and interrupted-write recovery. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiagnosticSegmentStore,
  parseSegment,
} from "../../../../dist/infrastructure/diagnostics/diagnostic-segment-store.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify quota and age boundaries, namespace isolation and recovery from staged or truncated files. */
export async function verifyContract() {
  /** Create an isolated segment store with a controllable clock and deterministic segment IDs. */
  async function fixture(overrides = {}) {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-segments-"));
    let instant = Date.parse("2026-07-29T00:00:00.000Z");
    let sequence = 0;
    const store = new DiagnosticSegmentStore({
      logDirectory: directory,
      namespace: "sidecar",
      clock: { now: () => new Date(instant).toISOString() },
      ids: { nextId: () => `segment-${(sequence += 1)}` },
      ...overrides,
    });
    return {
      directory,
      store,
      advance: (ms) => {
        instant += ms;
      },
      close: () => rm(directory, { recursive: true, force: true }),
    };
  }

  /** Encode one synthetic record with the newline required by the segment writer. */
  const line = (body) => `${JSON.stringify({ body })}\n`;

  await assertContractCase("an active segment opens with a registered segment record", async () => {
    const context = await fixture();
    try {
      const outcome = await context.store.append(line("first"));
      assert.equal(outcome.stored, true);
      const contents = await readFile(
        join(context.directory, "sidecar.jsonl"),
        "utf8",
      );
      const first = JSON.parse(contents.split("\n")[0]);
      assert.equal(first.eventCode, "DIAGNOSTIC_SEGMENT_OPENED");
      assert.equal(first.component, "sidecar");
      assert.equal(first.segmentId, outcome.segmentId);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("rotation is strict, so a writer at exactly the ceiling is not stuck over quota", async () => {
    // Exercise an exact eight-segment quota without spare capacity for rotation.
    const context = await fixture({
      maxSegmentBytes: 512,
      writerQuotaBytes: 512 * 8,
    });
    try {
      for (let index = 0; index < 200; index += 1) {
        const outcome = await context.store.append(line(`record-${index}`));
        assert.equal(outcome.stored, true, `record ${index} must be stored`);
      }
      const used = await context.store.usedBytes();
      assert.ok(
        used <= 512 * 8,
        `writer must stay within its quota, used ${used}`,
      );
      const active = await stat(join(context.directory, "sidecar.jsonl"));
      assert.ok(active.size <= 512, "active segment stays under its ceiling");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("a writer never touches another namespace's files", async () => {
    const context = await fixture({ maxSegmentBytes: 256, writerQuotaBytes: 1024 });
    try {
      const foreign = join(context.directory, "desktop.jsonl");
      await writeFile(foreign, "desktop record\n", "utf8");
      for (let index = 0; index < 100; index += 1) {
        await context.store.append(line(`record-${index}`));
      }
      // Rotation and reclamation ran many times; the other writer's file is untouched.
      assert.equal(await readFile(foreign, "utf8"), "desktop record\n");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("closed generations are capped and the newest is generation 1", async () => {
    const context = await fixture({
      maxSegmentBytes: 256,
      maxClosedGenerations: 3,
      writerQuotaBytes: 256 * 16,
    });
    try {
      for (let index = 0; index < 80; index += 1) {
        await context.store.append(line(`record-${index}`));
      }

      const names = (await readdir(context.directory)).filter((name) =>
        name.startsWith("sidecar.jsonl."),
      );
      assert.ok(names.length <= 3, `expected at most 3 generations, saw ${names}`);
      assert.equal(names.includes("sidecar.jsonl.4"), false);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("an active segment older than its age ceiling rotates even when small", async () => {
    // A low-volume writer must not keep records indefinitely merely because the file never
    // reaches the byte ceiling.
    const context = await fixture({ maxSegmentAgeMs: 60_000 });
    try {
      await context.store.append(line("early"));
      context.advance(61_000);
      await context.store.append(line("late"));
      const rotated = await readFile(
        join(context.directory, "sidecar.jsonl.1"),
        "utf8",
      );
      assert.match(rotated, /early/u);
      const active = await readFile(
        join(context.directory, "sidecar.jsonl"),
        "utf8",
      );
      assert.match(active, /late/u);
      assert.doesNotMatch(active, /early/u);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("closed generations expire once their earliest record ages out", async () => {
    const context = await fixture({
      maxSegmentAgeMs: 60_000,
      maxRecordAgeMs: 120_000,
    });
    try {
      await context.store.append(line("oldest"));
      context.advance(61_000);
      await context.store.append(line("second"));
      assert.ok(await stat(join(context.directory, "sidecar.jsonl.1")));
      // Push the first closed segment past the retention age.
      context.advance(200_000);
      await context.store.append(line("third"));
      const survivors = await readdir(context.directory);
      for (const name of survivors.filter((n) => n.startsWith("sidecar.jsonl."))) {
        const contents = await readFile(join(context.directory, name), "utf8");
        assert.doesNotMatch(contents, /oldest/u, `${name} should have expired`);
      }
    } finally {
      await context.close();
    }
  });

  await assertContractCase("a truncated final record is dropped, and the rest of the segment survives", async () => {
    const context = await fixture({ maxSegmentAgeMs: 60_000 });
    try {
      await context.store.append(line("intact"));
      // Simulate a crash mid-write: a partial JSON line with no newline.
      await writeFile(
        join(context.directory, "sidecar.jsonl"),
        `${(await readFile(join(context.directory, "sidecar.jsonl"), "utf8"))}{"body":"trunc`,
        "utf8",
      );
      context.advance(61_000);
      await context.store.append(line("after"));
      const rotated = await readFile(
        join(context.directory, "sidecar.jsonl.1"),
        "utf8",
      );
      assert.match(rotated, /intact/u);
      // Match the truncated record's BODY, not the substring "trunc" — the closing manifest
      // legitimately contains `truncatedFinalRecord`, so a looser pattern matches itself.
      assert.doesNotMatch(rotated, /"body":"trunc/u);
      const manifest = JSON.parse(rotated.trim().split("\n").pop());
      assert.equal(manifest.eventCode, "DIAGNOSTIC_SEGMENT_CLOSED");
      assert.equal(manifest.truncatedFinalRecord, true);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("a staged promotion left by a crash is completed on the next append", async () => {
    const context = await fixture();
    try {
      await writeFile(
        join(context.directory, "sidecar.jsonl.staging"),
        `${JSON.stringify({ eventCode: "DIAGNOSTIC_SEGMENT_OPENED", segmentId: "s-crash", observedAt: "2026-07-29T00:00:00.000Z" })}\n`,
        "utf8",
      );
      await context.store.append(line("after-recovery"));
      const promoted = await readFile(
        join(context.directory, "sidecar.jsonl.1"),
        "utf8",
      );
      assert.match(promoted, /s-crash/u);
      assert.equal(
        await stat(join(context.directory, "sidecar.jsonl.staging")).catch(
          () => undefined,
        ),
        undefined,
        "the staging file must not survive recovery",
      );
    } finally {
      await context.close();
    }
  });

  await assertContractCase("an unparseable staged file is discarded rather than promoted", async () => {
    // Promoting it would publish a partial generation as though it were complete.
    const context = await fixture();
    try {
      await writeFile(
        join(context.directory, "sidecar.jsonl.staging"),
        "{ not json at all",
        "utf8",
      );
      await context.store.append(line("after"));
      assert.equal(
        await stat(join(context.directory, "sidecar.jsonl.1")).catch(() => undefined),
        undefined,
        "a partial staged file must not become generation 1",
      );
    } finally {
      await context.close();
    }
  });

  await assertContractCase("quota exhaustion drops the record instead of exceeding the share", async () => {
    // With no closed generations left to reclaim, the writer refuses. ADR-069 §5 is explicit
    // that it must not exceed its share or reach into another process's namespace.
    const context = await fixture({ maxSegmentBytes: 256, writerQuotaBytes: 64 });
    try {
      const outcome = await context.store.append(line("x".repeat(200)));
      assert.equal(outcome.stored, false);
      assert.equal(outcome.reason, "quotaExhausted");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("parseSegment forgives only the final record, never a middle one", () => {
    const good = JSON.stringify({ body: "a" });
    const alsoGood = JSON.stringify({ body: "b" });
    const withBadMiddle = parseSegment(`${good}\nnot-json\n${alsoGood}\n`);
    assert.equal(withBadMiddle.records, 2);
    assert.equal(
      withBadMiddle.truncatedFinalRecord,
      false,
      "a malformed middle record is not a truncation",
    );

    const withBadTail = parseSegment(`${good}\n{"partial`);
    assert.equal(withBadTail.records, 1);
    assert.equal(withBadTail.truncatedFinalRecord, true);
  });
}
