// A safety copy of the project before an agent without StingyRoute's hooks makes its first change of a request.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nameOf, watched } from "./agent-watch.js";
import { extractResponseToolCalls } from "./loop-guard.js";

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "copy-entry.js");
const WAIT_MS = 20000;
const MAX = 200;
// Any other tool may change files, also through a script or a helper.
const ONLY_READS = /^(?:read|view|open|cat|grep|rg|glob|search|find|list|ls|fetch|web|think|todo|skill|ask|get)/;
const jobs = new Map();

// Whether the folder an agent names is a project on this computer. A network path is never opened.
export function isLocalFolder(folder) {
  if (typeof folder !== "string" || /^[\\/]{2}/.test(folder) || !(process.platform === "win32" ? /^[a-z]:[\\/]/i : /^\//).test(folder)) return false;
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

function copyInOtherProcess(what) {
  return new Promise((resolve) => {
    const failed = (reason) => resolve(`StingyRoute could not save a safety copy: ${reason}.`);
    const child = spawn(process.execPath, [ENTRY], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      failed("it took too long");
    }, WAIT_MS);
    child.stdout.setEncoding("utf8").on("data", (piece) => { out += piece; });
    child.on("error", (err) => {
      clearTimeout(timer);
      failed(err.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code) failed("the copy stopped early");
      else resolve(out);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(what));
  });
}

// Resolves when the copy is there, or when it is clear that there will be none. The agent goes on in both cases.
// `entry` is what watchAgent() returned for this very request, because another chat may look like the same session.
export async function copyFirst(entry, reply) {
  if (!entry || !extractResponseToolCalls(reply).some((call) => !ONLY_READS.test(nameOf(call)))) return;
  const tell = (problem) => {
    const now = watched(entry.session);
    if (now?.prompt === entry.prompt) now.noUndo = problem;
  };
  if (!entry.root) return tell("This agent did not say which folder it works in.");
  if (!isLocalFolder(entry.root)) return tell("StingyRoute can't copy the folder this agent works in: it is missing, or not on this computer.");
  const key = `${entry.prompt}\n${entry.root}`;
  if (!jobs.has(key)) {
    jobs.set(key, copyInOtherProcess({ root: entry.root, session: entry.session, prompt: entry.prompt }));
    while (jobs.size > MAX) jobs.delete(jobs.keys().next().value);
  }
  tell(await jobs.get(key));
}
