/**
 * The full visibility fuzz's parallel CI jobs read back as one run
 * (`scripts/visibility-fuzz-chunks.ts`, TL-test-speed).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  abilitiesFired,
  abilitiesSummary,
  cardsSeen,
  cardsSummary,
  mergeChunks,
  missingFrom,
  readChunks,
  type Chunk,
} from "../../scripts/visibility-fuzz-chunks.js";
import type { FuzzFormat, LeakExample } from "../../src/visibility/visibility-fuzz.js";

function leak(format: FuzzFormat, seed: number, path: string): LeakExample {
  return { viewer: "runner", kind: "id", cls: "hand", path, format, seed, step: 3, card: "x", value: "y" };
}

function chunk(format: FuzzFormat, seeds: number[], leaks: LeakExample[] = [], steps = 300): Chunk {
  const results = seeds.map((seed) => ({
    format,
    seed,
    steps: 10,
    rejected: 0,
    ended: "done" as const,
    leaks: 0,
    installed: [`Card ${seed}`, "Hedge Fund"],
    rezzed: seed === 1 ? ["Card 1"] : [],
    fired: [`card-${seed}#0`, "hedge-fund#0"],
  }));
  return { steps, results, leaks, ms: seeds.length * 1000 };
}

test("merged chunks are the matches and leaks of one run, in the order one run plays them", () => {
  const merged = mergeChunks([
    chunk("featured", [1, 2], [leak("featured", 1, "view.a")]),
    chunk("startup", [3], [leak("startup", 3, "view.a"), leak("startup", 3, "view.b")]),
    chunk("learn_to_play", [2, 1], [leak("learn_to_play", 2, "view.b")]),
  ]);
  assert.deepEqual(
    merged.results.map((r) => `${r.format}#${r.seed}`),
    ["learn_to_play#1", "learn_to_play#2", "startup#3", "featured#1", "featured#2"],
  );
  // One run would have found view.a first in startup, before featured.
  assert.deepEqual(
    [...merged.leaks].map(([key, found]) => `${key} ${found.format}#${found.seed}`),
    ["runner id hand view.b learn_to_play#2", "runner id hand view.a startup#3"],
  );
  assert.equal(merged.ms, 2000, "the jobs run side by side");
});

test("a merge refuses chunks that played a match twice", () => {
  assert.throws(() => mergeChunks([chunk("startup", [1, 2]), chunk("startup", [2, 3])]), /startup#2 was played by two/);
});

test("missingFrom names the matches no chunk played and a chunk with another step budget", () => {
  const formats: FuzzFormat[] = ["learn_to_play", "startup"];
  assert.deepEqual(missingFrom([chunk("learn_to_play", [1, 2]), chunk("startup", [1, 2])], formats, [1, 2], 300), []);
  assert.deepEqual(missingFrom([chunk("learn_to_play", [1, 2]), chunk("startup", [1], [], 80)], formats, [1, 2], 300), [
    "a chunk played 80 steps",
    "startup#2 not played",
  ]);
});

test("readChunks reads every job's file from the downloaded artifact folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "fuzz-chunks-"));
  mkdirSync(join(dir, "fuzz-startup-1"));
  writeFileSync(join(dir, "fuzz-startup-1", "chunk.json"), JSON.stringify(chunk("startup", [1])));
  writeFileSync(join(dir, "notes.txt"), "not a chunk");
  assert.deepEqual(readChunks(dir), [chunk("startup", [1])]);
  assert.throws(() => readChunks(mkdtempSync(join(tmpdir(), "fuzz-empty-"))), /no chunk files/);
});

test("the cards summary lists each title the matches installed and rezzed once, by format and in all", () => {
  const { results } = mergeChunks([chunk("startup", [1, 2]), chunk("featured", [2, 3])]);
  assert.deepEqual(cardsSeen(results), { installed: ["Card 1", "Card 2", "Card 3", "Hedge Fund"], rezzed: ["Card 1"] });
  const summary = cardsSummary(results);
  assert.match(summary, /^\| startup \| 3 \| 1 \|$/m);
  assert.match(summary, /^\| featured \| 3 \| 0 \|$/m);
  assert.doesNotMatch(summary, /^\| learn_to_play /m, "a format the run did not play has no row");
  assert.match(summary, /^\| all \| 4 \| 1 \|$/m);
  assert.match(summary, /^Installed or hosted \(4\): Card 1, Card 2, Card 3, Hedge Fund$/m);
  assert.match(summary, /^Rezzed \(1\): Card 1$/m);
});

test("a chunk file written before the card lists existed merges with none", () => {
  const old = { format: "startup" as const, seed: 9, steps: 1, rejected: 0, ended: "done" as const, leaks: 0 };
  assert.deepEqual(cardsSeen([old as never]), { installed: [], rezzed: [] });
});

test("the abilities summary lists each ability the matches fired once, by format and in all (TL-coverage)", () => {
  const { results } = mergeChunks([chunk("startup", [1, 2]), chunk("featured", [2, 3])]);
  assert.deepEqual(abilitiesFired(results), ["card-1#0", "card-2#0", "card-3#0", "hedge-fund#0"]);
  const summary = abilitiesSummary(results);
  assert.match(summary, /^\| startup \| 3 \|$/m);
  assert.match(summary, /^\| featured \| 3 \|$/m);
  assert.doesNotMatch(summary, /^\| learn_to_play /m, "a format the run did not play has no row");
  assert.match(summary, /^\| all \| 4 \|$/m);
  assert.match(summary, /^Fired \(4, .*\): card-1#0, card-2#0, card-3#0, hedge-fund#0$/m);
});

test("a chunk file written before the abilities list existed merges with none", () => {
  const old = { format: "startup" as const, seed: 9, steps: 1, rejected: 0, ended: "done" as const, leaks: 0 };
  assert.deepEqual(abilitiesFired([old as never]), []);
});
