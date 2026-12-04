/**
 * The term check (CR audit tool 1.20) on the game's match and UI strings.
 * It runs the pinned engine's matcher (scripts/term-check.mjs) with the
 * pinned engine's CR glossary map (data/cr-term-map.json), both read from
 * deps/netrunner-engine, so the game bans exactly the names the engine bans.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bannedTerms, findBannedTerms, loadTermMap } from "../../deps/netrunner-engine/scripts/term-check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const banned = bannedTerms(loadTermMap(join(root, "deps/netrunner-engine/data/cr-term-map.json")));

/** The folders that hold the game's match, UI and test strings. */
const SCANNED = ["src", "client/src", "public", "tests"];
const SKIP_DIRS = new Set(["node_modules", "dist", "backs", "screenshots"]);
/** Build output, not source: the client bundle is scanned in client/src. */
const SKIP_PATHS = new Set(["public/play"]);
const THIS_FILE = "tests/repo/term-check.test.ts";

/**
 * Banned names the game still uses, with the exact number of uses. Shrink
 * only: the test fails when a count changes either way.
 */
const KNOWN_USES: Array<{ file: string; name: string; count: number; why: string }> = [
  {
    file: "src/match/match.ts",
    name: "source_advancement_tokens",
    count: 1,
    why: "The engine now sends source_advancement_counters, so this label never shows; filed for the game's match text",
  },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (SKIP_PATHS.has(relative(root, p).split("\\").join("/"))) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js|json|html)$/.test(name)) out.push(p);
  }
  return out;
}

test("the term check bans the made-up zones and run phases from the engine's map", () => {
  const literals = new Set(banned.literals.map((b) => b.alias));
  for (const name of ["corp:hand", "runner:hand", "corp:scored", "hq:ice", "approach", "approach-server"]) {
    assert.ok(literals.has(name), name);
  }
  // The engine's run phases are named as in the rules since engine v1.148.16 (CR 6.9).
  for (const name of ["approach_ice", "encounter_ice", "run_ends"]) {
    assert.ok(!literals.has(name), name);
  }
});

test("the term check fails on a made-up zone in a match string and a run phase in a UI string", () => {
  const match = `const zone: ZoneId = "corp:hand" as ZoneId;`;
  const ui = `<span data-phase="approach">Approach</span>`;
  assert.deepEqual(
    findBannedTerms(match, banned).map((h) => h.name),
    ["corp:hand"],
  );
  assert.deepEqual(
    findBannedTerms(ui, banned).map((h) => h.name),
    ["approach"],
  );
});

test("the term check passes real names that contain a banned one", () => {
  const real = `zone: "server:hq:ice", phase: "approach_ice", area: "corp:play-area"`;
  assert.deepEqual(findBannedTerms(real, banned), []);
});

test("the game's match, UI and test strings use no name the engine bans", () => {
  const hits: string[] = [];
  const counts = new Map<string, number>();
  for (const dir of SCANNED) {
    for (const file of walk(join(root, dir))) {
      const rel = relative(root, file).split("\\").join("/");
      if (rel === THIS_FILE) continue;
      for (const h of findBannedTerms(readFileSync(file, "utf8"), banned)) {
        const known = KNOWN_USES.find((k) => k.file === rel && k.name === h.name);
        if (known) counts.set(`${rel} ${h.name}`, (counts.get(`${rel} ${h.name}`) ?? 0) + 1);
        else hits.push(`${rel}:${h.line}: "${h.name}" (CR term: ${h.term})`);
      }
    }
  }
  assert.deepEqual(hits, [], hits.slice(0, 20).join("\n"));
  for (const k of KNOWN_USES) {
    assert.equal(counts.get(`${k.file} ${k.name}`) ?? 0, k.count, `${k.file} ${k.name}`);
  }
});
