/** Checks service-owned Git invocation hardening and clone-source validation without performing a clone. */

import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hardenedGitArguments,
  hardenedGitEnvironment,
  normalizeHardenedGitCloneSource,
} from "../../../../dist/infrastructure/runtime/hardened-git.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies ambient execution controls, canonical transports, pinned DNS answers, and private-address rejection. */
export async function verifyContract() {
  await assertContractCase("P8-119/FR-GIT-002/NFR-SEC-001: service Git disables ambient execution and credentials", () => {
    const arguments_ = hardenedGitArguments(
      ["clone", "--", "https://github.com/example/repository.git", "target"],
      "https",
    );
    assert.deepEqual(arguments_.slice(-4), [
      "clone",
      "--",
      "https://github.com/example/repository.git",
      "target",
    ]);
    assert.ok(arguments_.includes("credential.helper="));
    assert.ok(arguments_.includes("protocol.allow=never"));
    assert.ok(arguments_.includes("protocol.file.allow=never"));
    assert.ok(arguments_.includes("protocol.https.allow=always"));
    assert.match(
      arguments_.find((argument) => argument.startsWith("core.hooksPath=")),
      /^core\.hooksPath=(?:NUL|\/dev\/null)$/u,
    );

    const environment = hardenedGitEnvironment({
      PATH: "C:\\tools",
      USERPROFILE: "C:\\Users\\owner",
      GITHUB_TOKEN: "must-not-leak",
      GIT_CONFIG_COUNT: "9",
      GIT_ASKPASS: "malicious.exe",
    });
    assert.equal(environment.PATH, "C:\\tools");
    assert.equal(environment.USERPROFILE, "C:\\Users\\owner");
    assert.equal(environment.GITHUB_TOKEN, undefined);
    assert.equal(environment.GIT_CONFIG_COUNT, undefined);
    assert.equal(environment.GIT_CONFIG_NOSYSTEM, "1");
    assert.match(environment.GIT_CONFIG_GLOBAL, /^(?:NUL|\/dev\/null)$/u);
    assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
    assert.equal(environment.GIT_ASKPASS, "");
    assert.equal(environment.GIT_SSH_COMMAND, "");
    assert.equal(environment.GIT_NO_REPLACE_OBJECTS, "1");
    assert.equal(environment.GIT_ATTR_NOSYSTEM, "1");
    assert.ok(arguments_.includes("--no-replace-objects"));
    assert.ok(arguments_.includes("core.fsmonitor=false"));
    assert.ok(arguments_.includes("commit.gpgSign=false"));
  });

  await assertContractCase("P8-119/FR-GIT-002: clone sources are canonical and transport allowlisted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-git-source-"));
    const publicResolver = { /** Supplies case-specific DNS answers without consulting the network. */
    async resolve() { return ["140.82.114.3"]; } };
    try {
      assert.deepEqual(
        await normalizeHardenedGitCloneSource(directory),
        { value: await realpath(directory), transport: "local" },
      );
      assert.deepEqual(
        await normalizeHardenedGitCloneSource(
          "https://github.com/example/repository.git",
          publicResolver,
        ),
        {
          value: "https://github.com/example/repository.git",
          transport: "https",
          resolveOverride: "github.com:443:140.82.114.3",
        },
      );
      for (const source of [
        "--upload-pack=malicious.exe",
        "relative/repository",
        "file:///C:/repository",
        "ssh://git@github.com/example/repository.git",
        "https://token@github.com/example/repository.git",
        "https://github.com/example/repository.git?unsafe=true",
        "\\\\server\\share\\repository",
      ]) {
        await assert.rejects(
          normalizeHardenedGitCloneSource(source, publicResolver),
          /LOCAL_CODING_GIT_REPOSITORY_(?:INVALID|TRANSPORT_FORBIDDEN)/u,
          source,
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  await assertContractCase("NFR-SEC-001: a vetted HTTPS destination is pinned so a second DNS answer cannot move it", async () => {
    // Validating a name and then handing Git the name lets a later, attacker-timed answer
    // pick the real destination. The vetted addresses are pinned for the clone instead.
    let answers = 0;
    const rebinding = {

      /** Supplies case-specific DNS answers without consulting the network. */
      async resolve() {
        answers += 1;
        return answers === 1 ? ["140.82.114.3"] : ["127.0.0.1"];
      },
    };
    const source = await normalizeHardenedGitCloneSource(
      "https://git.example/repository.git",
      rebinding,
    );
    assert.equal(source.resolveOverride, "git.example:443:140.82.114.3");
    const args = hardenedGitArguments(
      ["clone", "--", source.value, "workspace"],
      source.transport,
      source.resolveOverride,
    );
    assert.ok(
      args.includes("http.curloptResolve=git.example:443:140.82.114.3"),
      "the clone must carry the pinned address",
    );
    // Multiple vetted addresses are all offered; a literal host needs no pin at all.
    const multiple = await normalizeHardenedGitCloneSource(
      "https://git.example/repository.git",
      { /** Supplies case-specific DNS answers without consulting the network. */
      async resolve() { return ["140.82.114.3", "140.82.114.4"]; } },
    );
    assert.equal(
      multiple.resolveOverride,
      "git.example:443:140.82.114.3,140.82.114.4",
    );
    assert.equal(
      (await normalizeHardenedGitCloneSource("https://140.82.114.3/repository.git"))
        .resolveOverride,
      undefined,
    );
    // IPv6 is bracketed so curl cannot misread its colons as the host:port separators.
    assert.equal(
      (await normalizeHardenedGitCloneSource("https://git.example/repository.git", {

        /** Supplies case-specific DNS answers without consulting the network. */
        async resolve() { return ["2606:4700::6810:85e5"]; },
      })).resolveOverride,
      "git.example:443:[2606:4700::6810:85e5]",
    );
    // The pin is an HTTPS-transport concern; a local clone never carries one.
    assert.ok(
      !hardenedGitArguments(["clone"], "local", "git.example:443:127.0.0.1")
        .some((argument) => argument.startsWith("http.curloptResolve=")),
    );
  });

  await assertContractCase("NFR-SEC-001: embedded-IPv4 and NAT64 destinations are refused", async () => {
    for (const address of [
      "::ffff:127.0.0.1",
      "::127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::10.1.2.3",
      "64:ff9b::192.168.1.20",
    ]) {
      await assert.rejects(
        normalizeHardenedGitCloneSource("https://git.example/repository.git", {

          /** Supplies case-specific DNS answers without consulting the network. */
          async resolve() { return [address]; },
        }),
        /LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN/u,
        address,
      );
    }
  });

  await assertContractCase("NFR-SEC-001: HTTPS clone sources reject local and private destinations", async () => {
    for (const source of [
      "https://127.0.0.1/repository.git",
      "https://2130706433/repository.git",
      "https://169.254.169.254/latest/meta-data",
      "https://10.1.2.3/repository.git",
      "https://[::1]/repository.git",
      "https://localhost/repository.git",
    ]) {
      await assert.rejects(
        normalizeHardenedGitCloneSource(source),
        /LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN/u,
      );
    }
    await assert.rejects(
      normalizeHardenedGitCloneSource("https://git.internal.example/repository.git", {

        /** Supplies case-specific DNS answers without consulting the network. */
        async resolve() { return ["192.168.1.20"]; },
      }),
      /LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN/u,
    );
  });

  await assertContractCase("NFR-SEC-001: embedded-IPv4 literal hosts are refused in their canonical spelling", async () => {
    // The WHATWG URL parser rewrites a dotted embedded-IPv4 tail into hexadecimal, so a
    // literal host never reaches the guard as `::ffff:127.0.0.1`. Each pair below is the
    // same address written both ways, and both spellings must be refused.
    for (const host of [
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
      "[::ffff:169.254.169.254]",
      "[::ffff:a9fe:a9fe]",
      "[::ffff:10.1.2.3]",
      "[::ffff:c0a8:114]",
      "[::127.0.0.1]",
      "[::7f00:1]",
      "[64:ff9b::127.0.0.1]",
      "[64:ff9b::7f00:1]",
      "[64:ff9b:1::7f00:1]",
      "[0:0:0:0:0:ffff:7f00:1]",
      "[fc00::1]",
      "[fd12:3456::1]",
      "[fe80::1]",
      "[ff02::1]",
      "[::]",
    ]) {
      await assert.rejects(
        normalizeHardenedGitCloneSource(`https://${host}/repository.git`, {

          /** Supplies case-specific DNS answers without consulting the network. */
          async resolve() { return []; },
        }),
        /LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN/u,
        host,
      );
    }
  });

  await assertContractCase("NFR-SEC-001: public IPv6 destinations stay reachable in both spellings", async () => {
    for (const host of [
      "[2606:4700::6810:85e5]",
      "[2001:4860:4860::8888]",
      "[::ffff:8.8.8.8]",
      "[::ffff:808:808]",
      "[64:ff9b::8.8.8.8]",
    ]) {
      const source = await normalizeHardenedGitCloneSource(
        `https://${host}/repository.git`,
        { /** Supplies case-specific DNS answers without consulting the network. */
        async resolve() { return []; } },
      );
      assert.equal(source.transport, "https");
      // A literal host is already an address: it must not be pinned by name.
      assert.equal(source.resolveOverride, undefined, host);
    }
  });
}
