// The MCP server the Claude Code plugin runs.
import { exitWhenWritten } from "./exit.js";
import { runMcpCli } from "./mcp.js";

await exitWhenWritten(await runMcpCli({ _: ["mcp"] }));
