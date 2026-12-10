#!/usr/bin/env node

/**
 * ADR-329 — MSIX packaging for the Microsoft Store and the direct download.
 *
 * A package holds exactly what the core installer held, beside the desktop executable, so
 * release-trust verification of the installed payload is unchanged. Rendering the package
 * manifest, the App Installer file and the layout is plain Node; MakeAppx (Windows SDK) runs
 * only on the Windows release host. Development builds write the same layout with the
 * Development identity and register it in Developer Mode instead of packing it.
 */

import { constants } from "node:fs";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stageDevelopmentRuntimeInstallMedia } from "./stage-development-runtime-install-media.mjs";

/** Windows 10 version 2004 and later. */
export const MIN_WINDOWS_VERSION = "10.0.19041.0";
export const MAX_VERSION_TESTED = "10.0.26100.0";
export const APPLICATION_ID = "App";
export const DESKTOP_EXECUTABLE = "orchestra-app.exe";
export const APP_INSTALLER_FILE = "Orchestra.appinstaller";
export const INSTALL_GUIDE_FILE = "Install-Windows.md";

/** The Development package's identity; it never shares a package identity with a release. */
export const DEVELOPMENT_IDENTITY = Object.freeze({
  identityName: "Orchestra.Desktop.Development",
  publisher: "CN=Orchestra Development",
  publisherDisplayName: "Orchestra Development",
});

/** Every file beside the desktop executable, by release role. Absent trust documents are empty files. */
export const PACKAGE_FILES = Object.freeze([
  { role: "desktop", file: DESKTOP_EXECUTABLE },
  { role: "sidecar", file: "orchestra-sidecar.exe" },
  { role: "previewNode", file: "orchestra-preview-node.exe" },
  { role: "runner", file: "orchestra-runner.exe" },
  { role: "agentNode", file: "orchestra-agent-node.exe" },
  { role: "agentRuntimeManifest", file: "agent-runtime-manifest.json" },
  { role: "installedPayloadManifest", file: "installed-payload-manifest.json" },
  { role: "installedPayloadManifestSignature", file: "installed-payload-manifest.json.p7" },
  { role: "trustedTimeRecovery", file: "trusted-time-recovery.json" },
  { role: "trustedTimeRecoverySignature", file: "trusted-time-recovery.json.p7" },
]);

/**
 * Store and tile images from the app's icon set, placed under assets\. No large tile: Windows
 * accepts one only beside a wide tile, which the icon set does not have.
 */
export const PACKAGE_ASSETS = Object.freeze([
  "StoreLogo.png",
  "Square44x44Logo.png",
  "Square71x71Logo.png",
  "Square150x150Logo.png",
]);

const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/u;
const PUBLISHER = /^CN=[^\r\n\0<>]{1,8188}$/u;
const DISPLAY_TEXT = /^[^\r\n\0<>]{1,256}$/u;

/** Rejects undeclared fields; each value is validated by the caller. */
function exactKeys(value, allowed, subject) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  const keys = Object.keys(value);
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new Error(`${subject} fields do not match the closed contract`);
  }
}

/** An MSIX identity: package name, the exact certificate or Partner Center publisher, and its display name. */
export function validateMsixIdentity(identity, subject = "MSIX identity") {
  exactKeys(identity, ["identityName", "publisher", "publisherDisplayName"], subject);
  if (!IDENTITY_NAME.test(identity.identityName)) throw new Error(`${subject} identityName is invalid`);
  if (typeof identity.publisher !== "string" || !PUBLISHER.test(identity.publisher)) {
    throw new Error(`${subject} publisher must be the certificate subject, starting with CN=`);
  }
  if (typeof identity.publisherDisplayName !== "string" || !DISPLAY_TEXT.test(identity.publisherDisplayName)) {
    throw new Error(`${subject} publisherDisplayName is invalid`);
  }
  return identity;
}

/**
 * The CN of an MSIX Publisher, unquoted. SignTool signs a package only with the certificate whose
 * subject is its Publisher, and the signing settings name that certificate by this value.
 */
export function publisherCommonName(publisher) {
  const value = String(publisher).slice("CN=".length);
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    return end < 0 ? "" : value.slice(1, end);
  }
  const comma = value.indexOf(",");
  return (comma < 0 ? value : value.slice(0, comma)).trim();
}

/** The release's packaging policy: the direct-download identity, and the Store identity once Partner Center reserves it. */
export function validateMsixPolicy(policy) {
  exactKeys(policy, ["direct", "store"], "MSIX policy");
  validateMsixIdentity(policy.direct, "MSIX direct identity");
  if (policy.store !== null) {
    validateMsixIdentity(policy.store, "MSIX Store identity");
    if (policy.store.identityName === policy.direct.identityName) {
      throw new Error("the Store and direct packages need different identities");
    }
  }
  return policy;
}

