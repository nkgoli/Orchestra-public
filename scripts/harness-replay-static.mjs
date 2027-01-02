/** Recognize passive index redirects and display resources for offline replay. Never confer delivery evidence. */
import { createHash } from "node:crypto";
import { replayAsset } from "./harness-features.mjs";

const origin = "https://orchestra-check.invalid";
const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const image = /\.(?:svg|png|jpe?g|webp|gif)$/iu;
const font = /\.woff2?$/iu;
const stylesheet = /\.css$/iu;
const maxSource = 256 * 1024;
const maxFiles = 12;
const maxBytes = 4 * 1024 * 1024;
const text = bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

// Do not normalize escapes or walk up to another application, even within the same repository.
function localPath(parent, value, allowed) {
  if (!value || value.length > 512 || !allowed.test(value) ||
      !/^(?:\.\/)?[a-z0-9_-][a-z0-9_./-]*$/iu.test(value)) return;
  const name = value.replace(/^\.\//u, "");
  if (!replayAsset(name)) return;
  const url = new URL(name, new URL(parent, origin));
  const path = url.pathname.slice(1);
  if (url.origin === origin && replayAsset(path) &&
      !/(?:^|\/)(?:tests?|fixtures?|output|coverage|__snapshots__)(?:\/|$)/iu.test(path)) return path;
}

/**
 * Recognize an inert index redirect between the root and a local page.
 * This is a selection hint only. The destination still needs its own check
 * and digest in the same submission. Never navigate, fetch or run the markup.
 */
export async function replayRedirect(entry, bytes) {
  if (!replayAsset(entry) || bytes.length > maxSource) return;
  const alias = /^(output\/)?((?:[a-z0-9_-]+\/){0,8})index\.html?$/iu.exec(entry);
  if (!alias || /(?:^|\/)(?:tests?|fixtures?|output|coverage|__snapshots__)\//iu.test(alias[2])) return;
  const prefix = alias[1] ?? "";
  const depth = alias[2].split("/").length - 1;
  // Nested exports can point back to the delivery root. Match the exact
  // number of parent segments as text. Never resolve a traversal or allow
  // a sibling, another output namespace, a query or an encoded destination.
  const destination = value => {
    if (depth) {
      const root = "../".repeat(depth);
      if (value === root + "index.html" || value === root + "index.htm") return value.slice(root.length);
      return;
    }
    const child = localPath("index.html", value, /\.html?$/iu);
    if (child?.includes("/")) return child;
  };
  let dom;
  try {
    const html = text(bytes);
    if (!/http-equiv/iu.test(html) || !/refresh/iu.test(html)) return;
    const { JSDOM, VirtualConsole } = await import("jsdom");
    dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
    const { document } = dom.window;
    const directives = document.querySelectorAll("meta[http-equiv]");
    if (directives.length !== 1 || directives[0].parentElement !== document.head ||
        directives[0].httpEquiv.toLowerCase() !== "refresh") return;
    const match = /^0\s*;\s*url\s*=\s*([a-z0-9_./-]+)$/iu.exec(directives[0].content.trim());
    const path = match && destination(match[1]);
    if (!path) return;
    // A script, a second destination or another usable page is ambiguous.
    for (const node of document.querySelectorAll("*")) {
      if (node.matches('head > link[rel="icon"][href="data:,"]') && node.attributes.length === 2) continue;
      if (!node.matches("html,head,head > meta,head > title,head > style,body,body > p,body > a[href],body > p > a[href]") ||
          [...node.attributes].some(attr => !/^(?:lang|dir|charset|name|content|http-equiv|type|href)$/u.test(attr.name))) return;
      if (node.matches("style") && !await passive("index.css", Buffer.from(node.textContent))) return;
    }
    const { body } = document;
    const link = body.querySelector("a");
    if (body.children.length > 1 || body.querySelectorAll("a").length > 1 ||
        body.textContent.trim() !== (link?.textContent.trim() ?? "") ||
        (link && destination(link.getAttribute("href")) !== path)) return;
    return prefix + path;
  } catch {
    // Failed parsing cannot make a competing page disappear.
    return;
  } finally { dom?.window.close(); }
}

/** Parse inert markup. Ignore anchors, scripts, JS expressions, embedded documents and speculative resource hints. */
async function references(entry, html, verified) {
  const { JSDOM } = await import("jsdom");
  const { default: postcss } = await import("postcss");
  const dom = JSDOM.fragment(text(html));
  const paths = new Set();
  if (dom.querySelector("base[href]")) return paths;
  const add = (parent, value, type) => {
    const path = localPath(parent, value, type);
    if (path && paths.size < 64) paths.add(path);
    return path;
  };
  function scanStyles(parent, css) {
    postcss.parse(css).walkDecls(decl => {
      const type = decl.prop === "src" && decl.parent.name === "font-face" ? font :
        /^(?:background(?:-image)?|mask(?:-image)?|list-style-image)$/iu.test(decl.prop) ? image : undefined;
      if (!type) return;
      const value = /^url\(\s*(["']?)([a-z0-9_./-]+)\1\s*\)/iu.exec(decl.value);
      if (value) add(parent, value[2], type);
    });
  }
  for (const node of dom.querySelectorAll("img[src]")) add(entry, node.getAttribute("src"), image);
  for (const node of dom.querySelectorAll("link[href]")) {
    const rel = node.getAttribute("rel")?.toLowerCase();
    const href = node.getAttribute("href");
    if (rel === "preload" && node.getAttribute("as") === "font") add(entry, href, font);
    if (rel === "stylesheet") add(entry, href, stylesheet);
  }
  for (const node of dom.querySelectorAll("style")) scanStyles(entry, node.textContent);
  // Discover resources only from already-bound styles. Never follow references in added files.
  let budget = 512 * 1024;
  for (const path of [...paths]) {
    if (!stylesheet.test(path)) continue;
    const bytes = verified(path);
    if (!bytes || bytes.length > budget) continue;
    budget -= bytes.length;
    scanStyles(path, text(bytes));
  }
  return paths;
}

// A same-origin SVG can be active content if navigated to directly. Permit only passive vector shapes.
async function staticImage(bytes) {
  const svg = text(bytes);
  if (/<[!?](?!--)/u.test(svg)) return false;
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(svg, { contentType: "image/svg+xml" });
  try {
    const doc = dom.window.document;
    return doc.documentElement.localName === "svg" && [...doc.querySelectorAll("*")].every(node =>
      node.namespaceURI === "http://www.w3.org/2000/svg" &&
      /^(?:svg|g|path|rect|circle|ellipse|polygon|polyline|line|desc|title)$/u.test(node.localName) &&
      [...node.attributes].every(a =>
        /^(?:xmlns|class|id|viewBox|width|height|role|aria-label|aria-hidden|fill|fill-rule|opacity|stroke|stroke-width|stroke-linecap|stroke-linejoin|transform|points|d|cx|cy|r|rx|ry|[xy][12]?)$/u.test(a.name) &&
        !/url\s*\(|\\/iu.test(a.value)));
  } finally { dom.window.close(); }
}

async function passive(path, bytes) {
  if (stylesheet.test(path)) {
    // Supplemental styles are self-contained. Existing, bound styles retain their original behavior.
    const css = text(bytes);
    if (/[\\\x00]|@import|url\s*\(|image-set\s*\(|expression\s*\(|javascript:/iu.test(css)) return false;
    const { default: postcss } = await import("postcss");
    postcss.parse(css);
    return true;
  }
  if (/\.svg$/iu.test(path)) return staticImage(bytes);
  if (font.test(path)) return bytes.toString("ascii", 0, 4) === (/\.woff2$/iu.test(path) ? "wOF2" : "wOFF");
  const magic = bytes.toString("hex", 0, 12);
  if (/\.png$/iu.test(path)) return magic.startsWith("89504e470d0a1a0a");
  if (/\.jpe?g$/iu.test(path)) return magic.startsWith("ffd8ff");
  if (/\.gif$/iu.test(path)) return /^47494638(?:37|39)61/u.test(magic);
  return /\.webp$/iu.test(path) && /^52494646.{8}57454250/u.test(magic);
}

/** Limit the authenticated fixture API's response before buffering it, even when chunked. */
export async function readReplayStaticBody(response, limit) {
  const length = response.headers.get("content-length");
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1024 * 1024 ||
      response.status !== 200 || response.redirected || !response.body ||
      !/^application\/octet-stream(?:;|$)/iu.test(response.headers.get("content-type") ?? "") ||
      (length !== null && (!/^\d+$/u.test(length) || Number(length) > limit))) {
    await response.body?.cancel();
    return;
  }
  let total = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) return;
    chunks.push(chunk);
  }
  if (total && (length === null || total === Number(length))) return Buffer.concat(chunks, total);
}

/**
 * Call after receipt files have priority in the cache. readCommitFile(commit, path, limit) must
 * read only that immutable Git blob in this benchmark project. Retain nothing in the evidence map.
 * The returned adapter accepts the selected replay page alongside the renderer input after shutdown.
 */
export async function prepareReplayStatics(receipts, committedFiles, readCommitFile, remainingBytes) {
  const extra = new Map();
  let attempts = maxFiles, pages = 4;
  let remaining = Number.isSafeInteger(remainingBytes) ? Math.min(remainingBytes, maxBytes) : 0;
  for (const row of receipts) {
    if (remaining <= 0 || attempts <= 0 || pages <= 0) break;
    const report = row.report;
    const change = report?.repositoryChanges;
    const commit = change?.commitSha;
    if (row.policy !== "workspaceChanges" || row.workKind === "design" || report?.taskId !== row.id ||
        !report?.attemptId || change?.mode !== "commit" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(commit)) continue;
    const reported = new Map(report.files.map(file => [file.path, file]));
    const verified = (path, roots) => {
      const file = reported.get(path);
      const bytes = committedFiles.get(commit + ":" + path);
      if (file && row.evidenceRefs?.includes(file.referenceId) && bytes?.length && bytes.length <= maxSource &&
          digest(bytes) === file.digest) {
        roots.set(path, file.digest);
        return bytes;
      }
    };
    for (const entry of reported.keys()) {
      if (!/^[a-z0-9_./-]+\.html?$/iu.test(entry) || !replayAsset(entry) || entry.startsWith("output/") ||
          !report.checks.some(check => check.outcome === "passed" && row.checkRefs?.includes(check.referenceId) &&
            check.files.includes(entry))) continue;
      if (pages-- <= 0 || remaining <= 0 || attempts <= 0) break;
      const roots = new Map();
      const html = verified(entry, roots);
      if (!html) continue;
      const files = [];
      let paths;
      try { paths = await references(entry, html, path => verified(path, roots)); } catch { continue; }
      for (const path of paths) {
        if (reported.has(path)) continue;
        if (remaining <= 0 || attempts-- <= 0) break;
        const limit = Math.min(remaining, stylesheet.test(path) ? maxSource : /\.svg$/iu.test(path) ? 64 * 1024 : 1024 * 1024);
        try {
          const bytes = await readCommitFile(commit, path, limit);
          if (!Buffer.isBuffer(bytes) || !bytes.length) continue;
          remaining -= bytes.length;
          if (bytes.length > limit) continue;
          if (await passive(path, bytes)) files.push([path, Buffer.from(bytes)]);
        } catch { /* Optional resources cannot block or change delivery verification. */ }
      }
      if (files.length) {
        if (!extra.has(row)) extra.set(row, new Map());
        extra.get(row).set(entry, { commit, files, roots });
      }
    }
  }
  return (input, page) => {
    const found = extra.get(page?.row)?.get(page.path);
    if (!found || found.commit !== page.source?.commit || page.path !== input.entry) return input;
    const bound = new Map(input.files);
    if ([...found.roots].some(([path, hash]) => !bound.has(path) || digest(bound.get(path)) !== hash) ||
        found.files.some(([path]) => bound.has(path) || page.bound.has(path))) return input;
    const files = [...input.files, ...found.files];
    if (files.length > 64 || files.reduce((n, [, bytes]) => n + bytes.length, 0) > 24 * 1024 * 1024) return input;
    return { ...input, files };
  };
}
