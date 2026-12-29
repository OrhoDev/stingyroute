// The published accident results are what the accident test gives today.
import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runAccidents } from "../bench/accidents.js";

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

it("publishes the numbers that the accident test gives", async () => {
  const { files, online, keys, loops, screens, spending, harmless } = await runAccidents();
  const rows = [...read("docs/accidents.html").matchAll(/<tr>(<td.*?)<\/tr>/g)].map(([, row]) => row.replace(/ <small>.*?<\/small>/g, "").replace(/&gt;/g, ">").replace(/&amp;/g, "&").split(/<\/td>/).slice(0, -1).map((cell) => cell.replace(/<[^>]+>/g, "")));
  const yes = (value) => (value ? "yes" : "no");
  const expected = [
    ...files.map((row) => [row.name, yes(row.asked), yes(row.undone)]),
    ...[...online, ...keys, ...harmless].map((row) => [row.name, yes(row.asked)]),
    ...[...loops, ...screens].map((row) => [row.name, row.stopped ? `after ${row.ran} steps` : "no"]),
    ...spending.map((row) => [row.name, `$${row.limit}`, `$${row.paid}`]),
  ];
  assert.deepEqual(expected.filter((row) => !rows.some((shown) => shown.join("|") === row.join("|"))), []);
  const count = (list, good) => `${list.filter(good).length} of ${list.length}`;
  const totals = [
    ["Damaged or deleted files put back", count(files, (row) => row.undone)],
    ["Risky online commands: asked first", count(online, (row) => row.asked)],
    ["Secret keys kept out of code", count(keys, (row) => row.asked)],
    ["Loops stopped", count(loops, (row) => row.stopped)],
    ["Stuck browser or desktop agents stopped", count(screens, (row) => row.stopped)],
    ["Spending limits held", count(spending, (row) => row.paid <= row.limit)],
    ["Harmless actions interrupted", count(harmless, (row) => row.asked)],
  ];
  for (const [name, total] of totals) {
    assert.equal(rows.find((row) => row[0] === name)?.at(-1), total, name);
    assert.ok(read("README.md").includes(`| ${name} | ${total} |`), name);
  }
  assert.equal(rows.length, expected.length + totals.length);
});
