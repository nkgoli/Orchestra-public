#!/usr/bin/env node

/**
 * Builds the closed P10-02 release invocation from a reviewed release policy and
 * explicit run identity. No ambient Git, environment, path, or credential is captured.
 */

import { readFileSync, writeFileSync } from "node:fs";

import { serializeReleaseMetadata } from "./release-metadata.mjs";
import { validateReleaseConfig } from "./windows-release.mjs";

const TEMPLATE_KEYS = [
  "releaseVersion",
  "channel",
  "releaseOrdinal",
  "schemaBaseline",
  "migrationIds",
  "minUpgradeFromOrdinal",
  "rollbackEligibleOrdinals",
  "revokedOrdinals",
  "freshnessDays",
  "timeRecovery",
  "msix",
];
const IDENTITY_KEYS = [
  "sourceCommit",
  "generatedAt",
  "builderId",
  "invocationId",
  "runtimePackBaseUrl",
  "msixDistributionBaseUrl",
];

/** Requires every declared field and rejects extras before combining release policy with run identity. */
function exactKeys(value, allowed, subject) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  const keys = Object.keys(value);
  const unknown = keys.filter((key) => !allowed.includes(key));
  const missing = allowed.filter((key) => !keys.includes(key));
  if (unknown.length > 0 || missing.length > 0) {
    throw new Error(`${subject} fields do not match the closed contract`);
  }
}

/** Combines the closed template and explicit identity, then validates the resulting release configuration. */
export function buildReleaseInvocation(template, identity) {
  exactKeys(template, TEMPLATE_KEYS, "release template");
  exactKeys(identity, IDENTITY_KEYS, "release identity");
  const invocation = { ...template, ...identity };
  validateReleaseConfig(invocation);
  return invocation;
}

/** Reads a required named CLI value and rejects a missing flag or trailing flag without a value. */
function argument(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) throw new Error(`missing ${name}`);
  return argv[index + 1];
}

/** Writes a validated invocation to a new output file without overwriting an existing release input. */
function main(argv) {
  const template = JSON.parse(readFileSync(argument(argv, "--template"), "utf8"));
  const invocation = buildReleaseInvocation(template, {
    sourceCommit: argument(argv, "--source-commit"),
    generatedAt: argument(argv, "--generated-at"),
    builderId: argument(argv, "--builder-id"),
    invocationId: argument(argv, "--invocation-id"),
    runtimePackBaseUrl: argument(argv, "--runtime-pack-base-url"),
    msixDistributionBaseUrl: argument(argv, "--msix-distribution-base-url"),
  });
  writeFileSync(argument(argv, "--output"), serializeReleaseMetadata(invocation), { flag: "wx" });
  process.stdout.write(
    `release invocation: ${invocation.releaseVersion} (${invocation.channel}, ordinal ${invocation.releaseOrdinal})\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release invocation refused — ${error.message}\n`);
    process.exitCode = 1;
  }
}
