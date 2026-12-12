/** P10SETTINGSDESIGN-01: one glyph per Settings category, drawn like FactoryIcon but kept in the lazy Settings chunk. */

export type SettingsCategoryIconName =
  | "general" | "personalization" | "agents" | "mcp" | "own-tools" | "token-budget"
  | "limits" | "remote-machines" | "tool-approvals" | "checks" | "github" | "phone" | "data-support";

const PATHS: Readonly<Record<SettingsCategoryIconName, React.ReactNode>> = {
  // A box: the installed components.
  general: <><path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></>,
  // A palette: how Orchestra looks on this device.
  personalization: <><path d="M12 3a9 9 0 1 0 0 18c1.2 0 1.9-.8 1.9-1.8 0-.5-.2-.9-.5-1.2-.3-.4-.5-.8-.5-1.3 0-1 .8-1.7 1.8-1.7h2.1A4.2 4.2 0 0 0 21 10.8C21 6.5 17 3 12 3Z" />
    <circle cx="7.5" cy="11.5" r=".9" fill="currentColor" /><circle cx="10" cy="7.3" r=".9" fill="currentColor" />
    <circle cx="14.8" cy="7.3" r=".9" fill="currentColor" /></>,
  agents: <><rect x="4" y="7" width="16" height="13" rx="3" /><path d="M12 3v4M8.5 12h.01M15.5 12h.01M9 16h6" /></>,
  // A plug: servers the agents connect to.
  mcp: <><path d="M9 3v4M15 3v4" /><path d="M6.5 7h11v3.5a5.5 5.5 0 0 1-11 0z" /><path d="M12 16v5" /></>,
  // A wrench: the tools the agents bring themselves.
  "own-tools": <path d="M15.2 4.2a4.6 4.6 0 0 0-5.5 6.1L3.9 16.1a2 2 0 0 0 2.8 2.8l5.8-5.8a4.6 4.6 0 0 0 6.1-5.5l-2.7 2.7-2.4-.4-.4-2.4z" />,
  "tool-approvals": <><path d="m12 3 8 3v5c0 5-4 8-8 10-4-2-8-5-8-10V6z" /><path d="m8.5 11.5 2.5 2.5 4.5-5" /></>,
  // A gauge: how much one execution may spend.
  "token-budget": <><path d="M4.2 18.5a9 9 0 1 1 15.6 0" /><path d="m12 14 3.5-4.5" /><circle cx="12" cy="14" r="1.2" /></>,
  // Sliders: the adjustable limits.
  limits: <><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" /><path d="M15 4v4M9 10v4M17 16v4" /></>,
  // Two stacked machines.
  "remote-machines": <><rect x="3" y="3.5" width="18" height="7" rx="2" /><rect x="3" y="13.5" width="18" height="7" rx="2" /><path d="M7 7h.01M7 17h.01" /></>,
  // A checked circle: commands that check every result.
  checks: <><circle cx="12" cy="12" r="9" /><path d="m8.3 12.2 2.5 2.5 5-5.2" /></>,
  // A branch: the project's Git source and GitHub.
  github: <><circle cx="6.5" cy="5.5" r="2" /><circle cx="6.5" cy="18.5" r="2" /><circle cx="17.5" cy="7.5" r="2" /><path d="M6.5 7.5v9M17.5 9.5c0 4-4 5-8.5 7" /></>,
  // A phone: the project chat away from this computer.
  phone: <><rect x="7" y="2.5" width="10" height="19" rx="2.2" /><path d="M11 18.5h2" /></>,
  // A cylinder: project data and diagnostics.
  "data-support": <><ellipse cx="12" cy="5.5" rx="8" ry="2.5" /><path d="M4 5.5v13c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-13" /><path d="M4 12c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5" /></>,
};

/** Render one decorative category glyph; the tab's text names it. */
export function SettingsCategoryIcon({ name, size = 16 }: { readonly name: SettingsCategoryIconName; readonly size?: number }) {
  return (
    <svg className="factory-icon settings-category-icon" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
