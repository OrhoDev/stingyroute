// Safety copies of a project, made before an agent changes it, and putting one back. Everything stays in
// <home>/undo. The contents that are new in a copy go into one file (a pack), because writing thousands of small files
// is slow. Files that did not change point into the pack of an earlier copy.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteJson, ensureHome, stingyHome } from "./config.js";

// Folders that a tool can make again.
const REMADE = new Set(["node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".cache", ".turbo", ".parcel-cache", "__pycache__", ".venv", "venv", ".gradle", ".terraform"]);
export const LIMITS = { files: 20000, bytes: 300 * 1024 * 1024, fileBytes: 20 * 1024 * 1024, ms: 10000 };
const KEEP_COPIES = 30;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 60000;

const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (folder, file) => {
  const relative = path.relative(folder, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

function storeOf(root) {
  // A folder opened through a link is the same project.
  let real = root;
  try {
    real = fs.realpathSync(root);
  } catch {
    // The folder is gone, so its name has to do.
  }
  const key = process.platform === "win32" ? real.toLowerCase() : real;
  return path.join(stingyHome(), "undo", crypto.createHash("sha256").update(key).digest("hex").slice(0, 16));
}
const packFile = (store, pack) => path.join(store, `${pack}.pack`);
const hashOf = (data) => crypto.createHash("sha256").update(data).digest("hex");
const copyFile = (store, id) => path.join(store, `${id}.json`);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
}
function readIndex(store) {
  try {
    const index = readJson(path.join(store, "index.json"), null);
    return Array.isArray(index?.copies) ? index : { copies: [] };
  } catch {
    return { copies: [] };
  }
}

function withLock(store, fn) {
  ensureHome();
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  const lock = path.join(store, "lock");
  const end = Date.now() + LIMITS.ms + 2000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      else if (Date.now() > end) throw new Error("another safety copy of this project is still being made");
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

// Why this folder is not something to copy as a project, or "".
function tooWide(root) {
  const home = os.homedir();
  if (inside(root, home)) return "this is your whole user folder or disk, not a project folder";
  if (inside(root, stingyHome()) || inside(stingyHome(), root)) return "this folder holds StingyRoute's own files";
  return "";
}

// Lists the files of a project. Links are left alone, because they can lead out of it.
function listFiles(root, limits) {
  const files = new Map();
  const skipped = [];
  let bytes = 0;
  const end = Date.now() + limits.ms;
  const folders = [""];
  while (folders.length) {
    const folder = folders.pop();
    for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const name = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!REMADE.has(entry.name)) folders.push(name);
        continue;
      }
      if (!entry.isFile()) {
        skipped.push(name);
        continue;
      }
      let stat;
      try {
        stat = fs.lstatSync(path.join(root, name));
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      if (stat.size > limits.fileBytes) {
        skipped.push(name);
        continue;
      }
      bytes += stat.size;
      files.set(name, stat);
      if (files.size > limits.files) throw new Error(`the project has more than ${limits.files} files`);
      if (bytes > limits.bytes) throw new Error(`the project is larger than ${Math.round(limits.bytes / 1024 / 1024)} MB`);
      if (Date.now() > end) throw new Error("copying took too long");
    }
  }
  return { files, skipped, end };
}

// Reads the project into the store and returns { files: { name: [hash, size, mtime, mode, pack, offset] }, skipped }.
function readProject(root, store, before, limits, pack) {
  const { files, skipped, end } = listFiles(root, limits);
  const out = {};
  const packs = new Map();
  const exists = (name) => packs.get(name) ?? packs.set(name, fs.existsSync(packFile(store, name))).get(name);
  const known = new Map(Object.values(before?.files || {}).filter((item) => exists(item[4])).map((item) => [item[0], item]));
  let fd = null;
  let offset = 0;
  try {
    for (const [name, stat] of files) {
      const old = before?.files[name];
      const mtime = Math.round(stat.mtimeMs);
      // Unchanged since the last copy. A file changed within the last seconds is read again, since its time may not move.
      if (old && old[1] === stat.size && old[2] === mtime && Date.now() - mtime > 5000 && exists(old[4])) {
        out[name] = [old[0], stat.size, mtime, stat.mode, old[4], old[5]];
        continue;
      }
      if (Date.now() > end) throw new Error("copying took too long");
      let data;
      try {
        data = fs.readFileSync(path.join(root, name));
      } catch (err) {
        // Another program holds it. It is named, and putting a copy back leaves it alone.
        if (err.code !== "ENOENT") skipped.push(name);
        continue;
      }
      const hash = hashOf(data);
      let place = known.get(hash);
      if (!place) {
        fd ??= fs.openSync(packFile(store, pack), "wx", 0o600);
        for (let done = 0; done < data.length;) done += fs.writeSync(fd, data, done, data.length - done);
        place = [hash, data.length, 0, 0, pack, offset];
        offset += data.length;
        known.set(hash, place);
      }
      out[name] = [hash, data.length, mtime, stat.mode, place[4], place[5]];
    }
  } catch (err) {
    if (fd !== null) {
      fs.closeSync(fd);
      fd = null;
      fs.rmSync(packFile(store, pack), { force: true });
    }
    throw err;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return { files: out, skipped };
}

// The saved content of a file. Throws when it is not exactly what was saved.
function savedContent(store, name, [hash, size, , , pack, offset]) {
  const data = Buffer.alloc(size);
  try {
    const fd = fs.openSync(packFile(store, pack), "r");
    try {
      for (let done = 0; done < size;) {
        const read = fs.readSync(fd, data, done, size - done, offset + done);
        if (!read) break;
        done += read;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Reported below.
  }
  if (hashOf(data) !== hash || (size === 0 && !fs.existsSync(packFile(store, pack)))) throw new Error(`The safety copy of ${name} is damaged. Nothing was changed.`);
  return data;
}

// `needed` is a copy that is being put back right now.
function prune(store, index, now, needed) {
  const recent = new Set(index.copies.filter((copy) => now - copy.at <= KEEP_MS).slice(-KEEP_COPIES));
  const kept = index.copies.filter((copy) => recent.has(copy) || copy.id === needed);
  if (kept.length === index.copies.length) return index;
  const ids = new Set(kept.map((copy) => copy.id));
  const used = new Set();
  for (const id of ids) for (const item of Object.values(readJson(copyFile(store, id), { files: {} }).files)) used.add(`${item[4]}.pack`);
  for (const copy of index.copies) if (!ids.has(copy.id)) fs.rmSync(copyFile(store, copy.id), { force: true });
  for (const name of fs.readdirSync(store)) if (name.endsWith(".pack") && !used.has(name)) fs.rmSync(path.join(store, name), { force: true });
  return { ...index, copies: kept };
}

function addCopy(root, store, { session = "", prompt = "", title = "", now = Date.now(), limits = LIMITS, always = false, needed = "" }) {
  const index = readIndex(store);
  const last = index.copies.at(-1);
  const before = last ? readJson(copyFile(store, last.id), null) : null;
  const fresh = `${now}-${crypto.randomBytes(3).toString("hex")}`;
  const project = readProject(root, store, before, limits, fresh);
  const names = Object.keys(project.files);
  const unchanged = before && names.length === Object.keys(before.files).length && names.every((name) => before.files[name]?.[0] === project.files[name][0]);
  const copy = { id: unchanged && !always ? last.id : fresh, at: now, session, prompt, title };
  atomicWriteJson(copyFile(store, copy.id), { root, ...project });
  const copies = [...index.copies.filter((item) => item.id !== copy.id), copy];
  atomicWriteJson(path.join(store, "index.json"), prune(store, { root, copies }, now, needed));
  return copy;
}

// Makes a copy before the first change of a request. Returns a message for the user when that is not possible.
export function copyBefore({ root, session, prompt, title = "", now = Date.now(), limits = LIMITS }) {
  const folder = path.resolve(root);
  const store = storeOf(folder);
  const mine = (index) => index.copies.find((copy) => copy.session === session && copy.prompt === prompt);
  const known = readIndex(store);
  const done = mine(known);
  // A project that could not be copied is not tried again in the same session.
  if ((done && (done.title || !title)) || known.failed === session || !fs.existsSync(folder)) return "";
  try {
    const wide = tooWide(folder);
    if (wide) throw new Error(wide);
    withLock(store, () => {
      const index = readIndex(store);
      const own = mine(index);
      if (!own) return addCopy(folder, store, { session, prompt, title, now, limits });
      own.title ||= title;
      atomicWriteJson(path.join(store, "index.json"), index);
    });
    return "";
  } catch (err) {
    try {
      fs.mkdirSync(store, { recursive: true, mode: 0o700 });
      atomicWriteJson(path.join(store, "index.json"), { ...readIndex(store), failed: session });
    } catch {
      // Then it is tried again at the next change.
    }
    return `StingyRoute could not save a safety copy, so "stingyroute undo" cannot bring back what changes now: ${err.message}.`;
  }
}

// The project a folder belongs to: itself, or the closest folder above it that has copies.
export function findProject(cwd) {
  for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
    if (readIndex(storeOf(folder)).copies.length) return folder;
    if (same(folder, path.dirname(folder))) return null;
  }
}
export const hasCopy = (root, { session, prompt }) => readIndex(storeOf(path.resolve(root))).copies.some((copy) => copy.session === session && copy.prompt === prompt);
// What is different from the copy made before this request: { name, at }, where `at` is 0 for a file that is gone.
// Claude Code does not always say what a command changed. Only files touched since the copy are read, so it stays quick.
export function changedSince(root, { session, prompt }) {
  const folder = path.resolve(root);
  const store = storeOf(folder);
  const copy = readIndex(store).copies.find((item) => item.session === session && item.prompt === prompt);
  const before = copy && readJson(copyFile(store, copy.id), null);
  if (!before) return [];
  const { files, skipped } = listFiles(folder, { ...LIMITS, ms: 2000 });
  const left = new Set([...before.skipped, ...skipped]);
  const same = (name, stat) => {
    const [hash, size] = before.files[name];
    return stat.size === size && (stat.mtimeMs < copy.at - 2000 || hashOf(fs.readFileSync(path.join(folder, name))) === hash);
  };
  return [
    ...[...files].filter(([name, stat]) => !left.has(name) && !(before.files[name] && same(name, stat))).map(([name, stat]) => ({ name, at: stat.mtimeMs })),
    ...Object.keys(before.files).filter((name) => !files.has(name) && !left.has(name)).map((name) => ({ name, at: 0 })),
  ];
}
export const listCopies = (root) => readIndex(storeOf(root)).copies.slice().reverse();

// What is in the project now. A file is read once, however many copies it is compared with.
function currentFiles(root) {
  const { files } = listFiles(root, { ...LIMITS, files: Infinity, bytes: Infinity, ms: Infinity });
  const hashes = new Map();
  const hash = (name) => {
    if (!hashes.has(name)) {
      let value = "";
      try {
        value = hashOf(fs.readFileSync(path.join(root, name)));
      } catch {
        // Held by another program: it counts as changed, and putting it back reports it.
      }
      hashes.set(name, value);
    }
    return hashes.get(name);
  };
  return { files, hash };
}
// What putting a copy back would do now.
export function compareCopy(root, id, current = currentFiles(root)) {
  const copy = readJson(copyFile(storeOf(root), id), null);
  if (!copy) throw new Error("This safety copy is gone.");
  const restore = Object.entries(copy.files).filter(([name, [hash, size]]) => current.files.get(name)?.size !== size || current.hash(name) !== hash).map(([name]) => name);
  const remove = [...current.files.keys()].filter((name) => !copy.files[name] && !copy.skipped.includes(name));
  return { restore: restore.sort(), remove: remove.sort(), copy };
}

// Puts a copy back. What is there now is copied first, so this can be undone as well.
export function putBack(root, id, { now = Date.now() } = {}) {
  const store = storeOf(root);
  return withLock(store, () => {
    const wanted = listCopies(root).find((copy) => copy.id === id);
    const { restore, remove, copy } = compareCopy(root, id);
    for (const name of restore) savedContent(store, name, copy.files[name]);
    if (!restore.length && !remove.length) return { restored: [], removed: [], failed: [] };
    const safety = addCopy(root, store, { title: `Before undoing${wanted?.title ? `: ${wanted.title}` : ""}`, now, always: true, needed: id });
    const saved = readJson(copyFile(store, safety.id), { files: {} }).files;
    const real = fs.realpathSync(root);
    const result = { restored: [], removed: [], failed: [] };
    const attempt = (name, list, work) => {
      try {
        const target = path.join(root, name);
        // A folder that has become a link could lead out of the project.
        let parent = path.dirname(target);
        while (!fs.existsSync(parent)) parent = path.dirname(parent);
        if (!inside(real, fs.realpathSync(parent))) throw new Error("outside the project");
        // Never overwrite or delete what was not copied just now.
        if (fs.existsSync(target) && !saved[name]) throw new Error("not in the safety copy");
        work(target);
        list.push(name);
      } catch {
        result.failed.push(name);
      }
    };
    for (const name of remove) attempt(name, result.removed, (target) => {
      fs.unlinkSync(target);
      // Leaves no empty folders behind that the change had made.
      for (let folder = path.dirname(target); inside(root, folder) && !same(folder, root) && !fs.readdirSync(folder).length; folder = path.dirname(folder)) fs.rmdirSync(folder);
    });
    for (const name of restore) attempt(name, result.restored, (target) => {
      const data = savedContent(store, name, copy.files[name]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const part = `${target}.stingy-${process.pid}`;
      fs.writeFileSync(part, data);
      fs.chmodSync(part, copy.files[name][3] & 0o777);
      fs.renameSync(part, target);
    });
    return result;
  });
}

const ago = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.round(hours / 24)} days ago`;
};
const plain = (text) => String(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ");
const names = (list) => `${list.slice(0, 10).map(plain).join(", ")}${list.length > 10 ? `, and ${list.length - 10} more` : ""}`;
export const nameOf = (copy, now = Date.now()) => `${copy.title ? plain(copy.title) : "Before a change"} (${ago(now - copy.at)})`;

// The newest copy that differs from what is there now.
export function lastChange(root) {
  const current = currentFiles(root);
  for (const copy of listCopies(root)) {
    const { restore, remove } = compareCopy(root, copy.id, current);
    if (restore.length || remove.length) return { copy, restore, remove };
  }
  return null;
}
export function describeUndo({ restore, remove }) {
  return [
    ...(restore.length ? [`Goes back to how it was (${restore.length}): ${names(restore)}`] : []),
    ...(remove.length ? [`Goes away, because it is new (${remove.length}): ${names(remove)}`] : []),
    "Your own edits since then go back too. Online databases and services do not change.",
  ].join("\n");
}
export const describeResult = ({ restored, removed, failed }) => `Done. ${restored.length} put back, ${removed.length} new removed.${failed.length ? ` Could not change: ${names(failed)}. Close programs that use them and try again.` : ""} To reverse this, undo again.`;

export async function runUndoCli(args, { cwd = process.cwd(), log = console.log, ask = null } = {}) {
  const root = findProject(cwd);
  if (!root) throw new Error('There is no safety copy for this folder. StingyRoute makes them in Claude Code and Codex while "stingyroute explain on" is set, and for agents that use the proxy while "stingyroute explain agents on" is set.');
  const copies = listCopies(root);
  const want = args._[1];
  if (want === "list") {
    copies.forEach((copy, i) => log(`${String(i + 1).padStart(3)}. ${nameOf(copy)}`));
    log("\nPut one back with: stingyroute undo <number>");
    return true;
  }
  if (want !== undefined && !(/^\d+$/.test(want) && copies[want - 1])) throw new Error("Usage: stingyroute undo [list | <number>] [--yes]");
  const found = want === undefined ? lastChange(root) : { copy: copies[want - 1], ...compareCopy(root, copies[want - 1].id), id: copies[want - 1].id };
  const id = want === undefined ? found?.copy.id : found.id;
  if (!found || (!found.restore.length && !found.remove.length)) {
    log("Nothing to undo. Your files are the same as in the safety copy.");
    return true;
  }
  log(`${root}\nUndo: ${nameOf(copies.find((copy) => copy.id === id))}\n\n${describeUndo(found)}`);
  if (!args.yes && !(ask && await ask("\nPut it back? [Y/n] "))) {
    log(ask ? "Nothing was changed." : "\nNothing was changed. To go ahead, add --yes");
    return false;
  }
  const result = putBack(root, id);
  log(`\n${describeResult(result)}`);
  return !result.failed.length;
}
