/**
 * The `prestart` build check (scripts/fresh-builds.mjs): `npm start` builds
 * the engine copy and the product client when a pull left them stale, so a
 * local table never serves an old client or fails on an unbuilt engine.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { dueSteps } from "../../scripts/fresh-builds.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function put(root: string, path: string, at: number, text = ""): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, at, at);
}

/** A game folder with an engine copy at `tag`, built at time 2, and a client built at time 3 from sources at time 1. */
function game(opts: { pin: string; tag: string }): string {
  const root = mkdtempSync(join(tmpdir(), "fresh-builds-"));
  roots.push(root);
  put(root, "data/engine-pin.json", 1, JSON.stringify({ tag: opts.pin }));
  const engine = join(root, "deps/netrunner-engine");
  mkdirSync(engine, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", engine, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=none", "commit", "-q", "--allow-empty", "-m", "engine");
  git("tag", opts.tag);
  put(root, "deps/netrunner-engine/dist/index.js", 2);
  put(root, "client/src/main.ts", 1);
  put(root, "package-lock.json", 1);
  put(root, "public/play/index.html", 3);
  return root;
}

const scripts = (root: string) => dueSteps(root).map((step) => step.script);

test("nothing is due when the engine copy is at the pin and built, and the client is newer than its sources", () => {
  assert.deepEqual(scripts(game({ pin: "v1.0.1", tag: "v1.0.1" })), []);
});

test("a pull that moves the engine pin fetches, installs and builds the engine, then the client", () => {
  assert.deepEqual(scripts(game({ pin: "v1.0.2", tag: "v1.0.1" })), [
    "fetch-engine",
    "install",
    "build:engine",
    "build:client",
  ]);
});

test("an engine copy with no build is built, and the client after it", () => {
  const root = game({ pin: "v1.0.1", tag: "v1.0.1" });
  rmSync(join(root, "deps/netrunner-engine/dist"), { recursive: true });
  assert.deepEqual(scripts(root), ["build:engine", "build:client"]);
});

test("a client source newer than the last client build rebuilds the client only", () => {
  const root = game({ pin: "v1.0.1", tag: "v1.0.1" });
  put(root, "client/src/board.ts", 4);
  assert.deepEqual(scripts(root), ["build:client"]);
});

test("a missing client build is built", () => {
  const root = game({ pin: "v1.0.1", tag: "v1.0.1" });
  rmSync(join(root, "public"), { recursive: true });
  assert.deepEqual(scripts(root), ["build:client"]);
});

test("an engine linked to a sibling checkout is left as it is, and the client still rebuilds after it", () => {
  const root = game({ pin: "v1.0.2", tag: "v1.0.1" });
  const sibling = join(root, "sibling-engine");
  put(root, "sibling-engine/dist/index.js", 4);
  rmSync(join(root, "deps/netrunner-engine"), { recursive: true });
  symlinkSync(sibling, join(root, "deps/netrunner-engine"));
  assert.deepEqual(scripts(root), ["build:client"]);
});

test("an engine clone whose commit carries the pin among other tags is at the pin", () => {
  const root = game({ pin: "v1.0.1", tag: "v1.0.1" });
  execFileSync("git", ["-C", join(root, "deps/netrunner-engine"), "tag", "v1.0.0-extra"], { stdio: "ignore" });
  assert.deepEqual(scripts(root), []);
});
