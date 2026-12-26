// settings.computerUse. Kept free of imports so config.js can load it without an import cycle.
export const DEFAULT_COMPUTER_USE = Object.freeze({
  // Replace a screenshot identical to the one before it with a one-line stub.
  dedupScreenshots: false,
  // Screenshots to keep when older ones are pruned at a cold cache boundary. null is off.
  keepScreenshots: null,
  // Idle time after which the provider cache is taken to be cold. null picks it per request.
  coldAfterMs: null,
  // Strip boilerplate from browser accessibility trees and HTML, keeping the raw text in a blob.
  filterDom: false,
  // Identical or ping-pong screenshots in a row that stop the agent. 0 is off.
  frameLoopThreshold: 0,
});

export function normalizeComputerUse(value) {
  const label = "settings.computerUse";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_COMPUTER_USE };
  for (const name of Object.keys(out)) {
    const next = value?.[name];
    if (next === undefined) continue;
    if (name === "dedupScreenshots" || name === "filterDom") {
      if (typeof next !== "boolean") throw new Error(`${label}.${name} must be a boolean`);
    } else if (name === "keepScreenshots") {
      if (next !== null && !(Number.isInteger(next) && next >= 1)) throw new Error(`${label}.${name} must be a whole number of at least 1, or null`);
    } else if (name === "coldAfterMs") {
      if (next !== null && !(Number.isFinite(next) && next >= 0)) throw new Error(`${label}.${name} must be a non-negative number or null`);
    } else if (!(Number.isInteger(next) && (next === 0 || next >= 2))) {
      throw new Error(`${label}.${name} must be 0 or a whole number of at least 2`);
    }
    out[name] = next;
  }
  return out;
}
