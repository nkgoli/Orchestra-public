/** Shared, local name search for the project chooser and the landing page. */
import { useState } from "react";
import type { ProjectSummary } from "../core/project-summary.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./project-entry.css";

/** Match the whole catalog in its existing order. Enter opens a unique match for viewing only. */
export function useProjectFilter(projects: readonly ProjectSummary[], open: (id: string) => void, disabled = false) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const results = term ? projects.filter(project => project.name.toLocaleLowerCase().includes(term)) : projects;
  const clear = () => setQuery("");
  const search = <label className="project-filter">
    <FactoryIcon name="search" size={16} />
    <input type="search" aria-label="Find a project" placeholder="Find a project" disabled={disabled} value={query}
      onChange={event => setQuery(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || disabled) return;
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          clear();
        }
        if (event.key === "Enter" && term && results.length === 1) {
          event.preventDefault();
          open(results[0].id);
        }
      }} />
    <span aria-live="polite" aria-atomic="true">{term && (results.length === 1 ? "1 match" : results.length + " matches")}</span>
  </label>;
  return { search, clear, results, filtering: Boolean(term) };
}
