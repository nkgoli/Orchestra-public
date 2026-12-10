/** FR-GIT-001/NFR-REL-001: controlled native Git child whose close is independent
 * of kill/error, so fixtures can prove cleanup waits for process release. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export class FakeGitProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills = 0;
  kill() { this.kills++; return true; }
  close(code = null) {
    this.stdout.end(); this.stderr.end(); this.emit("close", code);
  }
}
