// The MCP server the Claude Code plugin runs.
import { runMcpCli } from "./mcp.js";

process.exit(await runMcpCli({ _: ["mcp"] }));
