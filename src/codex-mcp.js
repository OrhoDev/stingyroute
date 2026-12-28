// The MCP server of the Codex plugin. Unlike in Claude Code, it asks the user itself.
import { exitWhenWritten } from "./exit.js";
import { runMcpCli } from "./mcp.js";

await exitWhenWritten(await runMcpCli({ _: ["mcp"] }));
