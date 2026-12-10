/** Content-addressed Markdown report fixtures exercise storage-before-memory ordering without filesystem access. */

import { createHash } from "node:crypto";

/** Deterministic file custody fake, including a storage failure before memory append. */
export class FakeProjectReportStore {
  files = new Map();
  failWrites = false;
  /** Return the synthetic managed Reports path without creating directories. */
  async ensureProject(projectId) { return `/managed/${encodeURIComponent(projectId)}/Reports`; }
  /** Store content by project and SHA-256, returning bounded title/summary metadata or the injected write failure. */
  async write(projectId, content) {
    if (this.failWrites) throw new Error("PROJECT_REPORT_STORE_UNAVAILABLE");
    const sha256 = createHash("sha256").update(content).digest("hex");
    this.files.set(`${projectId}:${sha256}`, content);
    return { kind: "projectReport", path: `Reports/${sha256}.md`, title: (content.split(/\r?\n/u).find(line => line.trim()) ?? "Discussion report").replace(/^#+\s*/u, "").slice(0, 160),
      summary: content.replace(/\s+/gu, " ").trim().slice(0, 400),
      sha256, byteLength: Buffer.byteLength(content) };
  }
  /** Look up report content by project and digest, rejecting a missing reference. */
  async read(projectId, reference) {
    const content = this.files.get(`${projectId}:${reference.sha256}`);
    if (content === undefined) throw new Error("PROJECT_REPORT_NOT_FOUND");
    return content;
  }
  /** Remove all report entries with the project-key prefix. */
  async deleteProject(projectId) { for (const key of this.files.keys()) if (key.startsWith(`${projectId}:`)) this.files.delete(key); }
}
