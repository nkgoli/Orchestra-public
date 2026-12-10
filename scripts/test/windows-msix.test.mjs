// ADR-329: MSIX packages carry the core payload in the installed layout, with closed identities and addresses.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import {
  APP_INSTALLER_FILE,
  DEVELOPMENT_IDENTITY,
  PACKAGE_ASSETS,
  PACKAGE_FILES,
  directPackageFileName,
  distributionUris,
  msixVersion,
  packMsix,
  publisherCommonName,
  renderAppInstaller,
  renderAppxManifest,
  renderWindowsInstallGuide,
  validateDistributionBaseUrl,
  validateMsixPolicy,
  writeDevelopmentLayout,
  writeMsixLayout,
} from "../windows-msix.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
const direct = { identityName: "Orchestra.Desktop", publisher: "CN=Orchestra, O=Orchestra, C=US", publisherDisplayName: "Orchestra" };
const store = { identityName: "12345Orchestra.Orchestra", publisher: "CN=00000000-0000-4000-8000-000000000001", publisherDisplayName: "Orchestra" };
const base = "https://downloads.example.invalid/orchestra/windows/stable/";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("ADR-329 maps release versions to Store-valid MSIX versions", () => {
  assert.equal(msixVersion("0.0.1"), "0.0.1.0");
  assert.equal(msixVersion("10.2.3-acceptance.1"), "10.2.3.0");
  for (const invalid of ["1.2", "1.2.3.4", "65536.0.0", "v1.2.3", "", undefined]) {
    assert.throws(() => msixVersion(invalid), /MSIX_VERSION_INVALID/u);
  }
  assert.equal(directPackageFileName("0.0.1"), "Orchestra-0.0.1-x64.msix");
});

test("ADR-329 admits only closed, distinct package identities", () => {
  assert.deepEqual(validateMsixPolicy({ direct, store: null }), { direct, store: null });
  assert.deepEqual(validateMsixPolicy({ direct, store }), { direct, store });
  for (const policy of [
    { direct },
    { direct, store: null, extra: true },
    { direct: { ...direct, identityName: "x" }, store: null },
    { direct: { ...direct, publisher: "Orchestra" }, store: null },
    { direct: { ...direct, publisher: "CN=<script>" }, store: null },
    { direct: { ...direct, publisherDisplayName: "" }, store: null },
    { direct, store: { ...store, identityName: direct.identityName } },
    { direct: { ...direct, version: "1.0.0.0" }, store: null },
  ]) {
    assert.throws(() => validateMsixPolicy(policy));
  }
});

test("ADR-329 reads the signing certificate's name from the package Publisher", () => {
  assert.equal(publisherCommonName(direct.publisher), "Orchestra");
  assert.equal(publisherCommonName("CN=Orchestra"), "Orchestra");
  assert.equal(publisherCommonName('CN="Orchestra, Inc.", O="Orchestra, Inc.", C=US'), "Orchestra, Inc.");
  assert.equal(publisherCommonName('CN="unterminated'), "");
  assert.deepEqual(
    validateMsixPolicy({ direct: { ...direct, publisher: 'CN="Orchestra, Inc.", C=US' }, store: null }).direct.publisher,
    'CN="Orchestra, Inc.", C=US',
  );
});

test("ADR-329 keeps the App Installer file at one address and each package in its own version folder", () => {
  assert.deepEqual(distributionUris(base, "0.0.2"), {
    appInstallerUri: `${base}${APP_INSTALLER_FILE}`,
    packageUri: `${base}0.0.2/Orchestra-0.0.2-x64.msix`,
  });
  for (const invalid of [
    "http://downloads.example.invalid/orchestra/",
    "https://user:secret@downloads.example.invalid/orchestra/",
    "https://downloads.example.invalid:8443/orchestra/",
    "https://downloads.example.invalid/orchestra/?channel=latest",
    "https://downloads.example.invalid/orchestra/#latest",
    "https://downloads.example.invalid/orchestra",
    "not a url",
  ]) {
    assert.throws(() => validateDistributionBaseUrl(invalid), /exact HTTPS directory URL/u);
  }
});

test("P10-02 the copyable install command points to the update feed, including quoted paths", () => {
  const baseUrl = `${base}owner's-channel&test/`;
  const guide = renderWindowsInstallGuide(baseUrl, "1.2.3");
  const feed = renderAppInstaller({ identity: direct, version: "1.2.3.0", ...distributionUris(baseUrl, "1.2.3") });
  const command = guide.match(/^```powershell\n([^\n]+)\n```$/mu)?.[1];
  assert.equal(command, `Add-AppxPackage -AppInstallerFile -Path '${base}owner''s-channel&test/Orchestra.appinstaller'`);
  assert.ok(feed.includes(`Uri="${base}owner&apos;s-channel&amp;test/Orchestra.appinstaller"`));
  assert.ok(feed.includes(`Uri="${base}owner&apos;s-channel&amp;test/1.2.3/Orchestra-1.2.3-x64.msix"`));
});

