// Started by the proxy to copy a project, because that would hold up its other agents. Takes what copyBefore() takes as
// JSON on standard input, and prints why there is no copy, or nothing.
import { copyBefore } from "./undo.js";

let text = "";
for await (const piece of process.stdin.setEncoding("utf8")) text += piece;
process.stdout.write(copyBefore(JSON.parse(text)));