/** MSIX versions are four numbers up to 65535, and the Store needs the last to be 0. */
export function msixVersion(releaseVersion) {
  const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-[0-9A-Za-z.-]+)?$/u.exec(releaseVersion ?? "");
  const parts = match?.slice(1, 4).map(Number);
  if (parts === undefined || parts.some((part) => part > 65535)) throw new Error("MSIX_VERSION_INVALID");
  return `${parts.join(".")}.0`;
}

/** The stable direct-download folder: exact HTTPS, no credentials, port, query or fragment, ending in "/". */
export function validateDistributionBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("msixDistributionBaseUrl must be an exact HTTPS directory URL");
  }
  if (
    url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" ||
    url.search !== "" || url.hash !== "" || !url.pathname.endsWith("/") || url.href !== value
  ) {
    throw new Error("msixDistributionBaseUrl must be an exact HTTPS directory URL");
  }
  return value;
}

/** The version-specific package file name published for the direct download. */
export function directPackageFileName(releaseVersion) {
  msixVersion(releaseVersion);
  return `Orchestra-${releaseVersion}-x64.msix`;
}

/** The App Installer file stays at one address; each package lives in its own version folder. */
export function distributionUris(baseUrl, releaseVersion) {
  validateDistributionBaseUrl(baseUrl);
  return {
    appInstallerUri: new URL(APP_INSTALLER_FILE, baseUrl).href,
    packageUri: new URL(`${encodeURIComponent(releaseVersion)}/${directPackageFileName(releaseVersion)}`, baseUrl).href,
  };
}