test("ADR-329 renders a full-trust desktop package for Windows 10 2004 and later", () => {
  const manifest = renderAppxManifest({
    identity: direct,
    version: "1.2.3.0",
    displayName: "Orchestra",
    description: "Plans & runs software projects",
  });
  assert.match(manifest, /<Identity Name="Orchestra\.Desktop" Publisher="CN=Orchestra, O=Orchestra, C=US" Version="1\.2\.3\.0" ProcessorArchitecture="x64" \/>/u);
  assert.match(manifest, /Executable="orchestra-app\.exe" EntryPoint="Windows\.FullTrustApplication"/u);
  assert.match(manifest, /<rescap:Capability Name="runFullTrust" \/>/u);
  assert.match(manifest, /MinVersion="10\.0\.19041\.0"/u);
  assert.match(manifest, /Description="Plans &amp; runs software projects"/u);
  // No restricted capability beyond full trust; AppData redirection stays on (ADR-329 decision 4).
  assert.equal([...manifest.matchAll(/rescap:Capability/gu)].length, 1);
  assert.doesNotMatch(manifest, /unvirtualizedResources|FileSystemWriteVirtualization|packagedServices/u);
  for (const asset of [...manifest.matchAll(/assets\\([A-Za-z0-9]+\.png)/gu)].map((match) => match[1])) {
    assert.ok(PACKAGE_ASSETS.includes(asset), `${asset} is laid out`);
  }
  assert.throws(() => renderAppxManifest({ identity: direct, version: "1.2.3.4", displayName: "Orchestra", description: "x" }));
  assert.throws(() => renderAppxManifest({ identity: direct, version: "1.2.3.0", displayName: "<b>", description: "x" }));
});

test("ADR-329 App Installer file updates in the background on launch", () => {
  const file = renderAppInstaller({ identity: direct, version: "1.2.3.0", ...distributionUris(base, "1.2.3") });
  assert.match(file, /<AppInstaller xmlns="http:\/\/schemas\.microsoft\.com\/appx\/appinstaller\/2018" Version="1\.2\.3\.0" Uri="https:\/\/downloads\.example\.invalid\/orchestra\/windows\/stable\/Orchestra\.appinstaller">/u);
  assert.match(file, /<MainPackage Name="Orchestra\.Desktop" Publisher="CN=Orchestra, O=Orchestra, C=US" Version="1\.2\.3\.0" ProcessorArchitecture="x64" Uri="https:\/\/downloads\.example\.invalid\/orchestra\/windows\/stable\/1\.2\.3\/Orchestra-1\.2\.3-x64\.msix" \/>/u);
  assert.match(file, /<OnLaunch HoursBetweenUpdateChecks="0" \/>/u);
  assert.match(file, /<AutomaticBackgroundTask \/>/u);
  assert.throws(() => renderAppInstaller({ identity: direct, version: "1.2.3.0", appInstallerUri: "http://x.invalid/a", packageUri: "https://x.invalid/b" }));
});

test("ADR-329 lays out exactly the files release trust reads beside the desktop executable", async () => {
  // Drift guard: every packaged file the native shell opens next to its executable is in the layout.
  const lifecycle = await readFile(path.join(repositoryRoot, "app/src-tauri/src/service_lifecycle.rs"), "utf8");
  const dependencies = await readFile(path.join(repositoryRoot, "app/src-tauri/src/runtime_dependencies.rs"), "utf8");
  const packagedNames = new Set([
    ...[...lifecycle.matchAll(/packaged_root\.join\("([^"]+)"\)/gu)].map((match) => match[1]),
    ...[...lifecycle.matchAll(/directory\.join\("(orchestra-sidecar\.exe)"\)/gu)].map((match) => match[1]),
    ...[...dependencies.matchAll(/directory\.join\("(agent-runtime-manifest\.json)"\)/gu)].map((match) => match[1]),
  ]);
  assert.ok(packagedNames.size >= 9, "the native names were found");
  const laidOut = new Set(PACKAGE_FILES.map(({ file }) => file));
  for (const name of packagedNames) assert.ok(laidOut.has(name), `${name} is in the MSIX layout`);
  for (const asset of PACKAGE_ASSETS) {
    await readFile(path.join(repositoryRoot, "app/src-tauri/icons", asset));
  }
});

test("ADR-329 writes a layout once, copies exact bytes and refuses a missing role", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-msix-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {};
  for (const { role, file } of PACKAGE_FILES) {
    sources[role] = path.join(root, `source-${file}`);
    await writeFile(sources[role], `${role} bytes`);
  }
  const iconRoot = path.join(repositoryRoot, "app/src-tauri/icons");
  const manifest = renderAppxManifest({ identity: direct, version: "1.2.3.0", displayName: "Orchestra", description: "Orchestra desktop cockpit" });
  const layoutRoot = path.join(root, "layouts", "direct");
  await writeMsixLayout({ layoutRoot, sources, iconRoot, manifest });
  for (const { role, file } of PACKAGE_FILES) {
    assert.equal(await readFile(path.join(layoutRoot, file), "utf8"), `${role} bytes`);
  }
  assert.equal(await readFile(path.join(layoutRoot, "AppxManifest.xml"), "utf8"), manifest);
  for (const asset of PACKAGE_ASSETS) {
    assert.deepEqual(await readFile(path.join(layoutRoot, "assets", asset)), await readFile(path.join(iconRoot, asset)));
  }
  await assert.rejects(writeMsixLayout({ layoutRoot, sources, iconRoot, manifest }), { code: "EEXIST" });
  const { runner: _runner, ...missing } = sources;
  await assert.rejects(
    writeMsixLayout({ layoutRoot: path.join(root, "layouts", "missing"), sources: missing, iconRoot, manifest }),
    /MSIX_LAYOUT_SOURCE_MISSING:runner/u,
  );
});

