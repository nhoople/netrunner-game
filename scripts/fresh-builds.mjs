#!/usr/bin/env node
/**
 * Bring the local builds `npm start` serves up to date before it starts
 * (`prestart`). A checkout can otherwise serve a stale table: the server
 * imports the engine from `deps/netrunner-engine/dist`, which a pull that
 * moves `data/engine-pin.json` does not rebuild, and it serves the product
 * client from `public/play`, the last `npm run build:client`.
 *
 *   node scripts/fresh-builds.mjs [--check]
 *
 * Runs only the steps that are due: `fetch-engine` and `npm install` when
 * `deps/netrunner-engine` is not at the pinned tag, `build:engine` when the
 * engine copy has no build, and `build:client` when a client source, the
 * lockfile or the engine build is newer than `public/play/index.html`.
 * A `deps/netrunner-engine` that links to a sibling engine checkout is left
 * as it is. With `--check` it lists the steps and changes nothing (exit 1 if
 * any).
 * CI builds everything itself and does not run this.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The latest modification time under `path` (a file or a folder), 0 if it is missing. */
function newest(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules") continue;
    latest = Math.max(latest, newest(join(path, entry)));
  }
  return latest;
}

/** The tags on the commit `deps/netrunner-engine` is checked out at; none if it is not a clone. */
function engineTags(root) {
  const dest = join(root, "deps", "netrunner-engine");
  if (!existsSync(join(dest, ".git"))) return [];
  try {
    return execFileSync("git", ["-C", dest, "tag", "--points-at", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The npm scripts (or `install`) due in the game at `root`, in the order to
 * run them, each with the reason it is due.
 */
export function dueSteps(root = here) {
  const steps = [];
  const pin = JSON.parse(readFileSync(join(root, "data", "engine-pin.json"), "utf8")).tag;
  const engine = join(root, "deps", "netrunner-engine");
  const engineDist = join(engine, "dist", "index.js");
  // A link to a sibling engine checkout (the README's "Table against the
  // engine checkout") is kept: its owner builds it.
  const linked = lstatSync(engine, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  if (!linked && !engineTags(root).includes(pin)) {
    const why = existsSync(engine) ? `the engine copy is not at the pin ${pin}` : `there is no engine copy`;
    steps.push({ script: "fetch-engine", why }, { script: "install", why: "the engine copy changed" });
  }
  if (!linked && (steps.length > 0 || !existsSync(engineDist))) {
    steps.push({ script: "build:engine", why: "the engine copy is not built" });
  }
  const client = newest(join(root, "public", "play", "index.html"));
  const sources = Math.max(
    newest(join(root, "client")),
    newest(join(root, "package-lock.json")),
    steps.length > 0 ? Infinity : newest(engineDist),
  );
  if (client === 0) steps.push({ script: "build:client", why: "the product client is not built" });
  else if (sources > client)
    steps.push({ script: "build:client", why: "the product client is older than its sources" });
  return steps;
}

function main() {
  const steps = dueSteps();
  if (process.argv.includes("--check")) {
    for (const step of steps) console.log(`due: npm run ${step.script} (${step.why})`);
    process.exit(steps.length > 0 ? 1 : 0);
  }
  for (const step of steps) {
    console.log(
      `fresh-builds: ${step.why}; running npm ${step.script === "install" ? "install" : `run ${step.script}`}`,
    );
    const args = step.script === "install" ? ["install", "--no-audit", "--no-fund"] : ["run", step.script];
    const ran = spawnSync("npm", args, { cwd: here, stdio: "inherit" });
    if (ran.status !== 0) process.exit(ran.status ?? 1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
