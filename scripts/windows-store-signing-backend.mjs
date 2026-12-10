/**
 * P10-02 Windows signing adapter.
 *
 * The private key stays in the Windows certificate provider selected by thumbprint. This
 * module never accepts a PFX path or password. SignTool signs native artifacts first; only
 * after their bytes are final may the release manifest be generated and sealed with a
 * detached PKCS#7 signature.
 */

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, win32 } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const THUMBPRINT = /^[0-9a-f]{40}$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
// ADR-329: MSIX replaces the retired MSI installer.
const NATIVE_EXTENSION = /\.(?:exe|msix|dll)$/iu;
const PKCS7_DATA_OID = "1.2.840.113549.1.7.1";

/** Exposes signing failure categories without forwarding certificate-provider command output. */
export class WindowsSigningError extends Error {

  /** Stores the stable failure code as both the public message and typed code. */
  constructor(code) {
    super(code);
    this.name = "WindowsSigningError";
    this.code = code;
  }
}

/** Hashes the current artifact bytes for signing receipts and mutation checks. */
async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** Validates Windows signing settings and attaches the parsed certificate pin set. */
function validateCommon(options) {
  if (options.platform !== "win32") throw new WindowsSigningError("WINDOWS_SIGNING_REQUIRED");
  if (!THUMBPRINT.test(options.certificateRef ?? "")) {
    throw new WindowsSigningError("SIGNING_CERTIFICATE_REF_INVALID");
  }
  if (typeof options.timestampUrl !== "string" || !options.timestampUrl.startsWith("https://")) {
    throw new WindowsSigningError("SIGNING_TIMESTAMP_URL_INVALID");
  }
  if (win32.basename(options.signtoolPath ?? "").toLowerCase() !== "signtool.exe") {
    throw new WindowsSigningError("SIGNTOOL_PATH_INVALID");
  }
  if (
    typeof options.publisher !== "string" ||
    options.publisher.length === 0 ||
    options.publisher.length > 128 ||
    /[\r\n\0]/u.test(options.publisher)
  ) {
    throw new WindowsSigningError("SIGNING_PUBLISHER_INVALID");
  }
  const pins = options.certificateSha256Pins?.split(",") ?? [];
  if (
    pins.length < 1 ||
    pins.length > 2 ||
    pins.some((pin) => !SHA256.test(pin)) ||
    new Set(pins).size !== pins.length
  ) {
    throw new WindowsSigningError("SIGNING_CERTIFICATE_PINS_INVALID");
  }
  options.parsedCertificatePins = pins;
}

/** Validates unique native artifact roles and resolves their filesystem paths. */
function validateNativeArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new WindowsSigningError("NATIVE_SIGNING_PLAN_EMPTY");
  }
  const roles = new Set();
  return artifacts.map((artifact) => {
    if (
      artifact === null ||
      typeof artifact !== "object" ||
      Object.keys(artifact).some((key) => !["role", "path"].includes(key)) ||
      !ROLE.test(artifact.role ?? "") ||
      roles.has(artifact.role) ||
      typeof artifact.path !== "string" ||
      !NATIVE_EXTENSION.test(artifact.path)
    ) {
      throw new WindowsSigningError("NATIVE_SIGNING_PLAN_INVALID");
    }
    roles.add(artifact.role);
    return { role: artifact.role, path: resolve(artifact.path) };
  });
}

/** Executes a hidden signing command and replaces command failures with a content-free error code. */
async function safeRun(run, executable, args) {
  try {
    await run(executable, args, { windowsHide: true, maxBuffer: 1024 * 1024 });
  } catch {
    // Never echo SignTool output: signing providers can include account or container data.
    throw new WindowsSigningError("SIGNTOOL_FAILED");
  }
}