const escapeXml = (value) => String(value)
  .replace(/&/gu, "&amp;")
  .replace(/</gu, "&lt;")
  .replace(/>/gu, "&gt;")
  .replace(/"/gu, "&quot;")
  .replace(/'/gu, "&apos;");

/** A full-trust desktop package for Windows 10 2004 and later, launched through the desktop executable. */
export function renderAppxManifest({ identity, version, displayName, description }) {
  validateMsixIdentity(identity);
  if (!/^\d+\.\d+\.\d+\.0$/u.test(version ?? "")) throw new Error("MSIX_VERSION_INVALID");
  for (const text of [displayName, description]) {
    if (typeof text !== "string" || !DISPLAY_TEXT.test(text)) throw new Error("MSIX display text is invalid");
  }
  const name = escapeXml(displayName);
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap rescap">
  <Identity Name="${escapeXml(identity.identityName)}" Publisher="${escapeXml(identity.publisher)}" Version="${version}" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>${name}</DisplayName>
    <PublisherDisplayName>${escapeXml(identity.publisherDisplayName)}</PublisherDisplayName>
    <Logo>assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="${MIN_WINDOWS_VERSION}" MaxVersionTested="${MAX_VERSION_TESTED}" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="${APPLICATION_ID}" Executable="${DESKTOP_EXECUTABLE}" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="${name}" Description="${escapeXml(description)}" BackgroundColor="transparent"
        Square150x150Logo="assets\\Square150x150Logo.png" Square44x44Logo="assets\\Square44x44Logo.png">
        <uap:DefaultTile Square71x71Logo="assets\\Square71x71Logo.png" />
      </uap:VisualElements>
    </Application>
  </Applications>
  <Capabilities>
    <Capability Name="internetClient" />
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>
</Package>
`;
}

/** The App Installer file: Windows checks it each time Orchestra starts and installs a newer package in the background. */
export function renderAppInstaller({ identity, version, appInstallerUri, packageUri }) {
  validateMsixIdentity(identity);
  if (!/^\d+\.\d+\.\d+\.0$/u.test(version ?? "")) throw new Error("MSIX_VERSION_INVALID");
  for (const uri of [appInstallerUri, packageUri]) {
    const url = new URL(uri);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw new Error("App Installer addresses must be exact HTTPS URLs");
    }
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<AppInstaller xmlns="http://schemas.microsoft.com/appx/appinstaller/2018" Version="${version}" Uri="${escapeXml(appInstallerUri)}">
  <MainPackage Name="${escapeXml(identity.identityName)}" Publisher="${escapeXml(identity.publisher)}" Version="${version}" ProcessorArchitecture="x64" Uri="${escapeXml(packageUri)}" />
  <UpdateSettings>
    <OnLaunch HoursBetweenUpdateChecks="0" />
    <AutomaticBackgroundTask />
  </UpdateSettings>
</AppInstaller>
`;
}

/** Generate the command on the sealing host from the same HTTPS address as the App Installer feed. */
export function renderWindowsInstallGuide(baseUrl, releaseVersion) {
  const { appInstallerUri } = distributionUris(baseUrl, releaseVersion);
  return [
    "# Install Orchestra on Windows",
    "",
    "Open Windows PowerShell as your usual user and paste this command:",
    "",
    "```powershell",
    `Add-AppxPackage -AppInstallerFile -Path '${appInstallerUri.replaceAll("'", "''")}'`,
    "```",
    "",
    "When the command finishes, open **Orchestra** from Start. Windows will check this feed for updates.",
    "",
    "Choose **New project** to start fresh or **Open folder** to work in an existing folder.",
    "Agent tools download in the background while you set up your project.",
    "",
  ].join("\n");
}

/** Copy each role's file, the tile images and the manifest into a new package folder; nothing is overwritten. */
export async function writeMsixLayout({ layoutRoot, sources, iconRoot, manifest }) {
  await mkdir(path.dirname(layoutRoot), { recursive: true });
  await mkdir(layoutRoot, { recursive: false });
  for (const { role, file } of PACKAGE_FILES) {
    const source = sources[role];
    if (typeof source !== "string") throw new Error(`MSIX_LAYOUT_SOURCE_MISSING:${role}`);
    await copyFile(source, path.join(layoutRoot, file), constants.COPYFILE_EXCL);
  }
  await mkdir(path.join(layoutRoot, "assets"), { recursive: false });
  for (const asset of PACKAGE_ASSETS) {
    await copyFile(path.join(iconRoot, asset), path.join(layoutRoot, "assets", asset), constants.COPYFILE_EXCL);
  }
  await writeFile(path.join(layoutRoot, "AppxManifest.xml"), manifest, { flag: "wx" });
  return layoutRoot;
}

/** Pack a finished layout with the Windows SDK's MakeAppx; the path must name makeappx.exe. */
export function packMsix({ layoutRoot, output, makeappxPath, run }) {
  if (path.win32.basename(makeappxPath ?? "").toLowerCase() !== "makeappx.exe") {
    throw new Error("MAKEAPPX_PATH_INVALID");
  }
  run(makeappxPath, ["pack", "/o", "/h", "SHA256", "/d", layoutRoot, "/p", output]);
  return output;
}

/** Use a real file when it exists, else an empty one; Development builds do not verify release trust documents. */
async function developmentSource(file, emptyFile) {
  try {
    return (await stat(file)).isFile() ? file : emptyFile;
  } catch {
    return emptyFile;
  }
}

/** Write the Development package layout under the Cargo target directory, with its exact packs beside the executable. */
export async function writeDevelopmentLayout({ repositoryRoot, targetRoot }) {
  const tauriRoot = path.join(repositoryRoot, "app", "src-tauri");
  const config = JSON.parse(await readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  const release = path.join(targetRoot, "release");
  const layoutRoot = path.join(release, "msix", "development");
  await rm(layoutRoot, { recursive: true, force: true });
  await mkdir(path.join(release, "msix"), { recursive: true });
  const emptyFile = path.join(release, "msix", "empty-trust-document");
  await writeFile(emptyFile, "");
  const binary = (name) => path.join(tauriRoot, "binaries", `${name}-x86_64-pc-windows-msvc.exe`);
  const resources = path.join(tauriRoot, "resources");
  const trust = path.join(resources, "release-trust");
  const sources = {
    desktop: path.join(release, DESKTOP_EXECUTABLE),
    sidecar: binary("orchestra-sidecar"),
    previewNode: binary("orchestra-preview-node"),
    runner: binary("orchestra-runner"),
    agentNode: binary("orchestra-agent-node"),
    agentRuntimeManifest: path.join(resources, "agent-runtime", "runtime-manifest.json"),
    installedPayloadManifest: await developmentSource(path.join(trust, "installed-payload-manifest.json"), emptyFile),
    installedPayloadManifestSignature: await developmentSource(path.join(trust, "installed-payload-manifest.json.p7"), emptyFile),
    trustedTimeRecovery: await developmentSource(path.join(trust, "trusted-time-recovery.json"), emptyFile),
    trustedTimeRecoverySignature: await developmentSource(path.join(trust, "trusted-time-recovery.json.p7"), emptyFile),
  };
  await writeMsixLayout({
    layoutRoot,
    sources,
    iconRoot: path.join(tauriRoot, "icons"),
    manifest: renderAppxManifest({
      identity: DEVELOPMENT_IDENTITY,
      version: msixVersion(config.version),
      displayName: "Orchestra Development",
      description: config.bundle.shortDescription,
    }),
  });
  // ADR-329 decision 5: the first launch installs the agent tools from these exact packs.
  await stageDevelopmentRuntimeInstallMedia({
    manifestPath: sources.agentRuntimeManifest,
    packRoot: path.join(resources, "agent-runtime-packs"),
    installerDirectory: layoutRoot,
  });
  return layoutRoot;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const targetRoot = path.resolve(repositoryRoot, process.env.CARGO_TARGET_DIR?.trim() || "target");
  if (process.argv[2] !== "--development") {
    process.stderr.write("usage: windows-msix.mjs --development\n");
    process.exitCode = 64;
  } else {
    writeDevelopmentLayout({ repositoryRoot, targetRoot }).then((layoutRoot) => {
      process.stdout.write(`Development MSIX layout written: ${layoutRoot}\n`);
    }).catch((error) => {
      process.stderr.write(`Development MSIX layout refused: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
