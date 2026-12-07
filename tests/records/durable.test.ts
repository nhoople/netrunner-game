import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { learnToPlayDeck, learnToPlaySetup, setupForOpening } from "../../src/setup/decks.js";
import { loadDurableMatches, saveDurableMatch } from "../../src/records/durable.js";
import { createMatch, type SeatSnapshot } from "../../src/match/match.js";

const dirs: string[] = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "netrunner-match-"));
  dirs.push(dir);
  return dir;
}

function handTitles(snapshot: SeatSnapshot): string[] {
  const view = snapshot.view as { self?: { hand?: string[] } };
  const hand = view.self?.hand ?? [];
  return hand.map((id) => snapshot.glossary[id]?.title ?? id);
}

describe("durable matches", () => {
  it("reloads the same seat snapshot from the applied-intent log", async () => {
    const dir = tempDir();
    const opening = { seed: 7, preset: "starter" as const };
    const match = createMatch({
      id: "keep-hand",
      setup: () => learnToPlaySetup(opening.seed, opening.preset),
    });
    await match.submit(match.tokens.corp, "keep", { type: "keep_starting_hand" });
    await match.postChat("corp", "table", "shuffled");
    const before = match.snapshotForToken(match.tokens.corp);
    saveDurableMatch(dir, match, opening);

    const [loaded] = loadDurableMatches(dir);
    assert.ok(loaded);
    const after = loaded.snapshotForToken(loaded.tokens.corp);
    assert.deepEqual(handTitles(after), handTitles(before));
    assert.equal(after.log.at(-1)?.summary, before.log.at(-1)?.summary);
    assert.equal(after.chat.at(-1)?.text, "shuffled");
    assert.equal(after.viewer, "corp");
    const runner = JSON.stringify(loaded.snapshotForToken(loaded.tokens.runner));
    for (const title of handTitles(after)) assert.equal(runner.includes(title), false);
  });

  it("reloads a submitted Adam match with its directives installed (CR 1.5.3b)", () => {
    const dir = tempDir();
    const directives = ["always-be-running", "neutralize-all-threats", "safety-first"];
    const opening = {
      seed: 11,
      corp: learnToPlayDeck("corp"),
      runner: { identityId: "adam-compulsive-hacker", cards: learnToPlayDeck("runner").cards, directives },
    };
    const match = createMatch({ id: "adam", setup: setupForOpening(opening) });
    saveDurableMatch(dir, match, opening);

    const [loaded] = loadDurableMatches(dir);
    assert.ok(loaded);
    const installed = (snapshot: SeatSnapshot) => {
      const view = snapshot.view as { self?: { installed?: string[] } };
      return (view.self?.installed ?? []).map((id) => snapshot.glossary[id]?.title ?? id).sort();
    };
    const before = installed(match.snapshotForToken(match.tokens.runner));
    assert.equal(before.length, 3);
    assert.deepEqual(installed(loaded.snapshotForToken(loaded.tokens.runner)), before);
  });

  it("drops intents the log page rewound before the file was written", async () => {
    const dir = tempDir();
    const opening = { seed: 9, preset: "starter" as const };
    const match = createMatch({
      id: "rewound",
      setup: () => learnToPlaySetup(opening.seed),
      onRecord: (current) => saveDurableMatch(dir, current, opening),
    });
    await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
    await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
    await match.seek(match.tokens.log, 1);
    const [loaded] = loadDurableMatches(dir);
    assert.ok(loaded);
    assert.equal(loaded.gameLog().length, 1);
    assert.equal(loaded?.gameLog()[0]?.summary.includes("Corp"), true);
    assert.equal(
      loaded?.snapshotForToken(loaded.tokens.runner).log.some((entry) => entry.summary.includes("Runner")),
      false,
    );
  });

  it("replays shuffles made during the match, including a mulligan", async () => {
    const dir = tempDir();
    const opening = { seed: 21, preset: "starter" as const };
    const match = createMatch({
      id: "mulligan",
      setup: () => learnToPlaySetup(opening.seed, opening.preset),
    });
    const dealt = handTitles(match.snapshotForToken(match.tokens.corp));
    await match.submit(match.tokens.corp, "corp-mulligan", { type: "mulligan" });
    await match.submit(match.tokens.runner, "runner-mulligan", { type: "mulligan" });
    const corp = match.snapshotForToken(match.tokens.corp);
    const runner = match.snapshotForToken(match.tokens.runner);
    assert.notDeepEqual(handTitles(corp), dealt);
    saveDurableMatch(dir, match, opening);

    const [loaded] = loadDurableMatches(dir);
    assert.ok(loaded);
    const corpAgain = loaded.snapshotForToken(loaded.tokens.corp);
    const runnerAgain = loaded.snapshotForToken(loaded.tokens.runner);
    // The same cards, by the same ids, in the same order.
    assert.deepEqual(corpAgain.view, corp.view);
    assert.deepEqual(runnerAgain.view, runner.view);
    assert.deepEqual(loaded.hiddenIds("corp"), match.hiddenIds("corp"));
    assert.deepEqual(loaded.hiddenIds("runner"), match.hiddenIds("runner"));
  });

  it("leaves out a record written before card ids were opaque", async () => {
    const dir = tempDir();
    const opening = { seed: 7, preset: "starter" as const };
    const match = createMatch({
      id: "old-record",
      setup: () => learnToPlaySetup(opening.seed, opening.preset),
    });
    await match.submit(match.tokens.corp, "keep", { type: "keep_starting_hand" });
    saveDurableMatch(dir, match, opening);
    const path = join(dir, "old-record.json");
    const record = JSON.parse(readFileSync(path, "utf8")) as { v: number };
    assert.equal(record.v, 2);
    writeFileSync(path, JSON.stringify({ ...record, v: 1 }));
    assert.deepEqual(loadDurableMatches(dir), []);
  });

  it("skips a file that is not a match record", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "notes.json"), "{not json");
    writeFileSync(join(dir, "other.json"), JSON.stringify({ v: 2, id: "../escape" }));
    assert.deepEqual(loadDurableMatches(dir), []);
  });
});
