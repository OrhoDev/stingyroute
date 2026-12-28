// Imported first by the command line, so that an old Node.js gets this message and not a stack trace. Hooks and the MCP
// server are left alone: their messages would end up inside an agent.
const [major] = process.versions.node.split(".").map(Number);
if (major < 20 && !["hook", "mcp"].includes(process.argv[2])) {
  console.error(`StingyRoute needs Node.js 20 or newer. This is ${process.version}.`);
  console.error("This installs what is missing, without touching your Node.js:");
  console.error(process.platform === "win32" ? "  irm https://orhodev.github.io/stingyroute/install.ps1 | iex     (in PowerShell)" : "  curl -fsSL https://orhodev.github.io/stingyroute/install.sh | sh");
  process.exit(1);
}
