/** UI-159: restart recovery is bound to both the authenticated project and the exact reviewed revision. */
import { webcrypto } from "node:crypto";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { ReviewDraft } from "../CodeFeedback.js";
import type { ReviewScope } from "../code-review-context.js";
import { ReviewArchive, type DraftRecords } from "../review-archive.js";

const scope = { organization: "org", environment: "local", projectId: "p", projectName: "Album",
  authorizationGeneration: "auth-1", dataClassification: "private" };
const note = { path: "private/file.ts", line: 9, side: "old" as const, text: "Private review" };
const version = JSON.stringify(["p", "task", "candidate", "base", "commit"]);
function memoryRecords() {
  const saved = new Map<string, NonNullable<Awaited<ReturnType<DraftRecords["read"]>>>>();
  const records: DraftRecords = {
    async read(project, id) { return saved.get(project + "/" + id); },
    async write(project, id, value) {
      if (value) saved.set(project + "/" + id, structuredClone(value));
      else saved.delete(project + "/" + id);
    },
    async clear(project) {
      for (const key of saved.keys()) if (key.startsWith(project + "/")) saved.delete(key);
    },
  };
  return { records, saved };
}

const before = () => { vi.stubGlobal("crypto", webcrypto); };
const after = () => { vi.unstubAllGlobals(); vi.useRealTimers(); };

export async function verifyReviewArchive() {
  const fixtures = { before: [before], after: [after] };
  await assertUICase("stores only ciphertext and opaque coordinates, verifies a restored record and refuses foreign revisions and scopes", async () => {
    const { records, saved } = memoryRecords();
    const original = new ReviewArchive(scope, records);
    await original.save(version, [note]);
    const record = [...saved.values()][0]!;
    expect(record.key.extractable).toBe(false);
    expect(new TextDecoder().decode(record.body)).not.toContain(note.text);
    expect(JSON.stringify([...saved.keys()])).not.toContain("candidate");
    const restarted = new ReviewArchive(scope, records);
    expect(await restarted.read(version)).toEqual([note]);
    for (const field of ["projectId", "organization", "environment", "dataClassification", "authorizationGeneration"]) {
      expect(await new ReviewArchive({ ...scope, [field]: "other" }, records).read(version)).toEqual([]);
    }
    expect(await restarted.read("another commit")).toEqual([]);
    const replay = new ReviewArchive(scope, { ...records, read: async () => record });
    await expect(replay.read("another commit")).rejects.toThrow();
    await restarted.clear();
    expect(saved.size).toBe(0);
  }, fixtures);

  await assertUICase("retains in-session notes on navigation, restores after restart and removes a confirmed review even after leaving its tab", async () => {
    const { records, saved } = memoryRecords();
    const open = (): ReviewScope => ({ drafts: new Map(), projectId: scope.projectId, changes: undefined,
      send: vi.fn(), open: vi.fn(), archive: new ReviewArchive(scope, records) });
    const first = open();
    const draft = new ReviewDraft();
    draft.connect(first, version);
    await vi.waitFor(() => expect(draft.read().recovery).toBe("saved"));
    draft.edit(note, note.text);
    expect(first.drafts.get(version)).toBe(draft);
    await vi.waitFor(() => expect(draft.read().recovery).toBe("saved"));
    const second = open();
    const recovered = new ReviewDraft();
    recovered.connect(second, version);
    await vi.waitFor(() => expect(recovered.read().notes).toEqual([note]));
    expect(second.send).not.toHaveBeenCalled();
    recovered.update({ notes: [], notice: "Review sent to Project Chat" });
    expect(second.drafts.size).toBe(0);
    await vi.waitFor(() => expect(saved.size).toBe(0));
  }, fixtures);

  await assertUICase("does not resurrect a revoked note from a queued write and limits the recovery lifetime", async () => {
    vi.useFakeTimers();
    const { records, saved } = memoryRecords();
    const archive = new ReviewArchive(scope, records);
    await archive.save(version, [note]);
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000);
    expect(await archive.read(version)).toEqual([]);
    await Promise.all([archive.save(version, [note]), archive.clear(), archive.save(version, [note])]);
    expect(saved.size).toBe(0);
  }, fixtures);

  await assertUICase("retains the current draft in memory if storage is unavailable and reports the limitation", async () => {
    const { records } = memoryRecords();
    const fail = async () => { throw new Error("storage unavailable"); };
    const archive = new ReviewArchive(scope, { ...records, read: fail, write: fail });
    const drafts = new Map();
    const draft = new ReviewDraft();
    draft.connect({ projectId: "p", changes: undefined, drafts, archive, send: undefined, open: vi.fn() }, version);
    await vi.waitFor(() => expect(draft.read().recovery).toBe("unavailable"));
    draft.edit(note, note.text);
    await vi.waitFor(() => expect(draft.read().recovery).toBe("unavailable"));
    expect(drafts.get(version)?.read().notes).toEqual([note]);
  }, fixtures);
}
