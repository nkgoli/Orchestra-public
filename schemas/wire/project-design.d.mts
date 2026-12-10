/** ADR-360/UI-175: the shared project design wire contract. */
export type {
  ProjectDesignView, ProjectDesignTokens, ProjectDesignScreen, ProjectDesignBlock, ProjectDesignBlocks, ProjectDesignListItem, ProjectDesignRevision,
  ProjectDesignColor, ProjectDesignColorOrNone, ProjectDesignStackBlock, ProjectDesignGridBlock, ProjectDesignCardBlock, ProjectDesignHeadingBlock,
  ProjectDesignTextBlock, ProjectDesignImageBlock, ProjectDesignBadgeBlock, ProjectDesignStatBlock, ProjectDesignProgressBlock, ProjectDesignDividerBlock,
  ProjectDesignSpacerBlock, ProjectDesignButtonBlock, ProjectDesignInputBlock, ProjectDesignSelectBlock, ProjectDesignToggleBlock, ProjectDesignNavBarBlock,
  ProjectDesignTabsBlock, ProjectDesignListBlock, ProjectDesignComponent, ProjectDesignComponentBlock, ProjectDesignThemeSuggestion,
} from './project-design.v1.js';
/** ADR-484: the design theme catalog as Design mode's Themes shows it for one design. */
export type { ProjectDesignThemesView, ProjectDesignThemeEntry, ProjectDesignThemeSuggestionView } from './project-design-themes.v1.js';
/** ADR-485: the design templates as Design mode's New design lists them. */
export type { ProjectDesignTemplatesView, ProjectDesignTemplateEntry, ProjectDesignTemplateScreen, ProjectDesignTemplateSourceView } from './project-design-templates.v1.js';
export { parseProjectDesignView, parseProjectDesignThemesView, parseProjectDesignTemplatesView } from './project-design.mjs';
