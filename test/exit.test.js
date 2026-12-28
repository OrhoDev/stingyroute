import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIZE = 2_000_000;

// Reads late, so that the pipe is full when the child wants to exit.
function runSlowly(code) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let length = 0;
    child.stdout.on("data", (chunk) => { length += chunk.length; });
    // Paused with a listener attached: Node 20 throws output away when the child exits and nobody listens.
    child.stdout.pause();
    setTimeout(() => child.stdout.resume(), 400);
    child.on("close", (status) => resolve({ length, status }));
  });
}

describe("exitWhenWritten", () => {
  it("hands over all output before it exits, with the right code", async () => {
    const url = pathToFileURL(path.join(ROOT, "src", "exit.js"));
    const result = await runSlowly(`import { exitWhenWritten } from ${JSON.stringify(url.href)}; process.stdout.write("x".repeat(${SIZE})); await exitWhenWritten(3);`);
    assert.deepEqual(result, { length: SIZE, status: 3 });
  });

  it("is what every command that prints for another program uses", () => {
    for (const file of ["bin/stingyroute.js", "src/hook-entry.js", "src/mcp-entry.js"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), "utf8"), /process\.exit\(\s*await/, file);
    }
  });
});
