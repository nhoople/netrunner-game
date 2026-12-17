/**
 * The host keeps each position's legal plays per state object
 * (TL-test-speed-2), so the seats' snapshots and the empty-window pass do
 * not trial-apply every legal intent again. These tests check the kept
 * answer is the one the engine gives, that a change made to the state in
 * place (a concede, a test setting up a position) is not answered from it,
 * and that one seat's snapshot leaves the other seat's plays as they were.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch, playable, settleEmptyWindows } from "../../src/match/match.js";

const SEED = 9;

test("a position's legal plays are worked out once and are the plays a fresh copy of it gets", () => {
  const state = settleEmptyWindows(learnToPlaySetup(SEED));
  const first = playable(state);
  assert.ok(first.length > 0);
  assert.equal(playable(state), first, "asked again of the same state, the host reuses its answer");
  const fresh = playable(structuredClone(state));
  assert.notEqual(fresh, first);
  assert.deepEqual(fresh, first);
});

test("a change made to the state in place is answered afresh, not from before it", () => {
  let state = settleEmptyWindows(learnToPlaySetup(SEED));
  // Both seats keep their hands, which brings the Corp's first clicks.
  for (let i = 0; i < 4 && state.corp.clicks === 0; i += 1) {
    const keep = playable(state).find((entry) => entry.action.type === "keep_starting_hand");
    assert.ok(keep, "a seat may keep its hand");
    const kept = applyIntent(state, keep.action);
    assert.ok(kept.ok);
    state = settleEmptyWindows(kept.state);
  }
  const first = playable(state);
  assert.ok(state.corp.clicks > 0, "the Corp has clicks to spend");
  state.corp.clicks = 0;
  const after = playable(state);
  assert.notDeepEqual(after, first, "with no clicks left, the Corp's click actions are gone");
  assert.deepEqual(after, playable(structuredClone(state)));
});

test("each seat's snapshot leaves the other seat's plays as they were", () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  const corp = match.snapshotForRole("corp").legal;
  const runner = match.snapshotForRole("runner").legal;
  assert.ok(corp.length > 0, "the Corp has plays");
  assert.notDeepEqual(corp, runner, "each seat gets its own plays");
  assert.deepEqual(match.snapshotForRole("corp").legal, corp);
  assert.deepEqual(match.snapshotForRole("runner").legal, runner);
  // Asked in the other order, of a match with the same seed, each seat gets
  // the same plays: which seat asked first changes nothing.
  const other = createMatch({ setup: () => learnToPlaySetup(SEED) });
  assert.deepEqual(other.snapshotForRole("runner").legal, runner);
  assert.deepEqual(other.snapshotForRole("corp").legal, corp);
});

test("a concede after both seats saw their plays leaves neither seat a play", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  const before = match.snapshotForRole("corp").legal.length + match.snapshotForRole("runner").legal.length;
  assert.ok(before > 0, "a seat has a play before the concede");
  await match.concede(match.tokens.runner);
  assert.deepEqual(match.snapshotForRole("corp").legal, []);
  assert.deepEqual(match.snapshotForRole("runner").legal, []);
});
