#!/usr/bin/env node

/**
 * ADR-025 §2/§6 — fail-closed release signing.
 *
 * This module enforces the channel policy and invokes the concrete Windows certificate-store
 * adapter. P0-22 still owns provisioning the non-exportable certificate and protected runner;
 * no key material, PFX path, password, or unsigned release fallback is accepted here.
 *
 * Canary and stable require a signing credential and reject unsigned overrides (§8).
 */

import { readFileSync } from "node:fs";

import {
  WindowsSigningError,
  createWindowsStoreSigningBackend,
  signNativeArtifacts,
} from "./windows-store-signing-backend.mjs";

export const SIGNING_REQUIRED_CHANNELS = new Set(["canary", "stable"]);

export const SigningOutcome = {
  Signed: "signed",
  SkippedDevelopment: "skippedDevelopment",
};

/** Carries a stable release-signing refusal code across policy and backend failures. */
export class SigningRefused extends Error {

  /** Attaches the refusal code and optional bounded backend detail. */
  constructor(code, detail) {
    super(`${code}${detail === undefined ? "" : `: ${detail}`}`);
    this.name = "SigningRefused";
    this.code = code;
  }
}

/**
 * Decide what must happen for this manifest, given the credentials actually available.
 *
 * Pure: takes the manifest and an environment description, returns a decision or throws.
 * That keeps the fail-closed rule testable without a certificate.
 */
export function decideSigning(manifest, environment) {
  const channel = manifest?.channel;
  if (typeof channel !== "string") {
    throw new SigningRefused("MANIFEST_MALFORMED", "channel");
  }

  const required = SIGNING_REQUIRED_CHANNELS.has(channel);
  const hasCredential =
    typeof environment.certificateRef === "string" &&
    environment.certificateRef.length > 0;

  if (required && !hasCredential) {
    // Required-channel signing cannot proceed without a credential reference.
    throw new SigningRefused("SIGNING_CREDENTIAL_UNAVAILABLE", channel);
  }

  if (required && environment.allowUnsigned === true) {
    // No override exists for release channels, even if one is requested.
    throw new SigningRefused("UNSIGNED_OVERRIDE_REFUSED", channel);
  }

  if (!required && !hasCredential) {
    return { outcome: SigningOutcome.SkippedDevelopment, channel };
  }

  return { outcome: SigningOutcome.Signed, channel };
}

/**
 * Registration keeps the policy independently testable while the production entry point
 * admits only the reviewed Windows certificate-store backend.
 */
const backends = new Map();

/** Registers a named signing adapter so policy tests can inject a backend without a certificate. */
export function registerSigningBackend(name, backend) {
  backends.set(name, backend);
}

/** Applies channel policy, invokes the selected backend, and validates the returned publisher, pins, and digests. */
export async function signRelease(manifest, environment) {
  const decision = decideSigning(manifest, environment);
  if (decision.outcome === SigningOutcome.SkippedDevelopment) {
    return decision;
  }

  const backend = backends.get(environment.backend);
  if (backend === undefined) {
    // A signing decision requires the selected backend to be available.
    throw new SigningRefused("SIGNING_BACKEND_UNAVAILABLE", environment.backend);
  }
  try {
    const receipt = await backend.sign({
      manifest,
      certificateRef: environment.certificateRef,
      artifacts: manifest.artifacts,
      signingPlan: environment.signingPlan,
    });
    if (
      receipt === null ||
      typeof receipt !== "object" ||
      receipt.publisher !== environment.publisher ||
      typeof receipt.certificateSha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(receipt.certificateSha256) ||
      (typeof environment.certificateSha256Pins === "string" &&
        !environment.certificateSha256Pins.split(",").includes(receipt.certificateSha256)) ||
      typeof receipt.manifestDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(receipt.manifestDigest) ||
      typeof receipt.signatureDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(receipt.signatureDigest)
    ) {
      throw new SigningRefused("SIGNING_RECEIPT_INVALID", decision.channel);
    }
    return { ...decision, receipt };
  } catch (error) {
    if (error instanceof SigningRefused) throw error;
    const detail = error instanceof WindowsSigningError ? error.code : environment.backend;
    throw new SigningRefused("SIGNING_BACKEND_FAILED", detail);
  }
}

/** Projects configured certificate-store and timestamp settings into the Windows signing adapter. */
function windowsSigningOptions(environment) {
  return {
    certificateRef: environment.certificateRef,
    publisher: environment.publisher,
    signtoolPath: process.env.ORCHESTRA_SIGNTOOL_PATH,
    timestampUrl: process.env.ORCHESTRA_SIGNING_TIMESTAMP_URL,
    certificateSha256Pins: process.env.ORCHESTRA_RELEASE_STABLE_CERT_SHA256,
    machineStore: process.env.ORCHESTRA_SIGNING_MACHINE_STORE === "1",
  };
}

/** Selects native-artifact or manifest signing from the explicit CLI plan and configured Windows backend. */
async function main(argv) {
  const nativePlanIndex = argv.indexOf("--native-plan");
  const environment = {
    certificateRef: process.env.ORCHESTRA_SIGNING_CERT_REF,
    backend: process.env.ORCHESTRA_SIGNING_BACKEND,
    publisher: process.env.ORCHESTRA_SIGNING_PUBLISHER,
    certificateSha256Pins: process.env.ORCHESTRA_RELEASE_STABLE_CERT_SHA256,
    allowUnsigned: process.env.ORCHESTRA_ALLOW_UNSIGNED === "1",
  };
  if (nativePlanIndex >= 0) {
    try {
      if (environment.backend !== "windowsCertStore") {
        throw new SigningRefused("SIGNING_BACKEND_UNAVAILABLE", environment.backend);
      }
      const plan = JSON.parse(readFileSync(argv[nativePlanIndex + 1], "utf8"));
      const receipt = await signNativeArtifacts(plan, windowsSigningOptions(environment));
      console.log(`native release artifacts signed: ${receipt.artifacts.length}`);
      return;
    } catch (error) {
      if (error instanceof SigningRefused || error instanceof WindowsSigningError) {
        console.error(`release signing refused — ${error.message}`);
        process.exitCode = 1;
        return;
      }
      throw error;
    }
  }

  const manifestIndex = argv.indexOf("--manifest");
  const planIndex = argv.indexOf("--plan");
  if (manifestIndex < 0) {
    console.error(
      "usage: node scripts/sign-release.mjs --manifest <manifest.json> --plan <signing-plan.json>",
    );
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(argv[manifestIndex + 1], "utf8"));
  environment.signingPlan =
    planIndex < 0 ? undefined : JSON.parse(readFileSync(argv[planIndex + 1], "utf8"));
  if (environment.backend === "windowsCertStore") {
    registerSigningBackend(
      "windowsCertStore",
      createWindowsStoreSigningBackend(windowsSigningOptions(environment)),
    );
  }

  try {
    const decision = await signRelease(manifest, environment);
    if (decision.outcome === SigningOutcome.SkippedDevelopment) {
      console.log(
        `signing skipped: channel "${decision.channel}" is a development channel and no certificate is configured`,
      );
      process.exit(0);
    }
    console.log(`release signed for channel "${decision.channel}"`);
  } catch (error) {
    if (error instanceof SigningRefused) {
      console.error(`release signing refused — ${error.message}`);
      console.error(
        "This is P0-22. A release channel cannot fall back to an unsigned artifact (ADR-025 §8).",
      );
      process.exit(1);
    }
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  await main(process.argv.slice(2));
}
