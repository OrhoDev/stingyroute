// process.exit() drops output that is still on its way into a pipe. That happened on macOS, where the JSON of a hook
// was cut off at 8 KB. This waits until both streams have been handed over.
export async function exitWhenWritten(code = 0) {
  const flushed = (stream) => new Promise((resolve) => {
    if (stream.destroyed || !stream.writable) return resolve();
    stream.once("error", resolve);
    stream.write("", () => resolve());
  });
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
}
