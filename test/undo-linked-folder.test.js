// A project opened through a link, as in the temporary folder of a Mac, is the same project.
import { it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sr-undo-linked-"));
process.env.STINGYROUTE_HOME = path.join(dir, "home");
const { copyBefore, findProject, hasCopy, putBack } = await import("../src/undo.js");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

it("finds the copies of a linked project from its real folder, and the other way round", () => {
  const opened = { session: "s", prompt: "p" };
  for (const [name, from, to] of [["a", "link", "real"], ["b", "real", "link"]]) {
    const at = (kind) => path.join(dir, name, kind, "shop");
    fs.mkdirSync(path.join(at("real"), "src"), { recursive: true });
    fs.symlinkSync(path.join(dir, name, "real"), path.join(dir, name, "link"), "junction");
    const notes = path.join(at("real"), "notes.txt");
    fs.writeFileSync(notes, "ideas\n");
    assert.equal(copyBefore({ root: at(from), ...opened }), "");
    fs.rmSync(notes);
    assert.equal(hasCopy(at(to), opened), true, `${from} to ${to}`);
    assert.equal(findProject(path.join(at(to), "src")), at(to));
    const index = fs.readdirSync(path.join(dir, "home", "undo")).map((store) => JSON.parse(fs.readFileSync(path.join(dir, "home", "undo", store, "index.json"), "utf8")));
    putBack(at(to), index.at(-1).copies[0].id);
    assert.equal(fs.existsSync(notes), true);
    fs.rmSync(path.join(dir, "home", "undo"), { recursive: true });
  }
});
