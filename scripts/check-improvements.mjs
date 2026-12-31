/** Read the maintained improvement list and surface remaining checks during standard verification. */
import { readFileSync, statSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const folder = resolve(root, "docs");
const source = readFileSync(resolve(folder, "IMPROVEMENTS.md"), "utf8");
const sections = [...source.matchAll(/^## (\d+)\. (.+)$/gm)];
const summary = process.argv.includes("--summary");
const errors = [];
let total = 0, open = 0, complete = 0;

for (const [index, section] of sections.entries()) {
  const [, id, title] = section;
  if (Number(id) !== index + 1) errors.push("Unexpected priority number " + id);
  const body = source.slice(section.index + section[0].length).split(/^## /m)[0];
  const checks = [...body.matchAll(/^- \[([ x])\] (.+)$/gm)];
  if (!checks.length) errors.push("Missing acceptance checks for " + title);
  const pending = checks.filter(row => row[1] === " ");
  total += checks.length;
  open += pending.length;
  if (!pending.length && checks.length) complete++;
  if (!summary) {
    console.log("\n" + section[0].slice(3) + " (" + (checks.length - pending.length) + "/" + checks.length + ")");
    for (const row of pending) console.log("  - " + row[2]);
  }
  for (const [, mark, check] of checks) {
    const links = [...check.matchAll(/\]\(([^)]+)\)/g)];
    if (mark === "x" && !links.length) errors.push("Missing evidence for " + check);
    for (const [, target] of links) {
      const path = resolve(folder, target.split("#")[0]);
      const local = relative(root, path);
      if (isAbsolute(local) || local.startsWith(".." + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
        errors.push("Missing repository evidence " + target);
      }
    }
  }
}
if (sections.length < 12) errors.push("Keep priorities 1 through 12 in the tracker, including completed work.");
console.log("\n" + complete + "/" + sections.length + " priorities closed. " +
  (total - open) + "/" + total + " checks marked complete. " + (open === 1 ? "1 check remains." : open + " checks remain."));
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
