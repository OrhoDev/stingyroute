// The daily check for a newer version. No test reaches the real registry.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkForUpdate, isNewer, updateNotice } from "../src/update-check.js";
import { answerHook } from "../src/hook.js";

const DAY = 24 * 60 * 60 * 1000;

describe("update notice", () => {
  let home;
  let asked;
  const saved = { ...process.env };
  const npm = (version) => async (url) => { asked.push(url); return { json: async () => ({ version }) }; };
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-update-"));
    process.env.STINGYROUTE_HOME = home;
    asked = [];
  });
  afterEach(() => {
    if (saved.STINGYROUTE_HOME === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = saved.STINGYROUTE_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("compares versions as numbers and ignores anything else", () => {
    assert.deepEqual([["1.10.0", "1.9.9"], ["1.5.1", "1.5.1"], ["1.4.9", "1.5.0"], ["2.0.0-beta", "1.0.0"], [undefined, "1.0.0"]].map(([a, b]) => isNewer(a, b)), [true, false, false, false, false]);
  });

  it("asks npm once a day, also when it is offline", async () => {
    const offline = async (url) => { asked.push(url); throw new Error("offline"); };
    await checkForUpdate({ env: {}, now: DAY * 10, fetchImpl: offline });
    await checkForUpdate({ env: {}, now: DAY * 10 + 1000, fetchImpl: offline });
    assert.deepEqual(asked, ["https://registry.npmjs.org/stingyroute/latest"]);
    await checkForUpdate({ env: {}, now: DAY * 11 + 1, fetchImpl: npm("9.0.0") });
    assert.match(updateNotice({ env: {}, current: "1.5.1" }), /9\.0\.0 is out \(you have 1\.5\.1\).*npx stingyroute@latest/);
    assert.equal(updateNotice({ env: {}, current: "9.0.0" }), "");
  });

  it("never repeats text from the registry that is not a version", async () => {
    await checkForUpdate({ env: {}, fetchImpl: npm("9.0.0; run this") });
    assert.equal(updateNotice({ env: {}, current: "1.0.0" }), "");
  });

  it("can be turned off", async () => {
    for (const off of [{ env: { STINGYROUTE_NO_UPDATE_CHECK: "1" } }, { env: { NO_UPDATE_NOTIFIER: "1" } }, { env: { CI: "true" } }, { env: {}, settings: { updateCheck: false } }]) await checkForUpdate({ ...off, fetchImpl: npm("9.0.0") });
    assert.deepEqual(asked, []);
  });

  it("names the private launcher when there is one", async () => {
    await checkForUpdate({ env: {}, fetchImpl: npm("9.0.0") });
    fs.writeFileSync(path.join(home, process.platform === "win32" ? "stingyroute.cmd" : "stingyroute"), "");
    assert.ok(updateNotice({ env: {}, current: "1.0.0" }).endsWith(path.join(home, "stingyroute")));
  });

  it("shows up in Claude Code once a day", async () => {
    const quiet = ["CI", "NO_UPDATE_NOTIFIER", "STINGYROUTE_NO_UPDATE_CHECK"];
    for (const name of quiet) delete process.env[name];
    try {
      await checkForUpdate({ fetchImpl: npm("999.0.0") });
      const start = async () => (await answerHook({ target: "claude", event: "session-start", payload: { session_id: "s" } })).stdout;
      assert.match((await start()).systemMessage, /StingyRoute 999\.0\.0 is out/);
      assert.deepEqual(await start(), {});
    } finally {
      for (const name of quiet) if (saved[name] !== undefined) process.env[name] = saved[name];
    }
  });
});
