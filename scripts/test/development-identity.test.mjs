// Verifies development builds keep a distinct application identity and data root from installed release builds.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const release = JSON.parse(
  await readFile(
    new URL("../../app/src-tauri/tauri.conf.json", import.meta.url),
    "utf8",
  ),
);
const development = JSON.parse(
  await readFile(
    new URL(
      "../../app/src-tauri/tauri.development.conf.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const stableRelease = JSON.parse(
  await readFile(new URL("../../release/windows-stable.json", import.meta.url), "utf8"),
);
const { DEVELOPMENT_IDENTITY } = await import("../windows-msix.mjs");
const appPackage = JSON.parse(
  await readFile(new URL("../../app/package.json", import.meta.url), "utf8"),
);
const sidecarBuilder = await readFile(
  new URL("../../service/scripts/build-sidecar-sea.mjs", import.meta.url),
  "utf8",
);

test("P10RT-12/NFR-UX-001: standalone Development debug builds use the Windows GUI subsystem", async () => {
  const main = await readFile(new URL("../../app/src-tauri/src/main.rs", import.meta.url), "utf8");
  assert.match(main, /#!\[cfg_attr\(\s*any\(not\(debug_assertions\), feature = "development-bundle"\),\s*windows_subsystem = "windows"\s*\)\]/u);
  const refresh = await readFile(new URL("../development-refresh-and-launch.ps1", import.meta.url), "utf8");
  assert.match(refresh, /build --debug --no-bundle --features development-bundle/u);
  assert.match(main, /runtime_dependency_installer_command\(&arguments\)/u);
});

test("ADR-025/030: unsigned Development packaging has a distinct visible identity", () => {
  assert.match(development.productName, /Development/);
  assert.match(development.app.windows[0].title, /Development/);
  assert.notEqual(development.identifier, release.identifier);
  // ADR-329: Development registers its own MSIX identity, never a release package's.
  assert.notEqual(DEVELOPMENT_IDENTITY.identityName, stableRelease.msix.direct.identityName);
  assert.notEqual(DEVELOPMENT_IDENTITY.publisher, stableRelease.msix.direct.publisher);
  assert.match(DEVELOPMENT_IDENTITY.publisherDisplayName, /Development/u);
  assert.deepEqual(release.bundle.externalBin, [
    "binaries/orchestra-sidecar",
    "binaries/orchestra-preview-node",
    "binaries/orchestra-runner",
    "binaries/orchestra-agent-node",
  ]);
  assert.equal(development.bundle.active, false);
  assert.match(
    appPackage.scripts["tauri:build:development"],
    /--no-bundle && node \.\.\/scripts\/windows-msix\.mjs --development$/u,
  );
  assert.deepEqual(release.bundle.resources, {
    "resources/agent-runtime/runtime-manifest.json":
      "agent-runtime-manifest.json",
    "resources/release-trust/installed-payload-manifest.json":
      "installed-payload-manifest.json",
    "resources/release-trust/installed-payload-manifest.json.p7":
      "installed-payload-manifest.json.p7",
    "resources/release-trust/trusted-time-recovery.json":
      "trusted-time-recovery.json",
    "resources/release-trust/trusted-time-recovery.json.p7":
      "trusted-time-recovery.json.p7",
  });
  assert.equal(
    release.app.windows.find(({ label }) => label === "main")?.create,
    false,
  );
  assert.equal(
    development.app.windows.find(({ label }) => label === "main")?.create,
    false,
    "the Development window array replaces the base array and must preserve manual creation",
  );
});

test("ADR-025: Development configuration cannot inject signing or update authority", () => {
  const serialized = JSON.stringify(development);
  for (const forbidden of [
    "privateKey",
    "privateKeyPath",
    "certificateThumbprint",
    "signCommand",
    "endpoints",
    "pubkey",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.match(
    appPackage.scripts["tauri:build:development"],
    /build:sidecar.*--features development-bundle/u,
  );
  assert.match(sidecarBuilder, /writeInertReleaseTrustResource/u);
  assert.doesNotMatch(
    sidecarBuilder,
    /writeFile\(path, contents, \{ flag: "wx" \}\)/u,
    "Development must overwrite stale ignored release-trust resources with inert bytes",
  );
});
