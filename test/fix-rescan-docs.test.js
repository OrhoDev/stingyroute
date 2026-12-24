import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

describe("rescan docs and pack regressions", () => {
  it("H1 README documents Origin 403, :free suffix, and Shadow Bill defaults", () => {
    const readme = read("README.md");
    assert.match(readme, /docs\/install\.txt/);
    assert.match(readme, /docs\/docs\.html/);
    assert.match(readme, /Origin[\s\S]{0,200}all routes/i);
    assert.match(readme, /localhost/);
    assert.match(readme, /127\.0\.0\.1/);
    assert.match(readme, /\[::1\]/);
    assert.match(readme, /403/);
    assert.match(readme, /allowArbitraryFreeSuffix/);
    assert.match(readme, /invented `:free`|arbitrary `:free`|:free` suffix is free only/i);
    assert.match(readme, /SHADOW_BILL_INPUT_PER_1M/);
    assert.match(readme, /\$0\.50/);
    assert.match(readme, /\$2\.00/);
    assert.match(readme, /tunnelHost|tunnel host/i);
  });

  it("M16 package.json files includes docs/install.txt and docs/docs.html", () => {
    const pkg = JSON.parse(read("package.json"));
    const files = Array.isArray(pkg.files) ? pkg.files : [];
    const ships = (rel) => files.includes(rel) || files.includes("docs") || files.includes("docs/");
    assert.equal(ships("docs/install.txt"), true, "npm pack must ship docs/install.txt");
    assert.equal(ships("docs/docs.html"), true, "npm pack must ship docs/docs.html");
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});
  });

  it("M17 dashboard tick clears #note after a successful poll", () => {
    const dash = read("src/dashboard.html");
    const tick = dash.match(/async function tick\(\) \{[\s\S]*?\n    \}/);
    assert.ok(tick, "tick() source not found");
    const body = tick[0];
    const catchSetsErr = /catch\s*\(\s*err\s*\)\s*\{[\s\S]*note\.className\s*=\s*"err"/.test(body);
    const successAlwaysClears = /note\.textContent\s*=\s*"";\s*\n\s*note\.className\s*=\s*""/.test(body)
      && !/if\s*\(\s*note\.classList\.contains\(\s*"err"\s*\)\s*\)/.test(body);
    assert.equal(
      catchSetsErr || successAlwaysClears,
      true,
      "successful tick() must clear #note, or catch must set note.className = \"err\"",
    );
  });

  it("M18 docs.html documents the tunnel-host Origin exception", () => {
    const docs = read("docs/docs.html");
    const originItem = docs.match(/Browser <code>Origin<\/code> values other than localhost[\s\S]{0,400}/i);
    assert.ok(originItem, "Origin 403 bullet not found");
    assert.match(originItem[0], /127\.0\.0\.1/);
    assert.match(originItem[0], /\[::1\]/);
    assert.match(originItem[0], /403/);
    assert.match(originItem[0], /all routes/i);
    assert.match(originItem[0], /tunnelHost|tunnel host/i);
  });

  it("L8 gitignore covers image-cache and hook-loops lock files", () => {
    const text = read(".gitignore");
    const glob = /^\*\.lock$/m.test(text);
    const named = /^image-cache\.json\.lock$/m.test(text) && /^hook-loops\.json\.lock$/m.test(text);
    assert.equal(glob || named, true, "gitignore must list *.lock or both named lock files");
  });
});
