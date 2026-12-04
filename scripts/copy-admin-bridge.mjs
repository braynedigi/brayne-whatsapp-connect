import { cpSync, rmSync } from "node:fs";

/**
 * The admin frame is a static page, so it cannot import a bare package name.
 * Copy the package the build just installed from the npm registry into the
 * admin folder, and leave that copy out of git.
 */
rmSync("admin/justflows-admin-bridge", { recursive: true, force: true });
cpSync("node_modules/@justflows/admin-bridge/dist", "admin/justflows-admin-bridge", {
  recursive: true,
});
