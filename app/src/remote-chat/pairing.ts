/** Read a pairing capability without ever navigating to or requesting the supplied link. */
export function pairingTokenFromInput(input: string, origin: string): string {
  const value = input.trim();
  if (value.length === 0 || value.length > 2048) throw new Error("PAIRING_INPUT_INVALID");
  if (!value.includes("://")) return value;
  const link = new URL(value);
  if (link.origin !== origin || link.username || link.password) throw new Error("PAIRING_INPUT_INVALID");
  const fragment = new URLSearchParams(link.hash.slice(1));
  const token = fragment.get("pairingToken") ?? fragment.get("pairing");
  if (token === null || token.length === 0) throw new Error("PAIRING_INPUT_INVALID");
  return token;
}

/** Remove even malformed fragments before network requests or renderer mounting. */
export function consumePairingFragment(location: Pick<Location, "hash" | "pathname" | "search">,
  history: Pick<History, "replaceState">): string | undefined {
  if (!location.hash) return undefined;
  const fragment = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  return fragment.get("pairingToken") ?? fragment.get("pairing") ?? undefined;
}
