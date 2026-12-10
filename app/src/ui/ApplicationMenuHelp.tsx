/** Provide the lazily loaded keyboard-navigation help sheet for application menus. */

import { SelectionSheet } from "./SelectionSheet.js";

/** UI-106/157: load menu guidance only when the user requests it. */
export default function ApplicationMenuHelp({ onClose }: { readonly onClose: () => void }) {
  return <SelectionSheet title="Menu keyboard shortcuts" closeLabel="Close menu keyboard shortcuts" onClose={onClose}>
    <div className="application-menu-help">
      <p><kbd>F10</kbd> focuses the menu bar. <kbd>Alt+F</kbd>, <kbd>Alt+E</kbd>, <kbd>Alt+V</kbd> and <kbd>Alt+H</kbd> open File, Edit, View and Help, and <kbd>Alt+A</kbd> opens Artifacts while a project is open.</p>
      <p>Arrow keys navigate, <kbd>Enter</kbd> chooses, and <kbd>Escape</kbd> dismisses.</p>
      <p>Text fields keep standard editing shortcuts. Opening projects or views never resumes agents.</p>
    </div>
  </SelectionSheet>;
}
