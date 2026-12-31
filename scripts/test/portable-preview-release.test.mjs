/** Exercise release reservation, verification and retries against an in-memory GitHub release inventory. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { publishVersion, reserveVersion } from "../portable-preview-release.mjs";

const run = { repo: "example/orchestra", id: "42", sha: "a".repeat(40) };
const current = { id: 1, tag_name: "portable-v0.0.1.9", draft: false };
const zip = "Orchestra-windows-x64.zip";
const setup = "Install-Orchestra.ps1";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function repository() {
  const releases = [structuredClone(current)];
  const client = {
    releases, refs: [], latest: releases[0], uploads: 0,
    list(path) {
      if (path.startsWith("releases?")) return releases;
      assert.ok(path.startsWith("git/matching-refs/tags/"));
      return client.refs;
    },
    api(path, method, body) {
      if (path === "releases/latest") return client.latest;
      if (path === "releases" && method === "POST") {
        assert.equal(body.draft, true);
        const release = { id: releases.length + 1, assets: [], ...body };
        releases.push(release);
        return release;
      }
      const release = releases.find(r => path === "releases/" + r.id);
      assert.ok(release, path);
      if (method) {
        assert.equal(method, "PATCH");
        assert.deepEqual(body, { draft: false, make_latest: "true" });
        release.draft = false;
        client.latest = release;
      }
      return release;
    },
    upload(tag, paths) {
      const release = releases.find(r => r.tag_name === tag && r.draft);
      assert.ok(release);
      client.uploads++;
      release.assets = paths.map(path => ({ name: basename(path), digest: "sha256:" + digest(readFileSync(path)), state: "uploaded" }));
    },
  };
  return client;
}

function candidateFiles(t, client) {
  const directory = mkdtempSync(join(tmpdir(), "orchestra-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of [zip, setup]) writeFileSync(join(directory, name), name);
  return { ...reserveVersion(client, run), directory, zipHash: digest(zip), setupHash: digest(setup) };
}

test("reserve the next numeric version across releases, drafts and unclaimed tags exactly once per run", () => {
  const client = repository();
  client.releases.push({ id: 2, tag_name: "portable-v0.0.1.10", draft: true });
  client.refs.push({ ref: "refs/tags/portable-v0.0.1.12" }, { ref: "refs/tags/unrelated" });
  const reservation = reserveVersion(client, run);
  assert.deepEqual(reservation, { tag: "portable-v0.0.1.13", id: 3, previous: current.tag_name, published: false });
  assert.deepEqual(reserveVersion(client, run), reservation);
  assert.equal(client.latest.tag_name, current.tag_name);
  assert.throws(() => reserveVersion(client, { ...run, sha: "b".repeat(40) }), /source commit/);
  client.latest = { tag_name: "portable-v0.0.1.14" };
  assert.throws(() => reserveVersion(client, run), /Latest changed/);
});

test("promote the two exact artifacts and leave a later Latest alone when retrying a published run", async t => {
  const client = repository();
  const candidate = candidateFiles(t, client);
  await publishVersion(client, run, candidate);
  assert.equal(client.latest.tag_name, candidate.tag);
  assert.equal(client.latest.draft, false);
  client.latest = { id: 8, tag_name: "portable-v0.0.1.20" };
  assert.equal(reserveVersion(client, run).published, true);
  await publishVersion(client, run, candidate);
  assert.equal(client.uploads, 1);
  assert.equal(client.latest.id, 8);
});

test("refuse foreign drafts, corrupt artifacts and conflicting tags before promotion", async t => {
  const client = repository();
  const candidate = candidateFiles(t, client);
  await assert.rejects(publishVersion(client, { ...run, id: "777" }, candidate), /this run/);
  await assert.rejects(publishVersion(client, run, { ...candidate, zipHash: digest("different ZIP") }), /differs from tested/);
  assert.equal(client.uploads, 0);
  client.refs.push({ ref: "refs/tags/" + candidate.tag, object: { sha: "b".repeat(40) } });
  await assert.rejects(publishVersion(client, run, candidate), /points elsewhere/);
  assert.equal(client.latest.tag_name, current.tag_name);
});

test("a bad remote digest leaves the draft repairable on retry", async t => {
  const client = repository();
  const candidate = candidateFiles(t, client);
  const upload = client.upload;
  client.upload = (...args) => {
    upload(...args);
    client.releases.at(-1).assets[0].digest = "sha256:" + digest("different remote bytes");
  };
  await assert.rejects(publishVersion(client, run, candidate), /Asset verification failed/);
  assert.equal(client.latest.tag_name, current.tag_name);
  assert.equal(client.releases.at(-1).draft, true);
  client.upload = upload;
  await publishVersion(client, run, candidate);
  assert.equal(client.latest.tag_name, candidate.tag);
});

test("refuse promotion if the public upgrade base changes during upload", async t => {
  const client = repository();
  const candidate = candidateFiles(t, client);
  const upload = client.upload;
  client.upload = (...args) => {
    upload(...args);
    client.latest = { id: 8, tag_name: "portable-v0.0.1.20" };
  };
  await assert.rejects(publishVersion(client, run, candidate), /Latest changed/);
  assert.equal(client.latest.id, 8);
  assert.equal(client.releases.at(-1).draft, true);
});
