// What the Codex plugin runs for each hook. See hook-entry.js.
import module from "node:module";
import { exitWhenWritten } from "./exit.js";

module.enableCompileCache?.();
const { runHookCli } = await import("./hook.js");
await exitWhenWritten(await runHookCli({ target: "codex", _: ["hook", process.argv[2]] }));
