// The MCP server the Claude Code plugin runs.
import { exitWhenWritten } from "./exit.js";
import { loadHookConfig } from "./hook.js";
import { runMcpCli } from "./mcp.js";
import { checkForUpdate } from "./update-check.js";

// This runs once per session and does not hold it up. The next session start shows the result.
checkForUpdate({ settings: loadHookConfig().settings });

// Tells the server that the plugin's hooks ask the user before "explain_change" runs.
process.env.STINGYROUTE_PLUGIN = "1";

await exitWhenWritten(await runMcpCli({ _: ["mcp"] }));
