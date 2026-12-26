// Keeps session grouping and wake timing across restarts, inside the state file. Both stores are bounded by their owners.
import { loadState, scheduleSave } from "./state.js";

// The store is read lazily and written as part of the normal state save.
export function stateStore(name) {
  return {
    load() {
      const kept = loadState().runtimeMemory?.[name];
      return kept?.toJSON ? kept.toJSON() : kept;
    },
    save(dump) {
      const state = loadState();
      state.runtimeMemory = { ...state.runtimeMemory, [name]: { toJSON: dump } };
      scheduleSave();
    },
  };
}
