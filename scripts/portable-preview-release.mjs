/** Reserve one portable version per workflow run and promote the release files verified by the Windows job. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const prefix = "portable-v";
const zip = "Orchestra-windows-x64.zip";
const setup = "Install-Orchestra.ps1";
const tagPattern = /^portable-v(\d+)\.(\d+)\.(\d+)\.(\d+)$/;

function versionParts(tag) {
  const match = tagPattern.exec(tag);
  if (!match) throw new Error("Expected a four-part portable release tag: " + tag);
  return match.slice(1).map(BigInt);
}

function nextTag(latest, tags) {
  let highest = versionParts(latest);
  for (const tag of tags.filter(tag => tagPattern.test(tag))) {
    const version = versionParts(tag);
    const differing = version.findIndex((part, i) => part !== highest[i]);
    if (differing >= 0 && version[differing] > highest[differing]) highest = version;
  }
  highest[3] += 1n;
  return prefix + highest.join(".");
}

function gh(args, body) {
  return execFileSync("gh", args, {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    input: body === undefined ? undefined : JSON.stringify(body),
  });
}

function github(repo) {
  const base = "repos/" + repo + "/";
  return {
    list(path) {
      return JSON.parse(gh(["api", "--paginate", "--slurp", base + path])).flat();
    },
    api(path, method, body) {
      const args = ["api", base + path];
      if (method) args.push("--method", method, "--input", "-");
      return JSON.parse(gh(args, body));
    },
    upload(tag, files) {
      gh(["release", "upload", tag, ...files, "--repo", repo, "--clobber"]);
    },
  };
}

function runMarker(id) {
  return "<!-- orchestra-portable-run=" + id + " previous=";
}

function releaseBase(release, run) {
  const marker = runMarker(run.id);
  const line = (release.body ?? "").split(/\r?\n/).find(line => line.startsWith(marker) && line.endsWith(" -->"));
  const previous = line?.slice(marker.length, -4);
  if (!tagPattern.test(previous ?? "") || release.target_commitish !== run.sha || !tagPattern.test(release.tag_name)) {
    throw new Error("Release does not match this run and source commit");
  }
  return previous;
}

/** Reserve the next four-part tag in a draft. A retry reuses its own draft and requires the same live upgrade base. */
export function reserveVersion(client, run) {
  const releases = client.list("releases?per_page=100");
  const latest = client.api("releases/latest").tag_name;
  const owned = releases.filter(release => release.body?.includes(runMarker(run.id)));
  if (owned.length > 1) throw new Error("Multiple releases claim this run");
  let release = owned[0];
  if (!release) {
    const refs = client.list("git/matching-refs/tags/portable-v?per_page=100");
    const tag = nextTag(latest, [...releases.map(r => r.tag_name), ...refs.map(r => r.ref.slice("refs/tags/".length))]);
    release = client.api("releases", "POST", {
      tag_name: tag, target_commitish: run.sha, name: "Orchestra for Windows — portable preview " + tag.slice(prefix.length),
      body: "Unsigned x64 Windows preview. Use [PowerShell setup](https://github.com/" + run.repo + "#install-on-windows) to install or update.\n\n" + runMarker(run.id) + latest + " -->",
      draft: true,
    });
  }
  const previous = releaseBase(release, run);
  if (release.draft && previous !== latest) throw new Error("Latest changed. Start a new run to test that upgrade.");
  return { tag: release.tag_name, previous, id: release.id, published: !release.draft };
}

function verifyAssets(assets, expected) {
  if (assets.length !== expected.size) throw new Error("Unexpected release asset count");
  for (const [name, digest] of expected) {
    const asset = assets.find(a => a.name === name);
    if (asset?.state !== "uploaded" || asset.digest !== "sha256:" + digest) throw new Error("Asset verification failed: " + name);
  }
}

/** Verify the tested artifact locally and on GitHub before promoting its draft. Retries tolerate partial uploads. */
export async function publishVersion(client, run, candidate) {
  const { id, tag, directory, zipHash, setupHash } = candidate;
  const expected = new Map([[zip, zipHash], [setup, setupHash]]);
  const inspect = () => {
    const release = client.api("releases/" + id);
    if (release.tag_name !== tag) throw new Error("Reserved release tag changed");
    const previous = releaseBase(release, run);
    if (release.draft && client.api("releases/latest").tag_name !== previous) throw new Error("Latest changed since the upgrade test");
    return release;
  };
  const release = inspect();
  if (!release.draft) {
    verifyAssets(release.assets, expected);
    return;
  }
  for (const [name, digest] of expected) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
    if (hash.digest("hex") !== digest) throw new Error("Downloaded artifact differs from tested build: " + name);
  }
  // A retry may replace incomplete assets only on its own draft.
  client.upload(tag, [...expected.keys()].map(name => join(directory, name)));
  const uploaded = inspect();
  verifyAssets(uploaded.assets, expected);
  if (uploaded.draft) {
    const refs = client.list("git/matching-refs/tags/" + tag);
    if (refs.some(ref => ref.ref === "refs/tags/" + tag && ref.object.sha !== run.sha)) throw new Error("Portable tag already points elsewhere");
    client.api("releases/" + id, "PATCH", { draft: false, make_latest: "true" });
  }
  if (client.api("releases/latest").id !== release.id) throw new Error("GitHub did not confirm the published release as Latest");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GITHUB_SHA: sha, GITHUB_REF } = process.env;
  if (GITHUB_REF !== "refs/heads/main" || !/^\d+$/.test(id) || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("Run Publish Windows preview from main");
  const run = { repo, id, sha };
  const client = github(repo);
  if (process.argv[2] === "reserve") {
    const output = reserveVersion(client, run);
    for (const [key, value] of Object.entries(output)) appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n");
    process.stdout.write((output.published ? "Already published " : "Reserved ") + output.tag + "\n");
  } else if (process.argv[2] === "publish") {
    const { RELEASE_ID, TAG, ARTIFACT_DIR, ZIP_SHA256, SETUP_SHA256 } = process.env;
    await publishVersion(client, run, { id: RELEASE_ID, tag: TAG, directory: ARTIFACT_DIR, zipHash: ZIP_SHA256, setupHash: SETUP_SHA256 });
  } else throw new Error("Expected reserve or publish");
}
