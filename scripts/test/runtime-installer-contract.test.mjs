// Verifies runtime installation stages the locked payload, validates it before activation and preserves rollback custody.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { stageDevelopmentRuntimeInstallMedia } from "../stage-development-runtime-install-media.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");

const readSource = (relative) => readFile(path.join(repositoryRoot, relative), "utf8");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("ADR-329 replaces installer hooks with the app's own verified first-launch acquisition", async () => {
  const releaseConfig = JSON.parse(await readSource("app/src-tauri/tauri.conf.json"));
  const developmentConfig = JSON.parse(
    await readSource("app/src-tauri/tauri.development.conf.json"),
  );
  for (const config of [releaseConfig, developmentConfig]) {
    // MSIX packages come from windows-msix.mjs; Tauri builds only the executable.
    assert.equal(config.bundle.active, false);
    assert.equal(config.bundle.targets, undefined);
    assert.equal(config.bundle.windows, undefined);
  }
  for (const retiredHook of ["runtime-dependencies.nsh", "runtime-dependencies.wxs"]) {
    await assert.rejects(readSource(`app/src-tauri/windows/${retiredHook}`), { code: "ENOENT" });
  }

  const setup = await readSource("app/src-tauri/src/runtime_setup.rs");
  assert.match(setup, /verified_runtime_dependency_manifest_sha256\(\)/u);
  assert.match(setup, /install_with_progress\(&expected, local_pack_root/u);
  assert.match(setup, /state == "notInstalled"/u);
  assert.doesNotMatch(setup, /npm|npx|pip|curl|powershell|Command::new/iu);
  const shell = await readSource("app/src-tauri/src/lib.rs");
  assert.match(shell, /setup\.start_if_missing\(app\.handle\(\)\)/u);
  // The window passes nothing but the request itself; the offline folder comes from the native picker.
  assert.match(shell, /fn runtime_dependencies_install\(\s*app: AppHandle,\s*setup: State<'_, NativeRuntimeSetup>,\s*\)/u);
  assert.match(shell, /fn runtime_dependencies_install_from_folder\(\s*app: AppHandle,\s*setup: State<'_, NativeRuntimeSetup>,\s*\)/u);
  assert.match(shell, /\.blocking_pick_folder\(\)/u);

  // P10PERF-05 / ADR-158: ordinary launch cannot reach full dependency installation. ADR-329: it names
  // the exact manifest generation, which the service checks before each agent start.
  const lifecycle = await readSource("app/src-tauri/src/service_lifecycle.rs");
  const resolver = lifecycle.slice(lifecycle.indexOf("fn installed_runtime_for_manifest("),
    lifecycle.indexOf("fn verified_release_companions("));
  assert.match(resolver, /expected_runtime\(&self\.data_root, manifest_path\)/u);
  assert.doesNotMatch(resolver, /install_development_runtime|\.install\(|verify_installed_generation/u);
  const dependencies = await readSource("app/src-tauri/src/runtime_dependencies.rs");
  const expectedRuntime = dependencies.slice(dependencies.indexOf("pub(crate) fn expected_runtime("),
    dependencies.indexOf("pub(crate) fn activated_runtime("));
  assert.match(expectedRuntime, /validate_manifest/u);
  assert.doesNotMatch(expectedRuntime, /verify_runtime_root|verify_installed_generation|file_size_and_sha256|collect_files|download_https|extract_pack/u);
  const activation = dependencies.slice(dependencies.indexOf("pub(crate) fn activated_runtime("),
    dependencies.indexOf("fn verify_installed_generation("));
  assert.match(activation, /activation_receipt_matches/u);
  assert.doesNotMatch(activation, /verify_runtime_root|verify_installed_generation|file_size_and_sha256|collect_files/u);
  const commands = await readSource("app/src-tauri/src/lib.rs");
  assert.match(commands, /prepare_development && !cfg!\(feature = "development-bundle"\)/u);
  assert.match(commands, /installer\.install\(&expected_manifest_sha256\)/u);
});

test("ADR-329 stages exact packs in a Development package's runtime-packs folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-install-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packRoot = path.join(root, "packs");
  const installerDirectory = path.join(root, "installer");
  await mkdir(packRoot, { recursive: true });
  await mkdir(installerDirectory, { recursive: true });

  const descriptors = [
    ["agent-core", "agent-core.pack.gz", "agent", "agent.txt"],
    ["managed-mcp", "managed-mcp.pack.gz", "managed", "managed.txt"],
  ].map(([id, fileName, content, runtimePath]) => {
    const archive = gzipSync(Buffer.from(content), { level: 9, mtime: 0 });
    return { id, fileName, content, runtimePath, archive };
  });
  for (const descriptor of descriptors) {
    await writeFile(path.join(packRoot, descriptor.fileName), descriptor.archive);
  }
  const manifestPath = path.join(root, "runtime-manifest.json");
  await writeFile(manifestPath, JSON.stringify({
    schemaVersion: "orchestra.acp-runtime.v4",
    packs: descriptors.map(({ id, fileName, archive }) => ({
      id,
      fileName,
      sizeBytes: archive.length,
      sha256: sha256(archive),
    })),
    files: descriptors.map(({ id, content, runtimePath }) => ({
      path: runtimePath,
      pack: id,
      sizeBytes: Buffer.byteLength(content),
      sha256: sha256(content),
    })),
  }));

  const destination = await stageDevelopmentRuntimeInstallMedia({
    manifestPath,
    packRoot,
    installerDirectory,
  });
  assert.equal(destination, path.join(installerDirectory, "runtime-packs"));
  for (const descriptor of descriptors) {
    assert.equal(
      sha256(await readFile(path.join(destination, descriptor.fileName))),
      sha256(descriptor.archive),
    );
  }

  await writeFile(path.join(packRoot, "agent-core.pack.gz"), Buffer.from("tampered"));
  await assert.rejects(
    stageDevelopmentRuntimeInstallMedia({ manifestPath, packRoot, installerDirectory }),
    /RUNTIME_DEPENDENCY_PACK_INVALID:agent-core/u,
  );
});