test("ADR-329 packs only through MakeAppx with fixed arguments", () => {
  const calls = [];
  const run = (executable, args) => calls.push([executable, args]);
  packMsix({ layoutRoot: "C:\\stage\\msix\\installerMsixDirect", output: "C:\\stage\\installers\\installerMsixDirect.msix",
    makeappxPath: "C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\makeappx.exe", run });
  assert.deepEqual(calls, [["C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\makeappx.exe",
    ["pack", "/o", "/h", "SHA256", "/d", "C:\\stage\\msix\\installerMsixDirect", "/p", "C:\\stage\\installers\\installerMsixDirect.msix"]]]);
  for (const makeappxPath of [undefined, "C:\\tools\\signtool.exe", "makeappx.exe.bat"]) {
    assert.throws(() => packMsix({ layoutRoot: "a", output: "b", makeappxPath, run }), /MAKEAPPX_PATH_INVALID/u);
  }
});

test("ADR-329 Development layout carries the Development identity and its exact packs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-msix-development-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tauriRoot = path.join(root, "app", "src-tauri");
  await mkdir(path.join(tauriRoot, "binaries"), { recursive: true });
  await mkdir(path.join(tauriRoot, "resources", "agent-runtime"), { recursive: true });
  await mkdir(path.join(tauriRoot, "resources", "agent-runtime-packs"), { recursive: true });
  await mkdir(path.join(root, "target", "release"), { recursive: true });
  await writeFile(path.join(tauriRoot, "tauri.conf.json"), JSON.stringify({ version: "0.0.1", bundle: { shortDescription: "Orchestra desktop cockpit" } }));
  await mkdir(path.join(tauriRoot, "icons"), { recursive: true });
  for (const asset of PACKAGE_ASSETS) {
    await writeFile(path.join(tauriRoot, "icons", asset), await readFile(path.join(repositoryRoot, "app/src-tauri/icons", asset)));
  }
  await writeFile(path.join(root, "target", "release", "orchestra-app.exe"), "desktop");
  for (const name of ["orchestra-sidecar", "orchestra-preview-node", "orchestra-runner", "orchestra-agent-node"]) {
    await writeFile(path.join(tauriRoot, "binaries", `${name}-x86_64-pc-windows-msvc.exe`), name);
  }
  const packs = [["agent-core", "agent-core.pack.gz", "agent"], ["managed-mcp", "managed-mcp.pack.gz", "managed"]]
    .map(([id, fileName, content]) => ({ id, fileName, content, archive: gzipSync(Buffer.from(content), { level: 9, mtime: 0 }) }));
  for (const pack of packs) await writeFile(path.join(tauriRoot, "resources", "agent-runtime-packs", pack.fileName), pack.archive);
  await writeFile(path.join(tauriRoot, "resources", "agent-runtime", "runtime-manifest.json"), JSON.stringify({
    schemaVersion: "orchestra.acp-runtime.v4",
    packs: packs.map(({ id, fileName, archive }) => ({ id, fileName, sizeBytes: archive.length, sha256: sha256(archive) })),
    files: packs.map(({ id, content }) => ({ path: `${id}.txt`, pack: id, sizeBytes: Buffer.byteLength(content), sha256: sha256(content) })),
  }));

  const layoutRoot = await writeDevelopmentLayout({ repositoryRoot: root, targetRoot: path.join(root, "target") });
  assert.equal(layoutRoot, path.join(root, "target", "release", "msix", "development"));
  const manifest = await readFile(path.join(layoutRoot, "AppxManifest.xml"), "utf8");
  assert.match(manifest, new RegExp(`Name="${DEVELOPMENT_IDENTITY.identityName.replaceAll(".", "\\.")}"`, "u"));
  assert.match(manifest, /Version="0\.0\.1\.0"/u);
  assert.match(manifest, /<DisplayName>Orchestra Development<\/DisplayName>/u);
  assert.equal(await readFile(path.join(layoutRoot, "orchestra-sidecar.exe"), "utf8"), "orchestra-sidecar");
  assert.equal(await readFile(path.join(layoutRoot, "installed-payload-manifest.json"), "utf8"), "");
  for (const pack of packs) {
    assert.deepEqual(await readFile(path.join(layoutRoot, "runtime-packs", pack.fileName)), pack.archive);
  }
  // A rebuild replaces the previous Development layout.
  await writeDevelopmentLayout({ repositoryRoot: root, targetRoot: path.join(root, "target") });
});
