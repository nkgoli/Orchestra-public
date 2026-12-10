#!/usr/bin/env node

/**
 * ADR-025 §1 — generate unsigned manifest content binding release artifacts by digest.
 * The separate signing stage authenticates these bytes before updater verification.
 *
 * Usage:
 *   node scripts/release-manifest.mjs --config release.json --out manifest.json
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** Matches the Rust verifier's `Channel` (app/src-tauri/src/release_trust.rs). */
export const CHANNELS = ["dev", "canary", "stable"];

/**
 * Default manifest freshness window in days (ADR-025 §4 anti-freeze).
 */
export const DEFAULT_FRESHNESS_DAYS = 30;
export const MANIFEST_VERSION = 1;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** Rejects non-object input and fields outside the manifest contract. */
function exactKeys(value, allowed, subject) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(`${subject} has unknown field(s): ${unknown.sort().join(", ")}`);
  }
}

/** Validates ordinals and byte sizes without allowing fractional or unsafe integer values. */
function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

/** Validates ordered migration identifiers and rejects duplicates rather than silently dropping them. */
function uniqueTokens(value, name) {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const result = [];
  const seen = new Set();
  for (const token of value) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw new Error(`${name} contains an invalid token`);
    }
    if (seen.has(token)) throw new Error(`${name} contains a duplicate: ${token}`);
    seen.add(token);
    result.push(token);
  }
  return result;
}

/** Computes the digest of the exact artifact bytes placed in the release manifest. */
export function sha256File(path) {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

/**
 * Validates release coordinates and measures artifact digests and sizes.
 * Tests may inject the clock and artifact reader for deterministic output.
 */
export function buildManifest(config, options = {}) {
  const now = options.now ?? Date.now();
  const measure =
    options.measure ??
    ((path) => {
      const absolute = resolve(path);
      return { digest: sha256File(absolute), size: statSync(absolute).size };
    });

  exactKeys(
    config,
    new Set([
      "releaseVersion",
      "channel",
      "releaseOrdinal",
      "sourceCommit",
      "artifacts",
      "schemaBaseline",
      "migrationIds",
      "minUpgradeFromOrdinal",
      "rollbackEligibleOrdinals",
      "revokedOrdinals",
      "freshnessDays",
    ]),
    "release config",
  );

  const errors = [];

  if (typeof config.releaseVersion !== "string" || config.releaseVersion.length === 0) {
    errors.push("releaseVersion is required");
  }
  if (!CHANNELS.includes(config.channel)) {
    errors.push(`channel must be one of ${CHANNELS.join(", ")}`);
  }
  if (!Number.isSafeInteger(config.releaseOrdinal) || config.releaseOrdinal < 0) {
    errors.push("releaseOrdinal must be a non-negative integer");
  }
  if (typeof config.sourceCommit !== "string" || !SOURCE_COMMIT_PATTERN.test(config.sourceCommit)) {
    errors.push("sourceCommit must be a lowercase 40-character Git SHA");
  }
  if (!Array.isArray(config.artifacts) || config.artifacts.length === 0) {
    errors.push("at least one artifact is required");
  }
  if (typeof config.schemaBaseline !== "string" || config.schemaBaseline.length === 0) {
    errors.push("schemaBaseline is required");
  }

  if (errors.length > 0) {
    throw new Error(`invalid release config: ${errors.join("; ")}`);
  }

  const migrationIds = uniqueTokens(config.migrationIds, "migrationIds");
  const minUpgradeFromOrdinal = nonNegativeInteger(
    config.minUpgradeFromOrdinal ?? 0,
    "minUpgradeFromOrdinal",
  );
  if (minUpgradeFromOrdinal > config.releaseOrdinal) {
    throw new Error("minUpgradeFromOrdinal cannot exceed releaseOrdinal");
  }
  const rollbackEligibleOrdinals = config.rollbackEligibleOrdinals ?? [];
  if (!Array.isArray(rollbackEligibleOrdinals)) {
    throw new Error("rollbackEligibleOrdinals must be an array");
  }
  const rollbackSet = new Set();
  for (const ordinal of rollbackEligibleOrdinals) {
    nonNegativeInteger(ordinal, "rollbackEligibleOrdinals entry");
    if (ordinal >= config.releaseOrdinal) {
      throw new Error("rollbackEligibleOrdinals must be lower than releaseOrdinal");
    }
    if (rollbackSet.has(ordinal)) {
      throw new Error(`duplicate rollbackEligibleOrdinal: ${ordinal}`);
    }
    rollbackSet.add(ordinal);
  }
  const revokedOrdinals = config.revokedOrdinals ?? [];
  if (!Array.isArray(revokedOrdinals) || revokedOrdinals.length > 256) {
    throw new Error("revokedOrdinals must be an array of at most 256 entries");
  }
  const revokedSet = new Set();
  for (const ordinal of revokedOrdinals) {
    nonNegativeInteger(ordinal, "revokedOrdinals entry");
    if (ordinal < 1 || ordinal >= config.releaseOrdinal) {
      throw new Error("revokedOrdinals must name prior positive release ordinals");
    }
    if (revokedSet.has(ordinal)) throw new Error(`duplicate revokedOrdinal: ${ordinal}`);
    revokedSet.add(ordinal);
  }
  if (revokedOrdinals.some((ordinal) => rollbackSet.has(ordinal))) {
    throw new Error("a revoked release cannot also be rollback eligible");
  }

  const roles = new Set();
  const paths = new Set();
  const artifacts = config.artifacts.map((artifact) => {
    exactKeys(artifact, new Set(["role", "platform", "path"]), "artifact");
    if (typeof artifact.role !== "string" || artifact.role.length === 0) {
      throw new Error("artifact role is required");
    }
    if (!TOKEN_PATTERN.test(artifact.role)) {
      throw new Error("artifact role is invalid");
    }
    if (roles.has(artifact.role)) {
      // Each role must resolve to one artifact digest.
      throw new Error(`duplicate artifact role: ${artifact.role}`);
    }
    roles.add(artifact.role);
    if (typeof artifact.platform !== "string" || artifact.platform.length === 0) {
      throw new Error(`artifact ${artifact.role} needs a platform`);
    }
    if (!TOKEN_PATTERN.test(artifact.platform)) {
      throw new Error(`artifact ${artifact.role} platform is invalid`);
    }
    if (typeof artifact.path !== "string" || artifact.path.length === 0) {
      throw new Error(`artifact ${artifact.role} path is required`);
    }
    const canonicalPath = resolve(artifact.path);
    if (paths.has(canonicalPath)) {
      throw new Error(`duplicate artifact path: ${artifact.path}`);
    }
    paths.add(canonicalPath);
    const { digest, size } = measure(artifact.path);
    if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) {
      throw new Error(`artifact ${artifact.role} digest must be lowercase SHA-256`);
    }
    nonNegativeInteger(size, `artifact ${artifact.role} size`);
    return { role: artifact.role, platform: artifact.platform, size, digest };
  });

  const freshnessDays = config.freshnessDays ?? DEFAULT_FRESHNESS_DAYS;
  if (!Number.isSafeInteger(freshnessDays) || freshnessDays < 1 || freshnessDays > 90) {
    throw new Error("freshnessDays must be an integer from 1 through 90");
  }
  const issuedAt = Math.floor(now / 1000);

  return {
    manifestVersion: MANIFEST_VERSION,
    releaseVersion: config.releaseVersion,
    channel: config.channel,
    releaseOrdinal: config.releaseOrdinal,
    sourceCommit: config.sourceCommit,
    artifacts,
    schemaBaseline: config.schemaBaseline,
    migrationIds,
    minUpgradeFromOrdinal,
    rollbackEligibleOrdinals,
    revokedOrdinals,
    issuedAt,
    expiresAt: issuedAt + freshnessDays * 24 * 60 * 60,
  };
}

