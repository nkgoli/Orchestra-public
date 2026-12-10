/**
 * ADR-485: write the domain's design template catalog from service/design-templates, or check that it is current (`--check`, run
 * by the service build). index.json lists the templates in the order Design mode shows them. Each template is a folder:
 * template.json names it, its kinds of project, device, starting theme and screens; style.css is its stylesheet, after the shared
 * base.css; each screen is <id>.html. `{{> name}}` includes the folder's _name.html, and with `active=<key>` that part's
 * `{{on:<key>}}` marks read " on" (the others read nothing). The service checks every template with the design scanner in its tests.
 * Sources are read with LF line endings, so a checkout that writes CRLF generates the same catalog. ADR-486: a template that
 * names its `source` was imported by scripts/import-design-templates.mjs; its stylesheet is its own, without base.css, its
 * screens hold no includes, and its source's licence in licences/<source>.txt travels in the catalog.
 */
import { expandTemplateScreen, readTemplateText } from "./lib/design-template-partials.mjs";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const ROOT = "service/design-templates";
const TARGET = "service/src/domain/project-design-template-catalog.ts";
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const check = process.argv.includes("--check");

const index = JSON.parse(await readTemplateText(`${ROOT}/index.json`));
const notices = new Map();
const fits = JSON.parse(await readTemplateText("service/design-themes/curation.json")).fits;
const base = (await readTemplateText(`${ROOT}/base.css`)).trim();
const templates = [];
for (const id of index.templates) {
  if (!NAME.test(id)) throw new Error(`DESIGN_TEMPLATES_ID_INVALID: ${id}`);
  const folder = `${ROOT}/${id}`;
  const meta = JSON.parse(await readTemplateText(`${folder}/template.json`));
  const fields = Object.keys(meta).filter((key) => key !== "source" && key !== "look").sort().join(" ");
  // A template's look: the fonts and corners it keeps on its own starting theme, as a design's tokens name them.
  if (meta.look !== undefined && (typeof meta.look !== "object" || Object.keys(meta.look).some((key) => !["font", "headingFont", "radius"].includes(key))
    || Object.entries(meta.look).some(([key, value]) => key === "radius" ? !Number.isInteger(value) : !NAME.test(value)))) {
    throw new Error(`DESIGN_TEMPLATES_LOOK_INVALID: ${id}`);
  }
  if (fields !== "device fits id name screens summary theme" || meta.id !== id) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} (${fields})`);
  const imported = meta.source;
  if (imported !== undefined) {
    const keys = Object.keys(imported).sort().join(" ");
    if (keys !== "commit key licence name pages url" || !NAME.test(imported.key) || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/u.test(imported.url)
      || !/^[0-9a-f]{40}$/u.test(imported.commit) || !["MIT", "ISC", "Apache-2.0", "CC0-1.0"].includes(imported.licence)
      || typeof imported.name !== "string" || imported.name.length < 1 || imported.name.length > 60) {
      throw new Error(`DESIGN_TEMPLATES_SOURCE_INVALID: ${id}`);
    }
    if (!notices.has(imported.key)) notices.set(imported.key, (await readTemplateText(`${ROOT}/licences/${imported.key}.txt`)).trim());
  }
  if (typeof meta.name !== "string" || meta.name.length < 1 || meta.name.length > 60) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} name`);
  if (typeof meta.summary !== "string" || meta.summary.length < 1 || meta.summary.length > 280) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} summary`);
  if (!Array.isArray(meta.fits) || meta.fits.length < 1 || meta.fits.some((fit) => !fits.includes(fit))) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} fits`);
  if (!["desktop", "tablet", "phone"].includes(meta.device) || !NAME.test(meta.theme)) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} device or theme`);
  if (!Array.isArray(meta.screens) || meta.screens.length < 1) throw new Error(`DESIGN_TEMPLATES_META_INVALID: ${id} screens`);
  const own = (await readTemplateText(`${folder}/style.css`)).trim();
  const css = imported === undefined ? `${base}\n\n${own}` : own;
  const screens = [];
  for (const screen of meta.screens) {
    if (!NAME.test(screen.id) || typeof screen.title !== "string" || Object.keys(screen).sort().join(" ") !== "id title") {
      throw new Error(`DESIGN_TEMPLATES_SCREEN_INVALID: ${id} ${JSON.stringify(screen)}`);
    }
    const markup = await readTemplateText(`${folder}/${screen.id}.html`);
    screens.push({ id: screen.id, title: screen.title, html: imported === undefined ? await expandTemplateScreen(folder, markup) : markup.trim() });
  }
  const entry = { id, name: meta.name, summary: meta.summary, fits: meta.fits, device: meta.device, theme: meta.theme,
    ...(meta.look === undefined ? {} : { look: meta.look }),
    ...(imported === undefined ? {} : { source: { key: imported.key, name: imported.name, url: imported.url, licence: imported.licence } }), css, screens };
  templates.push({ ...entry, digest: createHash("sha256").update(JSON.stringify(entry)).digest("hex").slice(0, 16) });
}

const content = `// Generated by scripts/generate-design-templates.mjs from service/design-templates. Do not edit.
import type { ProjectDesignTemplateSource } from "./project-design-templates.js";

/** ADR-485: every design template, in the order Design mode lists them, with the digest of what it holds. */
export const PROJECT_DESIGN_TEMPLATE_SOURCES: readonly ProjectDesignTemplateSource[] = [
${templates.map(({ id, name, summary, fits: kinds, device, theme, look, source: from, digest, css, screens }) =>
    `  ${JSON.stringify({ id, name, summary, fits: kinds, device, theme, ...(look === undefined ? {} : { look }), ...(from === undefined ? {} : { source: from }), digest, css, screens })},`).join("\n")}
];

/** ADR-486: the licence of each source imported templates came from, by its key. */
export const PROJECT_DESIGN_TEMPLATE_NOTICES: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries([...notices].sort(([a], [b]) => a.localeCompare(b))), null, 2)};
`;
if (check) {
  if ((await readFile(TARGET, "utf8")).replaceAll("\r\n", "\n") !== content) {
    throw new Error(`DESIGN_TEMPLATES_STALE: ${TARGET}; run node scripts/generate-design-templates.mjs`);
  }
} else {
  await writeFile(TARGET, content);
}
