/** Discover nearby worker addresses through short-lived multicast queries and bounded offers. Observations are unauthenticated hints for pairing, not enrolled worker identity or execution authority. */
import { randomUUID } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isIP } from "node:net";

const FORMAT = "orchestra.nearby-worker-discovery.v1";
const MULTICAST_ADDRESS = "239.255.77.77";
const MULTICAST_PORT = 47_777;
const MAX_PACKET_BYTES = 1_024;
const MAX_RESULTS = 64;
const SCAN_DURATION_MS = 650;
const MAX_MESSAGE_LIFETIME_MS = 5_000;
const MAX_ANSWERED_SCANS = 256;
const OFFER_BURST = 8;
const OFFER_REFILL_PER_SECOND = 4;

export interface NearbyRemoteWorkerObservation {
  readonly discoveryId: string;
  readonly address: string;
  readonly lastSeenAt: string;
}

export interface NearbyRemoteWorkerAdvertisement {
  readonly discoveryId: string;
}

export interface NearbyDatagram {
  readonly bytes: Uint8Array;
  readonly address: string;
}

export interface NearbyDatagramPort {

  start(onMessage: (message: NearbyDatagram) => void): Promise<void>;
  sendMulticast(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/** Provide bounded IPv4 multicast packets with a link-local TTL for nearby discovery. */
export class UdpNearbyDatagramPort implements NearbyDatagramPort {
  #socket: Socket | undefined;

  /** Join the shared multicast group and forward only packets within the byte limit, closing on setup failure. */
  async start(onMessage: (message: NearbyDatagram) => void): Promise<void> {
    if (this.#socket !== undefined) return;
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    await new Promise<void>((resolve, reject) => {

      const fail = (error: Error): void => {
        socket.close();
        reject(error);
      };
      socket.once("error", fail);
      socket.once("listening", () => {
        socket.off("error", fail);
        try {
          socket.addMembership(MULTICAST_ADDRESS);
          socket.setMulticastTTL(1);
          socket.setMulticastLoopback(true);
          socket.on("error", () => undefined);
          resolve();
        } catch (error) {
          socket.close();
          reject(error);
        }
      });
      socket.on("message", (bytes: Buffer, remote: RemoteInfo) => {
        if (bytes.byteLength <= MAX_PACKET_BYTES) {
          onMessage({ bytes, address: remote.address });
        }
      });
      socket.bind({ port: MULTICAST_PORT, address: "0.0.0.0", exclusive: false });
    });
    this.#socket = socket;
  }

  /** Require an active socket and bounded packet before sending to the fixed discovery group. */
  async sendMulticast(bytes: Uint8Array): Promise<void> {
    const socket = this.#socket;
    if (socket === undefined) throw new Error("NEARBY_DISCOVERY_NOT_STARTED");
    if (bytes.byteLength > MAX_PACKET_BYTES) throw new Error("NEARBY_DISCOVERY_PACKET_BOUNDS");
    await new Promise<void>((resolve, reject) => {
      socket.send(bytes, MULTICAST_PORT, MULTICAST_ADDRESS, (error) => {
        if (error === null) resolve();
        else reject(error);
      });
    });
  }

  /** Clear the active socket reference and wait for datagram shutdown. */
  async close(): Promise<void> {
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket === undefined) return;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

interface QueryPacket {
  readonly format: typeof FORMAT;
  readonly kind: "query";
  readonly scanId: string;
  readonly expiresAt: string;
}

interface OfferPacket {
  readonly format: typeof FORMAT;
  readonly kind: "offer";
  readonly scanId: string;
  readonly discoveryId: string;
  readonly expiresAt: string;
}

interface ActiveScan {
  readonly results: Map<string, NearbyRemoteWorkerObservation>;
  readonly finish: (results: readonly NearbyRemoteWorkerObservation[]) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Coordinate bounded scans and rate-limited advertisements independently of authenticated worker enrollment. */
export class NearbyRemoteWorkerDiscovery {
  readonly #datagrams: NearbyDatagramPort;
  readonly #advertisement: () => NearbyRemoteWorkerAdvertisement | null;
  readonly #now: () => Date;
  readonly #nextId: () => string;
  readonly #active = new Map<string, ActiveScan>();
  readonly #answered = new Map<string, number>();
  #offerTokens = OFFER_BURST;
  #lastOfferRefillAt: number | undefined;
  #started = false;
  #starting: Promise<void> | undefined;
  #closed = false;

  /** Inject advertisement state and discovery clocks/IDs, defaulting transport to local UDP multicast. */
  constructor(input: {
    readonly datagrams?: NearbyDatagramPort;
    readonly advertisement: () => NearbyRemoteWorkerAdvertisement | null;
    readonly now?: () => Date;
    readonly nextId?: () => string;
  }) {
    this.#datagrams = input.datagrams ?? new UdpNearbyDatagramPort();
    this.#advertisement = input.advertisement;
    this.#now = input.now ?? (() => new Date());
    this.#nextId = input.nextId ?? randomUUID;
  }

  /** Coalesce concurrent datagram startup and refuse restart after this discovery service is closed. */
  async start(): Promise<void> {
    if (this.#closed) throw new Error("NEARBY_DISCOVERY_CLOSED");
    if (this.#started) return;
    if (this.#starting === undefined) {
      this.#starting = this.#datagrams.start((message) => this.#receive(message))
        .then(() => { this.#started = true; })
        .finally(() => { this.#starting = undefined; });
    }
    await this.#starting;
  }

  /** Publish a fresh query and collect up to the result limit during a short window, removing its timer/state on send failure. */
  async scan(): Promise<readonly NearbyRemoteWorkerObservation[]> {
    await this.start();
    const scanId = this.#nextId();
    const expiresAt = new Date(this.#now().getTime() + MAX_MESSAGE_LIFETIME_MS).toISOString();
    const query: QueryPacket = { format: FORMAT, kind: "query", scanId, expiresAt };
    const results = await new Promise<readonly NearbyRemoteWorkerObservation[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const scan = this.#active.get(scanId);
        this.#active.delete(scanId);
        resolve(scan === undefined ? [] : [...scan.results.values()]);
      }, SCAN_DURATION_MS);
      this.#active.set(scanId, { results: new Map(), finish: resolve, timer });
      void this.#send(query).catch((error) => {
        clearTimeout(timer);
        this.#active.delete(scanId);
        reject(error);
      });
    });
    return [...results].sort((left, right) => left.discoveryId.localeCompare(right.discoveryId));
  }

  /** Wait for in-flight startup, finish active scans with collected observations and close the datagram transport. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#starting?.catch(() => undefined);
    for (const scan of this.#active.values()) {
      clearTimeout(scan.timer);
      scan.finish([...scan.results.values()]);
    }
    this.#active.clear();
    await this.#datagrams.close();
  }

  /** Accept private-address packets with valid expiry; rate-limit query replies and admit offers only into their active scan. */
  #receive(message: NearbyDatagram): void {
    if (!isPrivateAddress(message.address)) return;
    const packet = parsePacket(message.bytes, this.#now());
    if (packet === null) return;
    if (packet.kind === "query") {
      const advertisement = this.#advertisement();
      if (advertisement === null || !validDiscoveryId(advertisement.discoveryId)) return;
      const now = this.#now().getTime();
      const lastAnswer = this.#answered.get(packet.scanId) ?? 0;
      if (now - lastAnswer < SCAN_DURATION_MS) return;
      if (!this.#takeOfferToken(now)) return;
      this.#pruneAnswered(now);
      while (this.#answered.size >= MAX_ANSWERED_SCANS) {
        const oldest = this.#answered.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.#answered.delete(oldest);
      }
      this.#answered.set(packet.scanId, now);
      const offer: OfferPacket = {
        format: FORMAT,
        kind: "offer",
        scanId: packet.scanId,
        discoveryId: advertisement.discoveryId,
        expiresAt: new Date(now + MAX_MESSAGE_LIFETIME_MS).toISOString(),
      };
      void this.#send(offer).catch(() => undefined);
      return;
    }
    const scan = this.#active.get(packet.scanId);
    const localId = this.#advertisement()?.discoveryId;
    if (
      scan === undefined ||
      packet.discoveryId === localId ||
      scan.results.size >= MAX_RESULTS
    ) return;
    scan.results.set(packet.discoveryId, {
      discoveryId: packet.discoveryId,
      address: message.address,
      lastSeenAt: this.#now().toISOString(),
    });
  }

  /** Encode a discovery packet and enforce its byte limit before multicast transmission. */
  async #send(packet: QueryPacket | OfferPacket): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(packet), "utf8");
    if (bytes.byteLength > MAX_PACKET_BYTES) throw new Error("NEARBY_DISCOVERY_PACKET_BOUNDS");
    await this.#datagrams.sendMulticast(bytes);
  }

  /** Refill the bounded advertisement token bucket using nonnegative elapsed time and spend one token per reply. */
  #takeOfferToken(now: number): boolean {
    const last = this.#lastOfferRefillAt ?? now;
    this.#lastOfferRefillAt = now;
    const elapsedMs = Math.max(0, now - last);
    this.#offerTokens = Math.min(
      OFFER_BURST,
      this.#offerTokens + (elapsedMs * OFFER_REFILL_PER_SECOND) / 1_000,
    );
    if (this.#offerTokens < 1) return false;
    this.#offerTokens -= 1;
    return true;
  }

  /** Discard remembered scan replies after their packet lifetime to bound deduplication state. */
  #pruneAnswered(now: number): void {
    for (const [id, answeredAt] of this.#answered) {
      if (now - answeredAt > MAX_MESSAGE_LIFETIME_MS) this.#answered.delete(id);
    }
  }
}

/** Decode strict UTF-8 and require exact query/offer fields, bounded IDs and a short valid expiration. */
function parsePacket(bytes: Uint8Array, now: Date): QueryPacket | OfferPacket | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (record["format"] !== FORMAT || !validScanId(record["scanId"])) return null;
    const expiresAt = record["expiresAt"];
    if (typeof expiresAt !== "string") return null;
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry < now.getTime() || expiry > now.getTime() + MAX_MESSAGE_LIFETIME_MS) {
      return null;
    }
    if (record["kind"] === "query" && exactKeys(record, ["format", "kind", "scanId", "expiresAt"])) {
      return record as unknown as QueryPacket;
    }
    if (
      record["kind"] === "offer" &&
      validDiscoveryId(record["discoveryId"]) &&
      exactKeys(record, ["format", "kind", "scanId", "discoveryId", "expiresAt"])
    ) return record as unknown as OfferPacket;
    return null;
  } catch {
    return null;
  }
}

/** Reject missing or extra discovery fields regardless of JSON property order. */
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/** Bound the caller-generated scan token to the supported identifier alphabet. */
function validScanId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/u.test(value);
}

/** Recognize the short hexadecimal advertisement identity. */
function validDiscoveryId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{12}$/u.test(value);
}

/** Limit discovery hints to supported private, loopback, link-local and shared-address ranges. */
function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:");
  }
  if (isIP(address) !== 4) return false;
  const [first = -1, second = -1] = address.split(".").map(Number);
  return first === 10 || first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127);
}
