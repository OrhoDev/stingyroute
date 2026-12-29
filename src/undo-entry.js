// Started by hooks/module.js for "undo_change". Takes { cwd, id } on standard input: without an id it looks, with one
// it puts that copy back. Prints JSON.
import { describeResult, describeUndo, findProject, lastChange, nameOf, putBack } from "./undo.js";

let text = "";
for await (const piece of process.stdin.setEncoding("utf8")) text += piece;
const { cwd, id } = JSON.parse(text);
const root = findProject(cwd);
if (id) {
  process.stdout.write(JSON.stringify({ text: describeResult(putBack(root, id)) }));
} else {
  const found = root && lastChange(root);
  process.stdout.write(JSON.stringify(found ? { id: found.copy.id, title: nameOf(found.copy), text: describeUndo(found) } : {}));
}
