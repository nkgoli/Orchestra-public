/** UI-105: persistent navigation-only fake shared by independently mounted desktop presentations. */
import type { ProjectNavigationPort } from "../../app/src/shell/ports.js";
export class FakeProjectNavigation implements ProjectNavigationPort {
  readonly writes: string[] = [];
  reads = 0;
  constructor(public selectedProjectId?: string) {}
  async read(): Promise<string | undefined> { this.reads += 1; return this.selectedProjectId; }
  async write(projectId: string): Promise<void> { this.writes.push(projectId); this.selectedProjectId = projectId; }
}
