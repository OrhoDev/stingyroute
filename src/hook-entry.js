// What the Claude Code plugin runs. It loads only the hook code, since this starts twice for every tool call.
import module from "node:module";
import { exitWhenWritten } from "./exit.js";

module.enableCompileCache?.();
const { runHookCli } = await import("./hook.js");
await exitWhenWritten(await runHookCli({ target: "claude", _: ["hook", process.argv[2]] }));
