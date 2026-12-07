/**
 * Psychographics (engine v1.148.37, cards v1.148.7): "X must be equal to or
 * less than the number of tags the Runner has." X is chosen and paid as the
 * play cost (CR 8.6.2a), from 0 up to the Runner's tags (CR 1.16.2c). The
 * choice is the Corp's, opened once the operation is in the play area, a
 * public zone (CR 4.1.4), and its options name only a number, so every seat
 * sees the same list.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent, instantiateCard } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Wire = {
  view: {
    pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null;
  };
};

/** The Corp, about to act, plays Psychographics with the Runner on 2 tags. */
function psychographicsXChoice(): GameState {
  let state = learnToPlaySetup(SEED);
  const step = (intent: Intent) => {
    const applied = applyIntent(state, intent);
    assert.ok(applied.ok, applied.ok ? "" : applied.error);
    state = applied.state;
  };
  step({ type: "keep_starting_hand" });
  step({ type: "keep_starting_hand" });
  for (let n = 0; n < 8 && state.timingKey !== "corp.takeAction"; n += 1) step({ type: "pass_window" });
  assert.equal(state.timingKey, "corp.takeAction");
  const psycho = instantiateCard("psychographics", "psy-1", "corp:hq");
  state.cards[psycho.id] = psycho;
  state.corp.hand.push(psycho.id);
  state.runner.tags = 2;
  state.corp.credits = 5;
  step({ type: "play_operation", cardId: psycho.id });
  return state;
}

test("Psychographics' X is the Corp's choice from 0 to the Runner's tags, the same for every seat (CR 1.16.2c, 8.6.2a)", () => {
  const match = createMatch({ setup: psychographicsXChoice });
  for (const role of ["corp", "runner", "spectator"] as const) {
    const choice = (match.snapshotForRole(role) as Wire).view.pendingChoice;
    assert.equal(choice?.chooser, "corp", role);
    assert.deepEqual(
      choice?.options.map((option) => option.id),
      ["play-cost-x:0", "play-cost-x:1", "play-cost-x:2"],
      role,
    );
  }
});
