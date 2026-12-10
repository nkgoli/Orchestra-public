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
Start with the Task brief and the project's saved visual direction. Reuse its current summary, tokens, stylesheet and components. The human's latest edits take precedence. If your Task has no design reference and needs one, use design_list. Read the applicable or sole design with design_read. If several could apply, use the Task brief to distinguish them. If there is no clear reference, start with the project's existing screens and shared styles. When authoring a design, record the choices later Tasks should reuse in its summary and shared styles.

${TASK_DESIGN_GUIDES[id].instructions}

When building from a saved design, use design_read with tokens: true for its token file and generated style names.

For an implementation, use the selected browser-automation provider for the changed route. With bundled Playwright, use the READY Managed Preview and check its output revision and session generation. With an external browser, use a separately authorized URL it can reach. Private Preview and design links must stay in Orchestra's bundled browsers. If it is absent or stale, use the current Task's authorized local app or refresh the Preview when publication is in scope.
Exercise the changed primary flow. Inspect its resulting state and screenshot at the intended viewport and a narrower width for responsive layouts. When a reference screen is cited, compare the same state and width using design_screenshot or design_target. If assigned to implement, fix material issues in scope, reopen the updated build and recheck. On a review-only Task, report deviations and the steps that showed them.
For the implemented UI, use the selected browser-debugging provider to audit the same build. With bundled Chrome DevTools, run a Lighthouse audit and performance trace. Report the screen, action and observed outcome as a browser check with selected screenshots and audit findings. Identify any unavailable Preview, remaining discrepancy or unverified behavior. Keep private target URLs out of reports.
For a design-only Task, inspect the saved screen with design_screenshot or design_target, fix issues and recheck the revised rendering. Report the design revision and screen as a mockup review.`;
}
