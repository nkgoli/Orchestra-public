import { readFile } from "node:fs/promises";

/** A source file's text with LF line endings. */
export async function readTemplateText(path) {
  return (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
}

/** A screen's markup with its includes written out, trimmed; an include that is missing or never closes is refused. */
export async function expandTemplateScreen(folder, html) {
  let result = "";
  let rest = html;
  for (let at = rest.indexOf("{{>"); at >= 0; at = rest.indexOf("{{>")) {
    const end = rest.indexOf("}}", at);
    const match = end < 0 ? null : /^\{\{> ([a-z0-9-]+)(?: active=([a-z0-9-]+))?$/u.exec(rest.slice(at, end));
    if (match === null) throw new Error(`DESIGN_TEMPLATES_INCLUDE_INVALID: ${folder} ${rest.slice(at, at + 40)}`);
    const part = (await readTemplateText(`${folder}/_${match[1]}.html`)).trim()
      .replace(/\{\{on:([a-z0-9-]+)\}\}/gu, (_mark, key) => key === match[2] ? " on" : "");
    result += rest.slice(0, at) + part;
    rest = rest.slice(end + 2);
  }
  if (/\{\{/u.test(rest) || /\{\{/u.test(result)) throw new Error(`DESIGN_TEMPLATES_INCLUDE_INVALID: ${folder} unexpanded {{`);
  return (result + rest).trim();
}
