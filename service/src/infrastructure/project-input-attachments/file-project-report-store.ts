/** Content-addressed Markdown report bodies under hashed project directories. Memory stores the compact reference; reads verify byte length and digest before returning the body. */
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectReportReference, ProjectReportStorePort } from "../../ports/index.js";
import { projectReportReference } from "../../domain/index.js";

/** Immutable, content-addressed Markdown. Caller proves project and memory delivery authority. */
export class FileProjectReportStore implements ProjectReportStorePort {
  /** Retain the configured report root; callers supply project and memory-delivery authority. */
  constructor(readonly root: string) {}
  /** Map project identity to a fixed hexadecimal directory component rather than a caller-supplied path. */
  #directory(projectId: string): string {
    return join(this.root, createHash("sha256").update(projectId).digest("hex"));
  }
  /** Create the project report directory and reject a symbolic link at that directory. */
  async ensureProject(projectId: string): Promise<string> {
    const path = this.#directory(projectId);
    await mkdir(path, { recursive: true });
    if ((await lstat(path)).isSymbolicLink()) throw new Error("PROJECT_REPORT_PATH_REFUSED");
    return path;
  }
  /** Bound report bytes, derive title/summary/reference and atomically install a complete immutable body; verify an existing winner on collision. */
  async write(projectId: string, content: string): Promise<ProjectReportReference> {
    const byteLength = Buffer.byteLength(content);
    if (byteLength < 1 || byteLength > 262_144) throw new Error("PROJECT_REPORT_SIZE_INVALID");
    const sha256 = createHash("sha256").update(content).digest("hex");
    const reference: ProjectReportReference = { kind: "projectReport", path: `Reports/${sha256}.md`,
      title: (content.split(/\r?\n/u).find(line => line.trim()) ?? "Discussion report").replace(/^#+\s*/u, "").slice(0, 160),
      summary: content.replace(/\s+/gu, " ").trim().slice(0, 400),
      sha256, byteLength };
    const directory = await this.ensureProject(projectId);
    const target = join(directory, `${sha256}.md`);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, { flag: "wx" });
      // Install a complete immutable body atomically. Concurrent identical reports
      // reuse the winner, including on Windows where rename-over-open-file fails.
      try { await link(temporary, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.read(projectId, reference);
      }
    } finally { await rm(temporary, { force: true }); }
    return reference;
  }
  /** Validate the report reference, reject linked or changed files and verify content length/hash before decoding UTF-8. */
  async read(projectId: string, reference: ProjectReportReference): Promise<string> {
    if (projectReportReference(JSON.stringify(reference)) === undefined) throw new Error("PROJECT_REPORT_REFERENCE_INVALID");
    const directory = await this.ensureProject(projectId);
    const path = join(directory, `${reference.sha256}.md`);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== reference.byteLength) throw new Error("PROJECT_REPORT_CHANGED");
    const bytes = await readFile(path);
    if (bytes.length !== reference.byteLength || createHash("sha256").update(bytes).digest("hex") !== reference.sha256) throw new Error("PROJECT_REPORT_CHANGED");
    return bytes.toString("utf8");
  }
  /** Remove this project’s hashed report directory when its owner authorizes cleanup. */
  async deleteProject(projectId: string): Promise<void> {
    await rm(this.#directory(projectId), { recursive: true, force: true });
  }
}
