/** Validate the bounded, metadata-only reliability view shared by the local service and desktop. */
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = t => typeof t === "string" && Number.isFinite(Date.parse(t)) && new Date(t).toISOString() === t;
const duration = n => n === null || count(n);
const keys = (row, names) => row && typeof row === "object" && !Array.isArray(row) &&
  Object.keys(row).length === names.length && names.every(name => Object.hasOwn(row, name));

/** Match the requested project and page, and ensure that percentages have valid denominators. */
export function parseProjectReliability(value, projectId, offset) {
  const causes = ["checks", "timeout", "conflict", "blocked"];
  if (!keys(value, ["projectId", "tasks", "completed", "affected", "recovered", "reverted", "causes", "weeks", "offset", "features"]) ||
      value.projectId !== projectId || value.offset !== offset ||
      ![value.offset, value.tasks, value.completed, value.affected, value.recovered, value.reverted].every(count) ||
      value.recovered > value.affected || value.affected > value.tasks || value.completed > value.tasks ||
      value.reverted > value.tasks || !keys(value.causes, causes) ||
      !causes.every(name => count(value.causes[name]) && value.causes[name] <= value.affected) ||
      !Array.isArray(value.weeks) || value.weeks.length !== 4 ||
      !value.weeks.every((row, index) => keys(row, ["start", "features", "medianMs"]) &&
        time(row.start) && count(row.features) && duration(row.medianMs) &&
        (row.features || row.medianMs === null) && (!index || Date.parse(row.start) - Date.parse(value.weeks[index - 1].start) === 604800000)) ||
      value.weeks.reduce((n, week) => n + week.features, 0) > value.completed ||
      !Array.isArray(value.features) || value.features.length !== Math.min(10, Math.max(0, value.completed - offset)) ||
      !value.features.every(row => keys(row, ["title", "tasks", "completedAt", "elapsedMs"]) &&
        typeof row.title === "string" && row.title.length > 0 && row.title.length <= 160 && count(row.tasks) &&
        row.tasks > 0 && row.tasks <= value.tasks && time(row.completedAt) && duration(row.elapsedMs))) {
    throw new Error("PROJECT_RELIABILITY_INVALID");
  }
  return structuredClone(value);
}