/**
 * Fixes key order and sorts ordinal sets so equivalent manifests produce the same
 * bytes for signing and reproducibility checks.
 */
export function serializeManifest(manifest) {
  const ordered = {
    manifestVersion: manifest.manifestVersion,
    releaseVersion: manifest.releaseVersion,
    channel: manifest.channel,
    releaseOrdinal: manifest.releaseOrdinal,
    sourceCommit: manifest.sourceCommit,
    artifacts: manifest.artifacts.map((artifact) => ({
      role: artifact.role,
      platform: artifact.platform,
      size: artifact.size,
      digest: artifact.digest,
    })),
    schemaBaseline: manifest.schemaBaseline,
    migrationIds: [...manifest.migrationIds],
    minUpgradeFromOrdinal: manifest.minUpgradeFromOrdinal,
    rollbackEligibleOrdinals: [...manifest.rollbackEligibleOrdinals].sort((a, b) => a - b),
    revokedOrdinals: [...manifest.revokedOrdinals].sort((a, b) => a - b),
    issuedAt: manifest.issuedAt,
    expiresAt: manifest.expiresAt,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Measures configured artifacts and writes unsigned manifest content for the separate signing stage. */
function main(argv) {
  const configIndex = argv.indexOf("--config");
  const outIndex = argv.indexOf("--out");
  if (configIndex < 0 || outIndex < 0) {
    console.error(
      "usage: node scripts/release-manifest.mjs --config <release.json> --out <manifest.json>",
    );
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(argv[configIndex + 1], "utf8"));
  const manifest = buildManifest(config);
  writeFileSync(argv[outIndex + 1], serializeManifest(manifest));
  console.log(
    `release manifest: ${manifest.releaseVersion} (${manifest.channel}, ordinal ${manifest.releaseOrdinal}), ${manifest.artifacts.length} artifact(s)`,
  );
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  main(process.argv.slice(2));
}
