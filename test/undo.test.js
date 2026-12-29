// Safety copies and undo. Undo overwrites and deletes files, so most of this is about never losing any.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LIMITS, copyBefore, findProject, lastChange, listCopies, putBack, runUndoCli } from "../src/undo.js";

let dir;
let root;
let saved;
const file = (name) => path.join(root, name);
const write = (name, text) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), text); };
const read = (name) => fs.readFileSync(file(name), "utf8");
const copy = (prompt, extra = {}) => copyBefore({ root, session: "s", prompt, title: `Change ${prompt}`, ...extra });
const undo = () => { const found = lastChange(root); return found && putBack(root, found.copy.id); };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-undo-"));
  root = path.join(dir, "shop");
  saved = process.env.STINGYROUTE_HOME;
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
  write("src/a.js", "one");
  write("src/b.js", "two");
  write(".env", "KEY=1");
  write("node_modules/x/index.js", "x");
});
afterEach(() => {
  if (saved === undefined) delete process.env.STINGYROUTE_HOME;
  else process.env.STINGYROUTE_HOME = saved;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("undo", () => {
  it("brings back changed and deleted files, whatever changed them, and removes new ones", () => {
    assert.equal(copy("1"), "");
    fs.rmSync(file("src"), { recursive: true });
    fs.rmSync(file(".env"));
    write("new/deep/c.js", "new");
    const result = undo();
    assert.deepEqual([result.restored, result.removed, result.failed], [[".env", "src/a.js", "src/b.js"], ["new/deep/c.js"], []]);
    assert.deepEqual([read("src/a.js"), read("src/b.js"), read(".env"), read("node_modules/x/index.js")], ["one", "two", "KEY=1", "x"]);
    assert.equal(fs.existsSync(file("new")), false);
  });

  it("can undo an undo, so nothing is ever lost", () => {
    copy("1");
    write("src/a.js", "better");
    write("extra.js", "extra");
    undo();
    assert.equal(read("src/a.js"), "one");
    undo();
    assert.deepEqual([read("src/a.js"), read("extra.js")], ["better", "extra"]);
  });

  it("goes back one request at a time", () => {
    copy("1");
    write("src/a.js", "after 1");
    copy("1");
    write("src/a.js", "still 1");
    copy("2");
    write("src/a.js", "after 2");
    const found = lastChange(root);
    assert.equal(found.copy.title, "Change 2");
    putBack(root, found.copy.id);
    assert.equal(read("src/a.js"), "still 1");
    putBack(root, listCopies(root).find((item) => item.title === "Change 1").id);
    assert.equal(read("src/a.js"), "one");
  });

  it("notices a change that keeps the size and the time", () => {
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file("src/a.js"), old, old);
    copy("1");
    write("src/a.js", "six");
    fs.utimesSync(file("src/a.js"), old, old);
    assert.deepEqual(undo().restored, ["src/a.js"]);
    assert.equal(read("src/a.js"), "one");
  });

  it("leaves files alone that it could not copy", () => {
    const limits = { ...LIMITS, fileBytes: 10 };
    write("big.bin", "x".repeat(50));
    copy("1", { limits });
    write("src/a.js", "changed");
    const found = lastChange(root);
    assert.deepEqual([found.restore, found.remove], [["src/a.js"], []]);
    putBack(root, found.copy.id);
    assert.equal(read("big.bin").length, 50);
  });

  it("does not follow links out of the project", (t) => {
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "a.js"), "mine");
    copy("1");
    fs.rmSync(file("src"), { recursive: true });
    try {
      fs.symlinkSync(outside, file("src"), "junction");
    } catch {
      return t.skip("no links here");
    }
    const result = undo();
    assert.deepEqual(result.failed, ["src/a.js", "src/b.js"]);
    assert.equal(fs.readFileSync(path.join(outside, "a.js"), "utf8"), "mine");
    assert.deepEqual(fs.readdirSync(outside), ["a.js"]);
  });

  it("changes nothing when a copy is damaged", () => {
    copy("1");
    write("src/a.js", "changed");
    write("src/b.js", "changed too");
    const store = path.join(process.env.STINGYROUTE_HOME, "undo");
    const folder = path.join(store, fs.readdirSync(store)[0]);
    const pack = path.join(folder, fs.readdirSync(folder).find((name) => name.endsWith(".pack")));
    fs.writeFileSync(pack, Buffer.alloc(fs.statSync(pack).size));
    assert.throws(() => undo(), /damaged. Nothing was changed/);
    assert.equal(read("src/a.js"), "changed");
  });

  it("copes with empty files, equal files and binary files", () => {
    write("empty.txt", "");
    write("copy.js", "one");
    fs.writeFileSync(file("pic.png"), Buffer.from([0, 255, 10, 13, 0, 128]));
    copy("1");
    for (const name of ["empty.txt", "copy.js", "src/a.js", "pic.png"]) fs.rmSync(file(name));
    assert.deepEqual(undo().failed, []);
    assert.deepEqual([read("empty.txt"), read("copy.js"), read("src/a.js"), [...fs.readFileSync(file("pic.png"))]], ["", "one", "one", [0, 255, 10, 13, 0, 128]]);
  });

  it("says so when it cannot make a copy", () => {
    assert.match(copy("1", { limits: { ...LIMITS, files: 1 } }), /could not save[\s\S]*more than 1 files/);
    assert.match(copyBefore({ root: os.homedir(), session: "s", prompt: "1" }), /whole user folder/);
    assert.match(copyBefore({ root: path.parse(os.homedir()).root, session: "s", prompt: "1" }), /not a project folder/);
    assert.equal(findProject(root), null);
  });

  it("keeps the last 30 copies and drops files no copy needs", () => {
    for (let i = 0; i < 40; i++) {
      write("src/a.js", `version ${i}`);
      copy(String(i));
    }
    assert.equal(listCopies(root).length, 30);
    const store = path.join(process.env.STINGYROUTE_HOME, "undo");
    // One for each copy, and the first one, which still holds the files that never changed.
    assert.equal(fs.readdirSync(path.join(store, fs.readdirSync(store)[0])).filter((name) => name.endsWith(".pack")).length, 31);
    assert.deepEqual(putBack(root, listCopies(root).at(-1).id).failed, [], "making room must not remove the copy in use");
    assert.equal(read("src/a.js"), "version 10");
  });

  it("asks in the terminal first, also from a folder inside the project", async () => {
    copy("1");
    write("src/a.js", "changed");
    const lines = [];
    const run = (args, ask) => runUndoCli({ _: ["undo", ...args] }, { cwd: file("src"), log: (line) => lines.push(line), ask });
    assert.equal(await run([], async () => false), false);
    assert.equal(await run([], null), false);
    assert.equal(read("src/a.js"), "changed");
    assert.match(lines.join("\n"), /Change 1 \(just now\)[\s\S]*src\/a\.js[\s\S]*Online databases/);
    assert.equal(await run([], async () => true), true);
    assert.equal(read("src/a.js"), "one");
    await assert.rejects(run(["99"]), /Usage/);
  });
});
