/** Size verified source hints without altering the assignment or its underlying evidence. */
import type { ManagerProjectContinuityContext } from "../../ports/index.js";

type Knowledge = NonNullable<ManagerProjectContinuityContext["sourceKnowledge"]>;

/** Keep references only to destinations visible in this same partial view. */
export function visibleSourceModules(modules: Knowledge["modules"]) {
  const delivered = new Set(modules.map(entry => entry.path));
  return modules.map(({ imports, ...item }) => {
    const links = imports?.filter(link => delivered.has(link.target));
    return links?.length ? { ...item, imports: links } : item;
  });
}

/** The caller measures the complete escaped envelope. If it overflows, retain
 * the longest ranked prefix that fits. Never split a symbol or omit a digest. */
export function fitSourceBrief(knowledge: Knowledge, fits: (value: Knowledge) => boolean): Knowledge | undefined {
  if (fits(knowledge)) return knowledge;
  let low = 1, high = knowledge.modules.length - 1;
  let best: Knowledge | undefined;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const next = { ...knowledge, modules: visibleSourceModules(knowledge.modules.slice(0, count)) };
    if (fits(next)) {
      best = next;
      low = count + 1;
    } else high = count - 1;
  }
  return best;
}
