// The thirteen tools of this plugin, one module each.
//
// Registration order is reading order: record first (what a Library is for), then the index that keeps
// it honest, then the read tools, then the narrow ones.

import { create as createRecord } from "./record.js";
import { create as createIndex } from "./reindex.js";
import { create as createQuery } from "./query.js";
import { create as createDetect } from "./detect.js";
import { create as createLangs } from "./langs.js";
import { create as createSniff } from "./sniff.js";
import { create as createFormat } from "./format.js";
import { create as createDecrypt } from "./decrypt.js";
import { create as createExport } from "./export.js";
import { create as createEncoding } from "./encoding.js";
import { create as createAdb } from "./adb.js";
import { create as createSessions } from "./sessions.js";
import { create as createProject } from "./project.js";

export function registerTools(ctx, settings) {
  for (const make of [
    createRecord,
    createIndex,
    createQuery,
    createDetect,
    createLangs,
    createSniff,
    createFormat,
    createDecrypt,
    createExport,
    createEncoding,
    createAdb,
    createSessions,
    createProject,
  ]) ctx.tools.register(make(ctx, settings));
}
