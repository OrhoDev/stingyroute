// Runs inside Claude Code 2.1.287 or newer. Keeps each change of the plan limits for `stingyroute usage`.
// It reads percentages and reset times only, and sends nothing anywhere.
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
};
