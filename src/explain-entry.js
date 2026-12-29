// Started by hooks/module.js, with JSON on standard input: { session, cwd, input } once the user agreed to an
// explanation, or { session, cwd, why } when it starts to ask them.
import { noteAgreed, noteAsking } from "./hook.js";

let text = "";
for await (const piece of process.stdin.setEncoding("utf8")) text += piece;
const said = JSON.parse(text);
if (said.why) noteAsking(said);
else noteAgreed(said);
