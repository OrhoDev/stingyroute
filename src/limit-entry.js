// Started by hooks/module.js in Claude Code when a plan limit has moved. Takes the limits as JSON on standard input.
import { recordLimits } from "./limit-log.js";

let text = "";
for await (const piece of process.stdin.setEncoding("utf8")) text += piece;
try {
  recordLimits(JSON.parse(text));
} catch {
  // A reading that cannot be kept is no reason to disturb the session.
}