/** Reads a valid Authenticode signer identity and timestamp presence through a bounded PowerShell response. */
async function inspectAuthenticode(path) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$signature=Get-AuthenticodeSignature -LiteralPath $args[0]",
    "if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { throw 'invalid' }",
    "$identity=[ordered]@{certificateSha256=$signature.SignerCertificate.GetCertHashString('SHA256').ToLowerInvariant();publisher=$signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false);timestamped=($null -ne $signature.TimeStamperCertificate)}",
    "$identity | ConvertTo-Json -Compress",
  ].join("; ");
  try {
    const { stdout } = await execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script, path],
      { windowsHide: true, maxBuffer: 32 * 1024 },
    );
    const identity = JSON.parse(stdout);
    if (
      identity === null ||
      typeof identity !== "object" ||
      !SHA256.test(identity.certificateSha256 ?? "") ||
      typeof identity.publisher !== "string" ||
      typeof identity.timestamped !== "boolean"
    ) {
      throw new Error("invalid identity");
    }
    return identity;
  } catch {
    throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_UNAVAILABLE");
  }
}

/** Checks the detached signature against exact content bytes and returns signer identity plus timestamp-attribute presence. */
async function verifyAndInspectDetachedPkcs7(contentPath, signaturePath) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$content=[System.Security.Cryptography.Pkcs.ContentInfo]::new([System.IO.File]::ReadAllBytes($args[0]))",
    "$cms=[System.Security.Cryptography.Pkcs.SignedCms]::new($content,$true)",
    "$cms.Decode([System.IO.File]::ReadAllBytes($args[1]))",
    "$cms.CheckSignature($true)",
    "if ($cms.SignerInfos.Count -ne 1 -or $null -eq $cms.SignerInfos[0].Certificate) { throw 'invalid' }",
    "$timestampOids=@('1.2.840.113549.1.9.6','1.2.840.113549.1.9.16.2.14')",
    "$timestamped=@($cms.SignerInfos[0].UnsignedAttributes | Where-Object { $timestampOids -contains $_.Oid.Value }).Count -gt 0",
    "$certificate=$cms.SignerInfos[0].Certificate",
    "$identity=[ordered]@{certificateSha256=$certificate.GetCertHashString('SHA256').ToLowerInvariant();publisher=$certificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false);timestamped=$timestamped}",
    "$identity | ConvertTo-Json -Compress",
  ].join("; ");
  try {
    const { stdout } = await execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script, contentPath, signaturePath],
      { windowsHide: true, maxBuffer: 32 * 1024 },
    );
    const identity = JSON.parse(stdout);
    if (
      identity === null ||
      typeof identity !== "object" ||
      !SHA256.test(identity.certificateSha256 ?? "") ||
      typeof identity.publisher !== "string" ||
      typeof identity.timestamped !== "boolean"
    ) {
      throw new Error("invalid identity");
    }
    return identity;
  } catch {
    throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_UNAVAILABLE");
  }
}

/** Requires a timestamp and the configured publisher and certificate pin after signature inspection. */
async function requireSignedIdentity(settings, path, inspect = settings.inspect) {
  const identity = await inspect(path);
  if (identity.timestamped !== true) {
    throw new WindowsSigningError("SIGNED_TIMESTAMP_MISSING");
  }
  if (
    identity.publisher !== settings.publisher ||
    !settings.parsedCertificatePins.includes(identity.certificateSha256)
  ) {
    throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_MISMATCH");
  }
  return identity;
}

/** Selects the certificate by thumbprint in the user or machine store without exporting its private key. */
function certificateArgs(options) {
  return [
    "/sha1",
    options.certificateRef,
    ...(options.machineStore ? ["/sm"] : []),
  ];
}

