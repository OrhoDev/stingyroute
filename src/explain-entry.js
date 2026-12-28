// Started by hooks/module.js once the user agreed to an explanation. Takes { session, cwd, input } on standard input.
import { noteAgreed } from "./hook.js";

let text = "";
for await (const piece of process.stdin.setEncoding("utf8")) text += piece;
noteAgreed(JSON.parse(text));
