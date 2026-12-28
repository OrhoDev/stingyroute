// Runs inside Claude Code 2.1.287 or newer. Two things live here, because a plugin has one such module:
// the plan limits kept for `stingyroute usage`, and the "explain first" question. Nothing is sent anywhere.
const texts = (value, max) => (Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item.trim()).slice(0, max).map((item) => plain(item));
const plain = (value) => String(value ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 400);

const EXPLAIN = /^mcp__.*stingyroute.*__explain_change$/i;
const UNDO = /^mcp__.*stingyroute.*__undo_change$/i;
const BACK = "Put it back";
const [YES, MORE, NO] = ["Go ahead", "Explain more", "Stop"];

// All of it is in the question itself, so that every app shows it in full.
function question(input) {
  const files = texts(input.files, 200);
  const affects = texts(input.mayAffect, 5);
  const details = texts(input.details, 10);
  return [
    plain(input.title), "",
    ...texts(input.changes, 5).map((item) => `• ${item}`), "",
    ...(details.length ? ["In more detail:", ...details.map((item) => `• ${item}`), ""] : []),
    ...(affects.length ? [`Could also affect: ${affects.join(", ")}`] : []),
    `${files.length === 1 ? "File" : `Files (${files.length})`}: ${files.slice(0, 8).join(", ")}${files.length > 8 ? `, and ${files.length - 8} more` : ""}`,
    `Undo: ${input.undo === "easy" ? "easy" : "HARD TO UNDO"}`, "",
    "Should I go ahead?",
  ].join("\n");
}

export const register = (on) => {
  on("session.measure", async ($, e, next) => {
    if (e.changed.includes("rateLimits") && e.rateLimits.length) {
      try {
        await $.process.run(["node", `${$.plugin.root}/src/limit-entry.js`], { stdin: JSON.stringify(e.rateLimits), timeoutMs: 5000 });
      } catch {
        // Without the reading the session goes on as usual.
      }
    }
    return next(e);
  });

  // The question for "explain first". Where this cannot run, the plugin's PreToolUse hook asks in the permission prompt.
  on("tool.call", async ($, e, next) => {
    if (UNDO.test(e.tool)) {
      const run = async (what) => {
        const { stdout } = await $.process.run(["node", `${$.plugin.root}/src/undo-entry.js`], { stdin: JSON.stringify(what), timeoutMs: 30000 });
        return JSON.parse(stdout);
      };
      const cwd = await $.session.root();
      const found = await run({ cwd });
      if (!found.id) return { result: "There is nothing to undo: the files are the same as in the last safety copy, or there is no copy yet." };
      let answer;
      try {
        answer = await $.ui.ask(`Undo: ${found.title}\n\n${found.text}\n\nPut it back?`, { options: [BACK, NO], header: "Undo" });
      } catch {
        return { deny: "The user closed the question. Nothing was put back." };
      }
      if (answer !== BACK) return { deny: `Nothing was put back. The user answered: ${plain(answer)}` };
      return { result: `${(await run({ cwd, id: found.id })).text} The files are different now, so read them again before you change them.` };
    }
    if (!EXPLAIN.test(e.tool)) return next(e);
    const input = e.input ?? e;
    if (typeof input.title !== "string" || !input.title.trim() || !texts(input.changes, 5).length || !texts(input.files, 200).length) return next(e);
    // For "Right now". The question does not wait for it, and works without it.
    const asking = { session: await $.session.id(), cwd: await $.session.cwd(), why: "It wants your OK for a change" };
    Promise.resolve($.process.run(["node", `${$.plugin.root}/src/explain-entry.js`], { stdin: JSON.stringify(asking), timeoutMs: 5000 })).catch(() => {});
    let answer;
    try {
      answer = await $.ui.ask(question(input), { options: [YES, MORE, NO], header: "Your OK" });
    } catch {
      return { deny: "The user closed the question without agreeing. Do not change any files. Ask what they would like instead." };
    }
    if (answer === MORE) return { result: `NOT AGREED YET, so do not change any files. The user read your explanation in the window and chose "Explain more". They are there and waiting for your next explanation, and may choose this several times. Call ${e.tool} again now and put the longer explanation in "details": everyday words, with an example of what a person using the product does and sees. If you already gave details, explain it in a different, simpler way. Do not ask for approval in your reply, because the user answers in that window.` };
    if (answer === NO) return { deny: "The user said no. Do not change any files. Ask what they would like instead." };
    if (answer !== YES) return { result: `NOT AGREED YET, so do not change any files. The user read your explanation in the window and answered: ${plain(answer)}\nTake that into account, then call ${e.tool} again. Do not ask for approval in your reply, because the user answers in that window.` };
    const agreed = { session: await $.session.id(), cwd: await $.session.cwd(), input: { title: input.title, files: input.files } };
    await $.process.run(["node", `${$.plugin.root}/src/explain-entry.js`], { stdin: JSON.stringify(agreed), timeoutMs: 5000 });
    return { result: "The user agreed. Go ahead, and stay within the files you named. Another file asks the user again." };
  });

};