/** Signs and verifies each native artifact, requires one signer identity, and hashes the final signed bytes. */
export async function signNativeArtifacts(plan, options = {}) {
  const settings = {
    platform: options.platform ?? process.platform,
    run: options.run ?? execFile,
    inspect: options.inspect ?? inspectAuthenticode,
    ...options,
  };
  validateCommon(settings);
  const artifacts = validateNativeArtifacts(plan?.artifacts);
  let signingIdentity;
  for (const artifact of artifacts) {
    await safeRun(settings.run, settings.signtoolPath, [
      "sign",
      "/q",
      "/fd",
      "SHA256",
      "/td",
      "SHA256",
      "/tr",
      settings.timestampUrl,
      ...certificateArgs(settings),
      artifact.path,
    ]);
    await safeRun(settings.run, settings.signtoolPath, [
      "verify",
      "/q",
      "/pa",
      "/all",
      "/tw",
      artifact.path,
    ]);
    const identity = await requireSignedIdentity(settings, artifact.path);
    signingIdentity ??= identity;
    if (
      identity.publisher !== signingIdentity.publisher ||
      identity.certificateSha256 !== signingIdentity.certificateSha256
    ) {
      throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_MISMATCH");
    }
  }
  return {
    outcome: "nativeSigned",
    publisher: signingIdentity.publisher,
    certificateSha256: signingIdentity.certificateSha256,
    artifacts: await Promise.all(
      artifacts.map(async (artifact) => ({
        role: artifact.role,
        digest: await sha256File(artifact.path),
      })),
    ),
  };
}

/** Signs and timestamps exact content bytes, verifies the detached result, and rejects content changes during signing. */
async function signDetachedPkcs7(
  contentPath,
  signatureDirectory,
  settings,
  changedCode = "DETACHED_CONTENT_CHANGED_DURING_SIGNING",
) {
  const absoluteContentPath = resolve(contentPath);
  const contentBytes = await readFile(absoluteContentPath);
  if (contentBytes.length === 0) {
    throw new WindowsSigningError("DETACHED_CONTENT_EMPTY");
  }
  const expectedContentDigest = createHash("sha256").update(contentBytes).digest("hex");
  await mkdir(resolve(signatureDirectory), { recursive: true });
  await safeRun(settings.run, settings.signtoolPath, [
    "sign",
    "/q",
    "/fd",
    "SHA256",
    ...certificateArgs(settings),
    "/p7",
    resolve(signatureDirectory),
    "/p7ce",
    "DetachedSignedData",
    "/p7co",
    PKCS7_DATA_OID,
    absoluteContentPath,
  ]);
  const signaturePath = join(
    resolve(signatureDirectory),
    `${basename(absoluteContentPath)}.p7`,
  );
  await safeRun(settings.run, settings.signtoolPath, [
    "timestamp",
    "/q",
    "/p7",
    "/tr",
    settings.timestampUrl,
    "/td",
    "SHA256",
    signaturePath,
  ]);
  await safeRun(settings.run, settings.signtoolPath, [
    "verify",
    "/q",
    "/p7",
    "/tw",
    signaturePath,
  ]);
  const identity = await requireSignedIdentity(
    settings,
    signaturePath,
    (path) => settings.inspectDetached(absoluteContentPath, path),
  );
  if ((await sha256File(absoluteContentPath)) !== expectedContentDigest) {
    throw new WindowsSigningError(changedCode);
  }
  return {
    ...identity,
    contentDigest: expectedContentDigest,
    signaturePath,
    signatureDigest: await sha256File(signaturePath),
  };
}

/** Validates the dedicated recovery-statement plan before invoking detached signing. */
export async function signTimeRecoveryStatement(plan, options = {}) {
  const settings = {
    platform: options.platform ?? process.platform,
    run: options.run ?? execFile,
    inspect: options.inspect ?? inspectAuthenticode,
    inspectDetached: options.inspectDetached ?? verifyAndInspectDetachedPkcs7,
    ...options,
  };
  validateCommon(settings);
  if (
    plan === null ||
    typeof plan !== "object" ||
    Object.keys(plan).some((key) => !["statementPath", "signatureDirectory"].includes(key)) ||
    basename(plan.statementPath ?? "") !== "trusted-time-recovery.json" ||
    typeof plan.signatureDirectory !== "string"
  ) {
    throw new WindowsSigningError("TIME_RECOVERY_SIGNING_PLAN_INVALID");
  }
  return signDetachedPkcs7(plan.statementPath, plan.signatureDirectory, settings);
}

