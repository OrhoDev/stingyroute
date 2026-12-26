import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteFile, restrictDir } from "./config.js";

export const BLOB_MAX_FILES = 200;
export const BLOB_MAX_BYTES = 50 * 1024 * 1024;
export const BLOB_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function pruneBlobs(blobDir, now = Date.now()) {
  if (!blobDir || !fs.existsSync(blobDir)) return { files: 0, bytes: 0 };
  restrictDir(blobDir);
  const entries = fs.readdirSync(blobDir)
    .filter((name) => /^[0-9a-f]{16}\.txt$/.test(name))
    .map((name) => {
      const file = path.join(blobDir, name);
      const stat = fs.statSync(file);
      return { file, name, mtime: stat.mtimeMs, size: stat.size };
    })
    .sort((a, b) => a.mtime - b.mtime);

  for (const entry of entries) {
    if (now - entry.mtime > BLOB_MAX_AGE_MS) {
      try {
        fs.unlinkSync(entry.file);
      } catch {
        // Best-effort retention.
      }
    }
  }

  const remaining = fs.existsSync(blobDir)
    ? fs.readdirSync(blobDir)
      .filter((name) => /^[0-9a-f]{16}\.txt$/.test(name))
      .map((name) => {
        const file = path.join(blobDir, name);
        const stat = fs.statSync(file);
        return { file, mtime: stat.mtimeMs, size: stat.size };
      })
      .sort((a, b) => a.mtime - b.mtime)
    : [];

  let bytes = remaining.reduce((sum, item) => sum + item.size, 0);
  while (remaining.length > BLOB_MAX_FILES || bytes > BLOB_MAX_BYTES) {
    const oldest = remaining.shift();
    if (!oldest) break;
    try {
      fs.unlinkSync(oldest.file);
      bytes -= oldest.size;
    } catch {
      break;
    }
  }
  return { files: remaining.length, bytes };
}

// Spill marker with the recovery call spelled out (format documented in REFERENCE.md). It depends only
// on the id, so the same output keeps the same bytes on every turn.
export function spillMarker(id) {
  return `[truncated; blob:${id}; read_blob id=blob:${id} mode=lines start_line=1 end_line=80]`;
}

export function writeBlob(raw, blobDir) {
  const id = crypto.createHash("sha256").update(String(raw)).digest("hex").slice(0, 16);
  restrictDir(blobDir);
  const file = path.join(blobDir, `${id}.txt`);
  const body = String(raw);
  if (fs.existsSync(file)) {
    let existing = "";
    try {
      existing = fs.readFileSync(file, "utf8");
    } catch {
      existing = "";
    }
    const existingId = crypto.createHash("sha256").update(existing).digest("hex").slice(0, 16);
    if (existingId !== id) atomicWriteFile(file, body);
  } else {
    atomicWriteFile(file, body);
  }
  pruneBlobs(blobDir);
  return id;
}
