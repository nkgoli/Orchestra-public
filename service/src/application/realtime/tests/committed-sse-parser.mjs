/** Bounded wire decoder used only by committed-feed contract tests. */
export class CommittedSseParser {
    #limits;
    #buffer = Buffer.alloc(0);
    /** Validate parser limits and retain them for incremental pushes. */
    constructor(limits) {
        for (const [name, value] of Object.entries(limits)) {
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new Error(`${name} must be a positive safe integer`);
            }
        }
        if (limits.maxLineBytes > limits.maxFrameBytes) {
            throw new Error("line limit cannot exceed frame limit");
        }
        if (limits.maxFrameBytes > limits.maxBufferBytes) {
            throw new Error("frame limit cannot exceed buffer limit");
        }
        this.#limits = limits;
    }
    /** Decode every complete frame in a chunk while retaining an incomplete tail. */
    push(chunk) {
        if (this.#buffer.byteLength + chunk.byteLength > this.#limits.maxBufferBytes) {
            throw new Error("SSE_BUFFER_LIMIT");
        }
        this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
        const frames = [];
        for (;;) {
            const boundary = frameBoundary(this.#buffer);
            if (boundary === undefined) {
                if (this.#buffer.byteLength > this.#limits.maxFrameBytes) {
                    throw new Error("SSE_FRAME_LIMIT");
                }
                assertLineBounds(this.#buffer, this.#limits.maxLineBytes);
                break;
            }
            const frameBytes = this.#buffer.subarray(0, boundary.start);
            this.#buffer = this.#buffer.subarray(boundary.end);
            if (frameBytes.byteLength > this.#limits.maxFrameBytes) {
                throw new Error("SSE_FRAME_LIMIT");
            }
            assertLineBounds(frameBytes, this.#limits.maxLineBytes);
            const parsed = parseCommittedFrame(frameBytes);
            if (parsed !== undefined) {
                frames.push(parsed);
            }
        }
        return frames;
    }
}
/** Decode one complete SSE frame and return only committed events. */
function parseCommittedFrame(bytes) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    let eventName = "message";
    let id;
    const data = [];
    for (const rawLine of text.split(/\r?\n/u)) {
        if (rawLine.length === 0 || rawLine.startsWith(":")) {
            continue;
        }
        const separator = rawLine.indexOf(":");
        const field = separator < 0 ? rawLine : rawLine.slice(0, separator);
        let value = separator < 0 ? "" : rawLine.slice(separator + 1);
        if (value.startsWith(" ")) {
            value = value.slice(1);
        }
        if (field === "event") {
            eventName = value;
        }
        else if (field === "id") {
            if (value.includes("\0")) {
                throw new Error("SSE_INVALID_ID");
            }
            id = value;
        }
        else if (field === "data") {
            data.push(value);
        }
    }
    if (eventName !== "committed") {
        return undefined;
    }
    if (id === undefined || id.length === 0 || data.length === 0) {
        throw new Error("SSE_INVALID_COMMITTED_FRAME");
    }
    const parsed = JSON.parse(data.join("\n"));
    if (!isCommittedEvent(parsed)) {
        throw new Error("SSE_INVALID_COMMITTED_EVENT");
    }
    return { event: "committed", id, data: parsed };
}
/** Check the minimum durable event shape required by feed consumers. */
function isCommittedEvent(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const record = value;
    return (typeof record.id === "string" &&
        typeof record.schema === "string" &&
        typeof record.tenantId === "string" &&
        typeof record.aggregate === "object" &&
        record.aggregate !== null &&
        typeof record.recordedAt === "string" &&
        typeof record.payload === "object" &&
        record.payload !== null);
}
/** Reject any complete or trailing line that exceeds the configured bound. */
function assertLineBounds(bytes, maxLineBytes) {
    let start = 0;
    for (let index = 0; index <= bytes.byteLength; index += 1) {
        if (index === bytes.byteLength || bytes[index] === 0x0a) {
            if (index - start > maxLineBytes) {
                throw new Error("SSE_LINE_LIMIT");
            }
            start = index + 1;
        }
    }
}
/** Locate the first LF or CRLF SSE frame terminator. */
function frameBoundary(bytes) {
    for (let index = 0; index < bytes.byteLength - 1; index += 1) {
        if (bytes[index] === 0x0a && bytes[index + 1] === 0x0a) {
            return { start: index, end: index + 2 };
        }
        if (index < bytes.byteLength - 3 &&
            bytes[index] === 0x0d &&
            bytes[index + 1] === 0x0a &&
            bytes[index + 2] === 0x0d &&
            bytes[index + 3] === 0x0a) {
            return { start: index, end: index + 4 };
        }
    }
    return undefined;
}
