#!/usr/bin/env node

/**
 * P10-02 / ADR-025 §7 — deterministic SPDX SBOM and SLSA-style provenance.
 *
 * This module intentionally accepts explicit inputs. It never captures the ambient
 * environment, command line, repository path, credentials, or build output: release
 * evidence may identify the reviewed source and builder, but must not leak the machine
 * that produced it.
 */

import { readFileSync, writeFileSync } from "node:fs";

const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

/** Normalizes and bounds a dependency identity for use as an SPDX identifier. */
function spdxId(value) {
  const normalized = value.replace(/[^A-Za-z0-9.-]/gu, "-").replace(/-+/gu, "-");
  return `SPDXRef-${normalized.slice(0, 120)}`;
}

/** Checks public release identity fields against the bounded token grammar. */
function requiredToken(value, name) {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new Error(`${name} is invalid`);
  }
  return value;
}

/** Extracts package identity and checksum fields from Cargo lockfile package blocks. */
function parseCargoPackages(cargoLock) {
  const packages = [];
  for (const block of cargoLock.split(/^\[\[package\]\]\s*$/mu).slice(1)) {

    /** Reads one quoted scalar from the current Cargo package block. */
    const field = (name) => block.match(new RegExp(`^${name} = "([^"]+)"$`, "mu"))?.[1];
    const name = field("name");
    const version = field("version");
    if (name === undefined || version === undefined) continue;
    packages.push({
      ecosystem: "cargo",
      name,
      version,
      checksum: field("checksum"),
    });
  }
  return packages;
}

/** Extracts versioned packages from npm lockfile v3 entries, using installation paths only to infer missing names. */
function parseNpmPackages(packageLock) {
  const lock = JSON.parse(packageLock);
  if (lock === null || typeof lock !== "object" || lock.lockfileVersion < 3) {
    throw new Error("npm lockfile v3 or newer is required");
  }
  if (lock.packages === null || typeof lock.packages !== "object") {
    throw new Error("npm lockfile packages are required");
  }
  const packages = [];
  for (const [path, descriptor] of Object.entries(lock.packages)) {
    if (path === "" || descriptor === null || typeof descriptor !== "object") continue;
    const name = descriptor.name ?? path.split("node_modules/").at(-1);
    if (typeof name !== "string" || typeof descriptor.version !== "string") continue;
    packages.push({
      ecosystem: "npm",
      name,
      version: descriptor.version,
      checksum: descriptor.integrity,
      license: typeof descriptor.license === "string" ? descriptor.license : undefined,
    });
  }
  return packages;
}

/** Builds an ordered dependency inventory from the supplied lockfiles and rejects duplicate ecosystem/name/version identities. */
export function generateSpdxSbom({ sourceCommit, generatedAt, npmLock, cargoLock }) {
  if (!SHA_PATTERN.test(sourceCommit)) throw new Error("sourceCommit is invalid");
  const created = new Date(generatedAt).toISOString();
  const components = [...parseNpmPackages(npmLock), ...parseCargoPackages(cargoLock)].sort(
    (left, right) =>
      left.ecosystem.localeCompare(right.ecosystem) ||
      left.name.localeCompare(right.name) ||
      left.version.localeCompare(right.version),
  );
  const seen = new Set();
  const packages = components.map((component) => {
    const key = `${component.ecosystem}:${component.name}@${component.version}`;
    if (seen.has(key)) throw new Error(`duplicate dependency identity: ${key}`);
    seen.add(key);
    const packageId = spdxId(key);
    const checksums = [];
    if (component.ecosystem === "cargo" && DIGEST_PATTERN.test(component.checksum ?? "")) {
      checksums.push({ algorithm: "SHA256", checksumValue: component.checksum });
    }
    return {
      SPDXID: packageId,
      name: component.name,
      versionInfo: component.version,
      downloadLocation: "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: component.license ?? "NOASSERTION",
      licenseDeclared: component.license ?? "NOASSERTION",
      copyrightText: "NOASSERTION",
      externalRefs: [
        {
          referenceCategory: "PACKAGE-MANAGER",
          referenceType: "purl",
          referenceLocator: `pkg:${component.ecosystem}/${encodeURIComponent(component.name)}@${encodeURIComponent(component.version)}`,
        },
      ],
      ...(checksums.length === 0 ? {} : { checksums }),
    };
  });

  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `Orchestra-${sourceCommit.slice(0, 12)}`,
    documentNamespace: `https://orchestra.invalid/spdx/${sourceCommit}`,
    creationInfo: {
      created,
      creators: ["Tool: Orchestra-release-metadata-v1"],
    },
    documentDescribes: packages.map((entry) => entry.SPDXID),
    packages,
  };
}

/** Builds a provenance statement from explicit source, builder, and artifact digests without claiming observed build timing. */
export function generateProvenance({
  sourceCommit,
  builderId,
  invocationId,
  generatedAt,
  channel,
  releaseOrdinal,
  artifacts,
}) {
  if (!SHA_PATTERN.test(sourceCommit)) throw new Error("sourceCommit is invalid");
  requiredToken(builderId, "builderId");
  requiredToken(invocationId, "invocationId");
  requiredToken(channel, "channel");
  if (!Number.isSafeInteger(releaseOrdinal) || releaseOrdinal < 0) {
    throw new Error("releaseOrdinal is invalid");
  }
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error("provenance artifacts are required");
  }
  const roles = new Set();
  const subject = artifacts
    .map((artifact) => {
      requiredToken(artifact.role, "artifact role");
      if (roles.has(artifact.role)) throw new Error(`duplicate artifact role: ${artifact.role}`);
      roles.add(artifact.role);
      if (!DIGEST_PATTERN.test(artifact.digest)) {
        throw new Error(`artifact ${artifact.role} digest is invalid`);
      }
      return { name: artifact.role, digest: { sha256: artifact.digest } };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const instant = new Date(generatedAt).toISOString();
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject,
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://orchestra.invalid/build/windows-release/v1",
        externalParameters: { channel, releaseOrdinal },
        internalParameters: {},
        resolvedDependencies: [
          {
            uri: "git+https://github.com/nkgoli/Orchestra-public",
            digest: { gitCommit: sourceCommit },
          },
        ],
      },
      runDetails: {
        builder: { id: builderId },
        metadata: {
          invocationId,
          startedOn: instant,
          finishedOn: instant,
        },
      },
    },
  };
}

/** Emits the supplied metadata as indented JSON with a final newline. */
export function serializeReleaseMetadata(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Reads a required named CLI value and rejects a missing flag or trailing flag without a value. */
function argument(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) throw new Error(`missing ${name}`);
  return argv[index + 1];
}

/** Reads explicit lockfile and release inputs, then writes the SBOM and provenance documents. */
function main(argv) {
  const configPath = argument(argv, "--config");
  const sbomPath = argument(argv, "--sbom-out");
  const provenancePath = argument(argv, "--provenance-out");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const npmLock = readFileSync(config.npmLockPath, "utf8");
  const cargoLock = readFileSync(config.cargoLockPath, "utf8");
  const sbom = generateSpdxSbom({ ...config, npmLock, cargoLock });
  const provenance = generateProvenance(config);
  writeFileSync(sbomPath, serializeReleaseMetadata(sbom));
  writeFileSync(provenancePath, serializeReleaseMetadata(provenance));
  process.stdout.write(
    `release metadata: ${sbom.packages.length} dependency package(s), ${provenance.subject.length} artifact subject(s)\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release metadata refused — ${error.message}\n`);
    process.exitCode = 1;
  }
}
