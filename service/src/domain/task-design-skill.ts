/** Task-scoped visual design guidance selected by the Agent. */
export const TASK_DESIGN_SKILLS = ["interface-design", "frontend-design", "impeccable"] as const;
export type TaskDesignSkill = typeof TASK_DESIGN_SKILLS[number];

/** Validate the identifier at command and persistence boundaries. */
export function isTaskDesignSkill(value: unknown): value is TaskDesignSkill {
  return TASK_DESIGN_SKILLS.some(skill => skill === value);
}

/** Keep legacy design assignments useful without classifying unrelated Tasks by keywords. */
export function resolveTaskDesignSkill(selected: TaskDesignSkill | undefined, isDesignTask: boolean, hasDesignReference: boolean): TaskDesignSkill | undefined {
  return selected ?? (isDesignTask || hasDesignReference ? "interface-design" : undefined);
}

// Curated offline adaptations. The pinned sources, change notice and license terms ship with orchestra-design.
// Assigned Tasks and on-demand reads share the same instructions.
const TASK_DESIGN_GUIDES: Readonly<Record<TaskDesignSkill, { description: string; instructions: string }>> = {
  "interface-design": {
    description: "Product workflows, dashboards, forms and data-heavy screens.",
    instructions: `Start from the decision the person makes here. For a tool or dashboard, arrange the real records, fields and actions in the order people need them. Give comparable values a common baseline and unit. Put the next action beside the data it acts on.
Match the project's type roles, spacing increments, control heights and surface boundaries. Use density to support the work: rows for scanning many records, more space for reading or editing one. Show the active selection, keyboard focus, and what an empty result or failed save lets the person do next.`,
  },
  "frontend-design": {
    description: "Branded pages and public-facing experiences.",
    instructions: `Identify who this page is for and what they came to see or do. Choose one visual idea grounded in its actual subject, such as organizing an exhibition around its works or a release around the product in use. Give the most important content the first read and carry that idea through type, color and composition.
Work with the actual copy and available imagery. Choose a readable text measure, test where the headline wraps and give the main action a specific verb. Recompose the page at narrow widths so its reading order and subject survive. Use motion only where it communicates a change and respect reduced motion.`,
  },
  "impeccable": {
    description: "Review and refine an existing interface or interaction.",
    instructions: `Inspect the existing screen and its primary flow before editing. Look for concrete friction: two competing primary actions, a label that clips, lost keyboard focus, an error with no recovery, or repeated containers that obscure which items belong together.
Prioritize by impact on the person using the screen. Fix the highest-impact problem at its source, using existing styles and components when the problem recurs. Check contrast, line wrapping, focus order, narrow layouts and meaningful empty or error states where they apply. Preserve the parts of the flow that already work.`,
  },
};

/** List guide summaries without loading their instructions into a model turn. */
export function taskDesignSkillCatalog() {
  return TASK_DESIGN_SKILLS.map(id => ({ id, description: TASK_DESIGN_GUIDES[id].description }));
}

/** One addressed guide for both Task assignment and on-demand lookup. */
export function taskDesignSkillInstructions(id: TaskDesignSkill): string {
  return `Design skill: ${id}
Follow the Task brief and latest human edits. Reuse the project's saved visual direction, summary, tokens, stylesheet and components. If needed, use design_list and choose by the brief. When unclear, follow existing screens and shared styles. Save reusable choices in the design summary and styles.

${TASK_DESIGN_GUIDES[id].instructions}

Read saved designs via design_read with tokens: true for the token file and generated style names.

Test the changed route with the selected browser-automation provider. In bundled Playwright check the READY Managed Preview revision and session generation. If missing or stale, use the authorized local app or refresh Preview within publication scope. External browsers need a separately authorized URL. Keep private Preview and design links in bundled browsers and out of reports.
Exercise the changed primary flow. Check state and screenshots at target and narrower responsive widths. Compare cited screens at matching state and width with design_screenshot or design_target. Use the orchestra-browser probe where available for clipped or missing elements, geometry shifts, control states and motion. Fix in-scope issues, reopen the build and recheck affected views. Reviewers report deviations and reproduction steps only.
Audit that build with the selected browser-debugging provider. With bundled Chrome DevTools run Lighthouse and a performance trace. Report screen, action, result, selected screenshots, audit findings, any unavailable Preview, discrepancies and unverified behavior as a browser check.
Design only: inspect via design_screenshot or design_target, fix and recheck. Report the design revision and screen as a mockup review.`;
}
