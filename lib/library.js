// The Library's on-disk store, as one module for its 21 callers.
//
// The implementation is four files under lib/library/, layered so each one only imports the ones above it
// in this list:
//
//   paths -> meta -> lock -> store
//
// paths says where everything lives; meta makes sure the store exists and appends one line to the log;
// lock is the one-writer lock; store is the index itself - shards on disk, the in-memory copy, and the
// atomic write that puts one into the other.
//
// This file is the seam. Every importer kept `from "./library.js"`, so the split touched 21 call sites
// zero times - which is the difference between a change with 21 chances to be wrong and one with none.
export * from "./library/paths.js";
export * from "./library/meta.js";
export * from "./library/lock.js";
export * from "./library/store.js";
