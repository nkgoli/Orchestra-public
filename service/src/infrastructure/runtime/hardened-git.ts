/** Construct service-owned Git invocations with restricted configuration and transports. Source normalization validates local roots or HTTPS destinations and pins vetted DNS answers for Git’s connection. */
import { lookup as dnsLookup } from "node:dns/promises";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { posix, win32 } from "node:path";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const CHILD_ENVIRONMENT = [
  "APPDATA",
  "COMSPEC",
  "HOME",
  "LOCALAPPDATA",
  "PATH",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "WINDIR",
] as const;

export type HardenedGitTransport = "none" | "local" | "https";

export interface HardenedGitCloneSource {
  readonly value: string;
  readonly transport: Exclude<HardenedGitTransport, "none">;
  /**
   * `http.curloptResolve` value pinning the exact addresses this module vetted.
   *
   * Validating a hostname and then handing Git the hostname lets a second, attacker-timed
   * DNS answer decide where the clone actually goes. Pinning the resolved addresses closes
   * that window; TLS still verifies against the hostname, so certificate checking is
   * unchanged (NFR-SEC-001).
   */
  readonly resolveOverride?: string;
}

export interface HardenedGitHostResolver {
  resolve(hostname: string): Promise<readonly string[]>;
}

/**
 * Builds the fixed Git perimeter used by service-owned workspace operations.
 * Repository data cannot enable hooks, helpers, pagers, external diffs, or a
 * transport that the exact operation did not admit.
 */
export function hardenedGitArguments(
  arguments_: readonly string[],
  transport: HardenedGitTransport = "none",
  resolveOverride?: string,
): readonly string[] {
  return [
    "--no-replace-objects",
    ...(transport === "https" && resolveOverride !== undefined
      ? ["-c", `http.curloptResolve=${resolveOverride}`]
      : []),
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    "-c",
    "credential.helper=",
    "-c",
    "core.pager=cat",
    "-c",
    "interactive.singleKey=false",
    "-c",
    "diff.external=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "tag.gpgSign=false",
    "-c",
    "core.attributesFile=",
    "-c",
    "core.quotePath=false",
    "-c",
    "core.longpaths=true",
    // A completed service command must not leave background maintenance moving
    // object files while the next bounded capture is reading that repository.
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "protocol.allow=never",
    "-c",
    `protocol.file.allow=${transport === "local" ? "always" : "never"}`,
    "-c",
    `protocol.https.allow=${transport === "https" ? "always" : "never"}`,
    ...arguments_,
  ];
}

