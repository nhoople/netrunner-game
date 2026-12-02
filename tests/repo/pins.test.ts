import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createInitialState } from "netrunner-engine";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

interface PinFile {
  tag: string;
}

interface CrIndex {
  numbers: Record<string, string>;
}

interface PoolFile {
  waves: Record<string, { status?: string; cards?: string[] }>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

test("fetched engine and data tags match the declared pins", () => {
  const enginePin = readJson<PinFile>(join(root, "data/engine-pin.json"));
  const cardsPin = readJson<PinFile>(join(root, "data/cards-pin.json"));
  const crPin = readJson<PinFile>(join(root, "data/cr-pin.json"));
  const cardsReceipt = readJson<PinFile>(join(root, "vendor/cards-data/PIN.json"));
  const crReceipt = readJson<PinFile>(join(root, "vendor/cr-data/PIN.json"));
  const engineCards = readJson<PinFile>(join(root, "deps/netrunner-engine/data/cards-pin.json"));
  const engineCr = readJson<PinFile>(join(root, "deps/netrunner-engine/data/cr-pin.json"));

  assert.equal(cardsReceipt.tag, cardsPin.tag);
  assert.equal(crReceipt.tag, crPin.tag);
  assert.equal(engineCards.tag, cardsPin.tag);
  assert.equal(engineCr.tag, crPin.tag);

  // Local verification may point deps/netrunner-engine at a sibling checkout via symlink.
  const enginePath = join(root, "deps/netrunner-engine");
  if (!lstatSync(enginePath).isSymbolicLink()) {
    const checkedOut = execFileSync("git", ["-C", enginePath, "describe", "--tags", "--exact-match", "HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.equal(checkedOut, enginePin.tag);
  }
});

interface LockFile {
  packages: Record<string, { version?: string } | undefined>;
}

const FETCH_ENGINE =
  "deps/netrunner-engine was stale when npm install rewrote the lock. Run `git checkout -- package-lock.json && npm run fetch-engine && npm install`, then commit the lock only if it still changed.";

/**
 * What is wrong with the engine entry in `lock` for an engine pinned at
 * `pinTag`, and with the fetched copy at `depsVersion`, or [] when both
 * match. npm install records the version of whatever deps/netrunner-engine
 * holds, so a stale copy rewrites the lock to an older engine, and `npm ci`
 * accepts it (a `file:` link).
 */
function engineLockProblems(lock: LockFile, pinTag: string, depsVersion: string | null): string[] {
  const pinned = pinTag.replace(/^v/, "");
  const problems: string[] = [];
  const locked = lock.packages["deps/netrunner-engine"]?.version;
  if (locked !== pinned)
    problems.push(
      `package-lock.json records netrunner-engine ${locked ?? "(none)"}, but data/engine-pin.json pins ${pinTag}: ${FETCH_ENGINE}`,
    );
  if (depsVersion !== null && depsVersion !== pinned)
    problems.push(
      `deps/netrunner-engine holds ${depsVersion}, but data/engine-pin.json pins ${pinTag}: run npm run fetch-engine.`,
    );
  return problems;
}

test("a package-lock.json written from a stale deps/netrunner-engine fails and says to run fetch-engine", () => {
  const lock = (version: string): LockFile => ({ packages: { "deps/netrunner-engine": { version } } });
  assert.deepEqual(engineLockProblems(lock("1.148.13"), "v1.148.13", "1.148.13"), []);
  const [stale] = engineLockProblems(lock("1.148.12"), "v1.148.13", "1.148.13");
  assert.match(stale ?? "", /records netrunner-engine 1\.148\.12, but data\/engine-pin\.json pins v1\.148\.13/);
  assert.match(stale ?? "", /run fetch-engine/);
  const local = engineLockProblems(lock("1.148.12"), "v1.148.13", "1.148.12");
  assert.equal(local.length, 2);
  assert.match(local[1] ?? "", /deps\/netrunner-engine holds 1\.148\.12.*run npm run fetch-engine/);
});

test("package-lock.json and deps/netrunner-engine hold the pinned engine", () => {
  const enginePin = readJson<PinFile>(join(root, "data/engine-pin.json"));
  const lock = readJson<LockFile>(join(root, "package-lock.json"));
  // A local symlink to a sibling engine checkout may hold another version (see above).
  const depsPath = join(root, "deps/netrunner-engine");
  const depsVersion = lstatSync(depsPath).isSymbolicLink()
    ? null
    : readJson<{ version: string }>(join(depsPath, "package.json")).version;
  assert.deepEqual(engineLockProblems(lock, enginePin.tag, depsVersion), []);
});

test("pinned rules index and card pool load", () => {
  const index = readJson<CrIndex>(join(root, "vendor/cr-data/index.json"));
  assert.equal(typeof index.numbers["1.2.1"], "string");
  assert.ok(index.numbers["1.2.1"]!.length > 0);

  const pool = readJson<PoolFile>(join(root, "vendor/cards-data/rules/pool.json"));
  const supported = Object.values(pool.waves).reduce(
    (sum, wave) => sum + (wave.status === "supported" ? (wave.cards?.length ?? 0) : 0),
    0,
  );
  assert.ok(supported > 0);

  const state = createInitialState();
  assert.equal(typeof state, "object");
  assert.ok(state);
});
