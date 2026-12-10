/** Expose the SQLite event-store implementation and its construction options; transaction ownership remains inside the adapter. */
export { SqliteEventStore } from "./sqlite-event-store.js";
export type { SqliteEventStoreOptions } from "./sqlite-event-store.js";
