/**
 * The product table's "Being installed" section, built from each seat's
 * snapshot: a card in a play area while it is installed (CR 8.5.16a) is
 * shown to every seat, a facedown Corp card only as a card to the Runner
 * and a spectator (CR 10.2.2a), a faceup card with its title and image
 * (CR 10.2.3b).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { boardModel, type SeatWire } from "../../client/src/board.js";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

/** HQ's first card facedown in the Corp's play area, the grip's first program in the Runner's. */
function installingMatch() {
  let corpCard = "";
  let runnerCard = "";
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      corpCard = state.corp.hand.find((id) => state.cards[id]!.type !== "operation")!;
      state.corp.hand = state.corp.hand.filter((id) => id !== corpCard);
      Object.assign(state.cards[corpCard]!, { zone: "corp:play-area", faceup: false });
      state.corp.playArea = [corpCard];

      runnerCard = [...state.runner.hand, ...state.runner.deck].find((id) => state.cards[id]!.type === "program")!;
      state.runner.hand = state.runner.hand.filter((id) => id !== runnerCard);
      state.runner.deck = state.runner.deck.filter((id) => id !== runnerCard);
      Object.assign(state.cards[runnerCard]!, { zone: "runner:play-area", faceup: true });
      state.runner.playArea = [runnerCard];
      return state;
    },
  });
  return { match, corpCard, runnerCard };
}

test("every seat sees what is being installed; the Corp's facedown card is only a card to the Runner and a spectator (CR 8.5.16a, 10.2.2a, 10.2.3b)", () => {
  const probe = installingMatch();
  const state = (probe.match as unknown as { state: { cards: Record<string, { title: string }> } }).state;
  const corpTitle = state.cards[probe.corpCard]!.title;
  const runnerTitle = state.cards[probe.runnerCard]!.title;

  for (const role of ["corp", "runner", "spectator"] as const) {
    const snapshot = probe.match.snapshotForRole(role) as SeatWire;
    const shown = boardModel(snapshot).beingInstalled;
    assert.equal(shown.length, 2, role);
    const [corp, runner] = shown;

    assert.equal(corp!.side, "corp");
    assert.equal(corp!.facedown, true);
    if (role === "corp") {
      // The Corp may look at its own facedown card (CR 10.2.2a).
      assert.equal(corp!.hidden, false);
      assert.equal(corp!.title, corpTitle);
    } else {
      assert.equal(corp!.hidden, true, role);
      assert.equal(corp!.title, "A card (facedown)", role);
      assert.equal(corp!.image ?? null, null, role);
      assert.equal(JSON.stringify(shown).includes(corpTitle), false, role);
    }

    assert.equal(runner!.side, "runner");
    assert.equal(runner!.facedown, false);
    assert.equal(runner!.hidden, false, role);
    assert.equal(runner!.title, runnerTitle, role);
    assert.ok(runner!.image, `${role} sees the faceup card's image`);
  }
});

test("an operation being played is not listed as being installed (CR 8.6.7a)", () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const op = [...state.corp.hand, ...state.corp.deck].find((id) => state.cards[id]!.type === "operation")!;
      state.corp.hand = state.corp.hand.filter((id) => id !== op);
      state.corp.deck = state.corp.deck.filter((id) => id !== op);
      Object.assign(state.cards[op]!, { zone: "corp:play-area", faceup: true });
      state.corp.playArea = [op];
      return state;
    },
  });
  for (const role of ["corp", "runner", "spectator"] as const) {
    assert.deepEqual(boardModel(match.snapshotForRole(role) as SeatWire).beingInstalled, [], role);
  }
});
