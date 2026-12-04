import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginManifest } from "@justflows/sdk";

/** Keys that belong on the package file and not on the module the host loads. */
const FILE_ONLY_KEYS = ["schemaVersion", "type", "publisher"] as const;

/**
 * `justflows.json` next to this package. `src/` and `dist/` are both one level
 * down, and a test runner may load the module from a nested path, so walk up
 * until the file is there.
 */
function manifestFile(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, "justflows.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("justflows.json was not found for this plugin");
}

/** The module manifest, read from `justflows.json` so the two cannot drift. */
export function readPackageManifest(): PluginManifest {
  const raw = JSON.parse(readFileSync(manifestFile(), "utf8")) as Record<string, unknown>;
  for (const key of FILE_ONLY_KEYS) delete raw[key];
  return raw as PluginManifest;
}

export const packageManifest = readPackageManifest();
