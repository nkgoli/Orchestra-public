/** One way to show when a message was committed, shared by Project Chat and the remote web chat. */

/** Format a valid committed timestamp in the viewer’s locale, preserving unparseable source text. */
export function formatCommittedInstant(value: string): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(instant);
}
