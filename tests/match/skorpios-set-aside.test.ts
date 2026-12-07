/**
 * Skorpios Defense Systems sets aside the Runner cards that damage would
 * trash, and the Corp chooses one to remove from the game. The cards are set
 * aside faceup (CR 4.8.6) in a public zone (CR 4.1.4), so every seat's
 * snapshot names them while the Corp chooses. (The product table does not
 * draw set-aside cards yet: product UI plan, slice U4.)
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent, dealDamage, instantiateCard } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { boardModel, type SeatWire } from "../../client/src/board.js";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

/** Both hands kept, the Corp about to act, with Skorpios as its identity. */
function skorpiosAtCorpAction(): GameState {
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
  const old = state.cards[state.corp.identityId]!;
  state.cards[old.id] = instantiateCard("skorpios-defense-systems-persuasive-power", old.id, old.zone);
  return state;
}

test("every seat's snapshot names the cards Skorpios sets aside while the Corp chooses (CR 4.8.6, 4.1.4)", () => {
  const state = skorpiosAtCorpAction();
  const gripBefore = state.runner.hand.length;
  assert.ok(gripBefore >= 2);
  assert.equal(dealDamage(state, "net", 2, state.corp.identityId), "applied");
  // Net damage trashes at random (CR 10.4.2a): read which cards it set aside.
  const aside = state.runner.setAside ?? [];
  assert.equal(aside.length, 2);
  const titles = aside.map((id) => state.cards[id]!.title).sort();
  assert.equal(state.pendingChoice?.chooser, "corp");
  // The Corp has no set-aside card, so the set-aside zone holds only these.
  assert.deepEqual([...(state.corp.setAside ?? []), ...(state.corp.corpSetAside ?? [])], []);

  const match = createMatch({ setup: () => state });
  for (const role of ["corp", "runner", "spectator"] as const) {
    const shown = boardModel(match.snapshotForRole(role) as SeatWire).setAside;
    assert.deepEqual(shown.map((card) => card.title).sort(), titles, role);
    for (const card of shown) assert.equal(card.hidden, false, role);
    // The cards left the grip: no seat counts them in it.
    assert.equal(boardModel(match.snapshotForRole(role) as SeatWire).runner.handCount, gripBefore - 2, role);
  }
});