/** Ambient credentials and Git configuration never enter a service Git child. */
export function hardenedGitEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const byUpperName = new Map(
    Object.entries(parent).map(([name, value]) => [name.toUpperCase(), value]),
  );
  return {
    ...Object.fromEntries(
      CHILD_ENVIRONMENT.flatMap((name) => {
        const value = byUpperName.get(name);
        return value === undefined ? [] : [[name, value]];
      }),
    ),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_SSH_COMMAND: "",
    GIT_PAGER: "cat",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

/**
 * Phase 8 admits only a canonical local repository or credential-free HTTPS.
 * SSH, file URLs, scp syntax, UNC shares, device paths, URL credentials, and
 * option-like values remain unavailable until a typed remote-Git grant exists.
 */
export async function normalizeHardenedGitCloneSource(
  candidate: string,
  resolver: HardenedGitHostResolver = SYSTEM_HOST_RESOLVER,
): Promise<HardenedGitCloneSource> {
  const value = candidate.trim();
  if (
    value.length === 0 ||
    value.length > 4_096 ||
    value.startsWith("-") ||
    /[\0-\x1f\x7f]/u.test(value)
  ) {
    throw new Error("LOCAL_CODING_GIT_REPOSITORY_INVALID");
  }
  if (win32.isAbsolute(value) || posix.isAbsolute(value)) {
    if (
      value.startsWith("\\\\") ||
      value.startsWith("//") ||
      value.startsWith("\\\\?\\") ||
      value.startsWith("\\\\.\\")
    ) {
      throw new Error("LOCAL_CODING_GIT_REPOSITORY_TRANSPORT_FORBIDDEN");
    }
    return { value: await realpath(value), transport: "local" };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("LOCAL_CODING_GIT_REPOSITORY_INVALID");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new Error("LOCAL_CODING_GIT_REPOSITORY_TRANSPORT_FORBIDDEN");
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (hostname.toLowerCase() === "localhost" || hostname.toLowerCase().endsWith(".localhost")) {
    throw new Error("LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN");
  }
  const literal = isIP(hostname) !== 0;
  const addresses = literal ? [hostname] : await resolver.resolve(hostname);
  if (addresses.length === 0 || addresses.some(isNonPublicAddress)) {
    throw new Error("LOCAL_CODING_GIT_REPOSITORY_DESTINATION_FORBIDDEN");
  }
  const port = url.port.length > 0 ? url.port : "443";
  return {
    value: url.toString(),
    transport: "https",
    // A literal host needs no pin: there is no name for a later answer to re-point.
    ...(literal
      ? {}
      : {
          resolveOverride: `${url.hostname}:${port}:${
            addresses.map(curlResolveAddress).join(",")
          }`,
        }),
  };
}

/** curl's --resolve address form: IPv6 is bracketed so its colons cannot be misread. */
function curlResolveAddress(address: string): string {
  return isIP(address) === 6 ? `[${address}]` : address;
}

const SYSTEM_HOST_RESOLVER: HardenedGitHostResolver = {

  /** Collect all system DNS answers so destination validation can reject any disallowed address. */
  async resolve(hostname) {
    return (await dnsLookup(hostname, { all: true, verbatim: true }))
      .map(({ address }) => address);
  },
};

/** Reject the listed private, local, multicast and embedded IPv4 destinations, including addresses that cannot be classified. */
function isNonPublicAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (isIP(normalized) === 4) {
    const [first = -1, second = -1] = normalized.split(".").map(Number);
    return first === 0 || first === 10 || first === 127 || first >= 224 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 198 && (second === 18 || second === 19));
  }
  if (isIP(normalized) === 6) {
    const groups = ipv6Groups(normalized);
    // An address this parser cannot decompose is not a destination we can vouch for.
    if (groups === undefined) return true;
    // Every embedded-IPv4 form reaches the same v4 address space and must be judged by
    // the v4 rules: 4-in-6 mapped (::ffff:0:0/96), the deprecated IPv4-compatible form
    // (::/96), and the NAT64 well-known prefix (64:ff9b::/96). The judgement reads the
    // address bits, never its spelling: the WHATWG URL parser rewrites the dotted quad
    // of a literal host into hexadecimal, so `https://[::ffff:127.0.0.1]/` arrives here
    // as `::ffff:7f00:1` and a text match on `a.b.c.d` would never fire.
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    const zeroThrough4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    const nat64WellKnown = g0 === 0x64 && g1 === 0xff9b;
    if (
      (zeroThrough4 && (g5 === 0 || g5 === 0xffff)) ||
      (nat64WellKnown && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
    ) {
      return isNonPublicAddress(
        `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`,
      );
    }
    // Any other NAT64 spelling (including the 64:ff9b:1::/48 local-use prefix) still
    // translates to IPv4 at the far end, and we cannot tell which address.
    if (nat64WellKnown) return true;
    return (
      (g0 & 0xfe00) === 0xfc00 || // fc00::/7   unique-local
      (g0 & 0xffc0) === 0xfe80 || // fe80::/10  link-local
      (g0 & 0xff00) === 0xff00 // ff00::/8   multicast, mirroring the v4 224+ rule
    );
  }
  return true;
}

/**
 * Expands a validated IPv6 literal into its eight 16-bit groups so containment can be
 * decided on bits. Accepts both spellings of an embedded IPv4 tail, because callers
 * receive addresses from two sources that disagree: `dns.lookup` yields the dotted form
 * (`::ffff:127.0.0.1`) while `new URL(...).hostname` yields the hexadecimal one
 * (`::ffff:7f00:1`). Returns undefined for anything it cannot fully decompose.
 */
function ipv6Groups(address: string): readonly number[] | undefined {
  const value = address.split("%", 1)[0]!;
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(value);
  let text = value;
  if (dotted !== null) {
    const octets = dotted[1]!.split(".").map(Number);
    if (octets.some((octet) => !Number.isInteger(octet) || octet > 255)) {
      return undefined;
    }
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${value.slice(0, dotted.index)}${hextet(a, b)}:${hextet(c, d)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const lead = hextets(halves[0]!);
  const trail = halves.length === 2 ? hextets(halves[1]!) : [];
  if (lead === undefined || trail === undefined) return undefined;
  const gap = 8 - lead.length - trail.length;
  if (halves.length === 1 ? gap !== 0 : gap < 1) return undefined;
  return [...lead, ...Array<number>(gap).fill(0), ...trail];
}

/** Parses one colon-separated half of an IPv6 literal into its 16-bit groups. */
function hextets(half: string): number[] | undefined {
  if (half.length === 0) return [];
  const groups = half.split(":");
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return undefined;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** Renders one 16-bit group from the two IPv4 octets it carries. */
function hextet(high: number, low: number): string {
  return ((high << 8) | low).toString(16);
}
