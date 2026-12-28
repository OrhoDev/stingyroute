// The Windows startup item runs this. It starts the proxy without a window, then ends.
import path from "node:path";
import { fileURLToPath } from "node:url";

// The copy lives in StingyRoute's own folder, which may not be the default one.
process.env.STINGYROUTE_HOME ||= path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { ensureProxy } = await import("./wrapper.js");
try {
  await ensureProxy({ port: Number(process.argv[2]), env: process.env });
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
