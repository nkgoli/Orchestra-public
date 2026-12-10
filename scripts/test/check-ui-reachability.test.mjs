// Verifies reviewed UI entry points reach every shipped view while test-only and abandoned modules remain excluded.
import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectRetiredCss,
  inspectReachability,
  reachableFrom,
  regressions,
} from "../check-ui-reachability.mjs";

const component = (name, path) => ({ name, path });

test("an unreachable component that is not retired fails the gate", () => {
  const failures = inspectReachability(
    [component("Live", "/ui/Live.tsx"), component("Orphan", "/ui/Orphan.tsx")],
    new Set(["/ui/Live.tsx"]),
    new Map(),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Orphan: unreachable/u);
});

test("a retired component that became reachable again fails the gate", () => {
  // A stale exemption is how a gate quietly stops meaning anything, so it is an error
  // rather than a silently-ignored entry.
  const failures = inspectReachability(
    [component("Back", "/ui/Back.tsx"), component("New", "/ui/New.tsx")],
    new Set(["/ui/Back.tsx", "/ui/New.tsx"]),
    new Map([["Back", { supersededBy: "New" }]]),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /listed as retired but is reachable/u);
});

test("a retirement may not be justified by another dead component", () => {
  const failures = inspectReachability(
    [component("A", "/ui/A.tsx"), component("B", "/ui/B.tsx")],
    new Set([]),
    new Map([
      ["A", { supersededBy: "B" }],
      ["B", { regression: true, reason: "gone" }],
    ]),
  );
  assert.ok(
    failures.some((f) => /claims supersededBy "B", which is not a reachable/u.test(f)),
    "a chain of orphans must not justify each other",
  );
});

test("a retirement must state whether it is a replacement or a regression", () => {
  const failures = inspectReachability(
    [component("Vague", "/ui/Vague.tsx")],
    new Set([]),
    new Map([["Vague", {}]]),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Say which it is/u);
});

test("a retired entry for a component that no longer exists fails the gate", () => {
  const failures = inspectReachability(
    [component("Real", "/ui/Real.tsx")],
    new Set(["/ui/Real.tsx"]),
    new Map([["Ghost", { supersededBy: "Real" }]]),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /no such component exists/u);
});

test("a correctly retired component passes", () => {
  const failures = inspectReachability(
    [component("Old", "/ui/Old.tsx"), component("New", "/ui/New.tsx")],
    new Set(["/ui/New.tsx"]),
    new Map([["Old", { supersededBy: "New" }]]),
  );
  assert.deepEqual(failures, []);
});

test("the traversal follows dynamic imports against the real tree", async () => {
  // FactoryManagedRuntimeCards is reached through a lazy import in the connection dialog.
  const { readFileSync } = await import("node:fs");
  const { resolve, join } = await import("node:path");
  const reachable = reachableFrom(
    resolve(join("app", "src", "main.tsx")),
    (file) => readFileSync(file, "utf8"),
  );
  assert.ok(
    reachable.has(resolve(join("app", "src", "ui", "FactoryManagedRuntimeCards.tsx"))),
    "FactoryManagedRuntimeCards is lazily imported and must still count as reachable",
  );
});

test("reachableFrom returns the entry even when it cannot be read", () => {
  const seen = reachableFrom("/missing.tsx", () => {
    throw new Error("ENOENT");
  });
  assert.deepEqual([...seen], ["/missing.tsx"]);
});

test("regressions are reported separately from replacements", () => {
  const lost = regressions(
    new Map([
      ["Replaced", { supersededBy: "New" }],
      ["Lost", { regression: true, reason: "capability gone" }],
    ]),
  );
  assert.deepEqual(lost, ["Lost: capability gone"]);
});

test("retired cockpit CSS cannot return without a presentation root", () => {
  assert.deepEqual(inspectRetiredCss(".factory-workspace { display: flex; }"), []);
  assert.deepEqual(
    inspectRetiredCss(".workspace-conversation { display: flex; }"),
    [
      ".workspace-conversation: retired cockpit selector returned without a reachable presentation root.",
    ],
  );
});