/** Creates a manifest signer with injectable command and inspection ports for certificate-free tests. */
export function createWindowsStoreSigningBackend(options = {}) {
  const settings = {
    platform: options.platform ?? process.platform,
    run: options.run ?? execFile,
    inspect: options.inspect ?? inspectAuthenticode,
    inspectDetached: options.inspectDetached ?? verifyAndInspectDetachedPkcs7,
    ...options,
  };
  return {
    /** Verifies planned native bytes against the manifest, seals its content, and requires the same pinned signer throughout. */
    async sign({ manifest, certificateRef, artifacts, signingPlan }) {
      const complete = { ...settings, certificateRef };
      validateCommon(complete);
      if (
        signingPlan === null ||
        typeof signingPlan !== "object" ||
        typeof signingPlan.manifestPath !== "string" ||
        typeof signingPlan.signatureDirectory !== "string"
      ) {
        throw new WindowsSigningError("MANIFEST_SIGNING_PLAN_INVALID");
      }
      const nativeArtifacts = validateNativeArtifacts(signingPlan.artifacts);
      const byRole = new Map(nativeArtifacts.map((artifact) => [artifact.role, artifact]));
      const artifactRoles = new Set(artifacts.map((artifact) => artifact.role));
      if (nativeArtifacts.some(({ role }) => !artifactRoles.has(role))) {
        throw new WindowsSigningError("SIGNED_ARTIFACT_NOT_IN_MANIFEST");
      }
      let signingIdentity;
      for (const artifact of artifacts) {
        const planned = byRole.get(artifact.role);
        if (planned === undefined) continue;

        const measuredSize = (await stat(planned.path)).size;
        const measuredDigest = await sha256File(planned.path);
        if (
          measuredSize !== artifact.size ||
          !SHA256.test(artifact.digest) ||
          measuredDigest !== artifact.digest
        ) {
          throw new WindowsSigningError("SIGNED_ARTIFACT_MANIFEST_MISMATCH");
        }
        await safeRun(complete.run, complete.signtoolPath, [
          "verify",
          "/q",
          "/pa",
          "/all",
          "/tw",
          planned.path,
        ]);
        const identity = await requireSignedIdentity(complete, planned.path);
        signingIdentity ??= identity;
        if (
          identity.publisher !== signingIdentity.publisher ||
          identity.certificateSha256 !== signingIdentity.certificateSha256
        ) {
          throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_MISMATCH");
        }
      }
      if (nativeArtifacts.some(({ role }) => !manifest.artifacts.some((item) => item.role === role))) {
        throw new WindowsSigningError("SIGNED_ARTIFACT_NOT_IN_MANIFEST");
      }

      const detached = await signDetachedPkcs7(
        signingPlan.manifestPath,
        signingPlan.signatureDirectory,
        complete,
        "MANIFEST_CHANGED_DURING_SIGNING",
      );
      if (
        detached.publisher !== signingIdentity.publisher ||
        detached.certificateSha256 !== signingIdentity.certificateSha256
      ) {
        throw new WindowsSigningError("SIGNED_CERTIFICATE_IDENTITY_MISMATCH");
      }
      return {
        publisher: complete.publisher,
        certificateRef: complete.certificateRef.toLowerCase(),
        certificateSha256: signingIdentity.certificateSha256,
        manifestDigest: detached.contentDigest,
        signaturePath: detached.signaturePath,
        signatureDigest: detached.signatureDigest,
        nativeArtifactRoles: nativeArtifacts.map(({ role }) => role).sort(),
      };
    },
  };
}
