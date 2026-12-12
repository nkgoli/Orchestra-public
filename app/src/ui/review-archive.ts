/** UI-159: recover only saved notes for this exact scope/version. No plaintext path, source, note or session token in storage. */
import type { ScopeDescriptor } from "../core/scope.js";
import type { ReviewNote } from "./CodeFeedback.js";

interface SealedNotes {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  body: ArrayBuffer;
  expires: number;
}
export interface DraftRecords {
  read(project: string, id: string): Promise<SealedNotes | undefined>;
  write(project: string, id: string, data?: SealedNotes): Promise<void>;
  clear(project: string): Promise<void>;
}

// A local recovery cache, never project data. Keep a bounded number of small records and prune expired entries on access.
const MAX_BYTES = 128 * 1024;
const MAX_DRAFTS = 128;
const LIFETIME = 30 * 24 * 60 * 60 * 1000;
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("orchestra-review-recovery", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts").createIndex("expiry", "expires");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      db.onclose = () => { database = undefined; };
      resolve(db);
    };
  }).catch(error => { database = undefined; throw error; });
  return database;
}

async function access<T>(operation: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction("drafts", "readwrite");
    const store = transaction.objectStore("drafts");
    let result: T;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error);
    const expired = store.index("expiry").openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    expired.onsuccess = () => {
      const cursor = expired.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      } else operation(store, value => { result = value; });
    };
  });
}

const localRecords: DraftRecords = {
  read: (project, id) => access((store, result) => {
    const request = store.get([project, id]);
    request.onsuccess = () => result(request.result);
  }),
  write: (project, id, data) => access(store => {
    const target = [project, id];
    store.delete(target);
    if (!data) return;
    const count = store.count();
    count.onsuccess = () => {
      if (count.result >= MAX_DRAFTS) store.transaction.abort();
      else store.put(data, target);
    };
  }),
  clear: project => access(store => { store.delete(IDBKeyRange.bound([project], [project, []])); }),
};

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function validNote(value: ReviewNote): boolean {
  return !!value && typeof value.text === "string" && typeof value.path === "string" &&
    (value.side === "old" || value.side === "new" || value.side === "file") &&
    Number.isSafeInteger(value.line) && value.line > 0 &&
    (value.end === undefined || (Number.isSafeInteger(value.end) && value.end >= value.line));
}

/** Serialize local operations so a slow save cannot recreate a note after Send, Remove or lost access. */
export class ReviewArchive {
  private tail: Promise<void> = Promise.resolve();
  private revoked = false;
  constructor(private scope: ScopeDescriptor, private records: DraftRecords = localRecords) {}
  private run<T>(version: string, operation: (project: string, id: string) => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      const { organization, environment, projectId, authorizationGeneration, dataClassification } = this.scope;
      const project = await digest(JSON.stringify([organization, environment, projectId]));
      const id = await digest(JSON.stringify([project, authorizationGeneration, dataClassification, version]));
      return operation(project, id);
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  read(version: string): Promise<readonly ReviewNote[]> {
    return this.run(version, async (project, id) => {
      const data = await this.records.read(project, id);
      if (this.revoked || !data || data.expires <= Date.now()) return [];
      if (data.body.byteLength > MAX_BYTES + 16) throw new Error("Invalid review size");
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.iv, additionalData: new TextEncoder().encode(id) },
        data.key, data.body);
      const notes: unknown = JSON.parse(new TextDecoder().decode(plain));
      if (!Array.isArray(notes) || !notes.every(validNote)) throw new Error("Invalid review");
      return this.revoked ? [] : notes as ReviewNote[];
    });
  }

  save(version: string, notes: readonly ReviewNote[]): Promise<void> {
    return this.run(version, async (project, id) => {
      if (this.revoked) return;
      if (!notes.length) return this.records.write(project, id);
      const plain = new TextEncoder().encode(JSON.stringify(notes));
      if (plain.byteLength > MAX_BYTES) {
        await this.records.write(project, id);
        throw new Error("Review too large");
      }
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, key, plain);
      await this.records.write(project, id, { key, iv, body, expires: Date.now() + LIFETIME });
    });
  }

  clear(): Promise<void> {
    this.revoked = true;
    return this.run("", project => this.records.clear(project));
  }
}
