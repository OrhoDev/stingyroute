// Finds programs on PATH. Never pass a bare name such as "git" to spawn: on Windows that looks in the current folder
// first, so a repo that ships its own git.exe would get it run.
import fs from "node:fs";
import path from "node:path";

// Windows environment names are case-insensitive, but a copied env object is not.
function envValue(env, name, platform) {
  if (platform !== "win32") return env[name];
  return env[Object.keys(env).find((key) => key.toUpperCase() === name)];
}

function isRunnable(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function search(name, env, platform, extensions, absoluteOnly) {
  const dirs = String(envValue(env, "PATH", platform) || "").split(platform === "win32" ? ";" : ":");
  for (const raw of dirs) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!dir || (absoluteOnly && !path.isAbsolute(dir))) continue;
    for (const ext of extensions) {
      const file = path.resolve(dir, `${name}${ext.toLowerCase()}`);
      if (isRunnable(file, platform)) return file;
    }
  }
  return null;
}

export function findBinary(name, env = process.env, platform = process.platform) {
  const extensions = platform === "win32"
    ? String(envValue(env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  return search(name, env, platform, extensions, false);
}

// The absolute path of a helper program StingyRoute runs itself, or null. Relative PATH entries such as "." are
// skipped, and only files that start without a shell count.
export function findProgram(name, env = process.env, platform = process.platform) {
  return search(name, env, platform, platform === "win32" ? [".com", ".exe"] : [""], true);
}
