/**
 * Hermes (engine v1.148.36, cards v1.148.6): "Whenever an agenda is scored
 * or stolen, add 1 unrezzed card to HQ." The Runner chooses (CR 1.15.2)
 * among the Corp's installed unrezzed cards (CR 8.1.1). Those cards are
 * facedown, so no seat sees their names: each option names the card by
 * where it is (CR 10.2.2a, 1.21.1).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, getCardDef, instantiateCard } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Wire = {
  view: {
    pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null;
  };
};

function hermesChoice() {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const hermes = instantiateCard("hermes", "hermes-1", "runner:installed");
      state.cards[hermes.id] = hermes;
      state.runner.installed.push(hermes.id);
      const ice = instantiateCard("ice-wall", "ice-1", "server:hq:ice");
      ice.faceup = false;
      ice.rezzed = false;
      state.cards[ice.id] = ice;
      state.servers.hq.ice.push(ice.id);
      const fires = getCardDef("hermes").onAgendaScoredOrStolen;
      assert.ok(fires, "Hermes has its scored-or-stolen ability");
      const opened = evalEffect({ state, sourceId: hermes.id }, fires);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

test("Hermes' choice is the Runner's, and no seat sees the name of the unrezzed card it offers (CR 1.15.2, 10.2.2a)", () => {
  const match = hermesChoice();
  for (const role of ["runner", "corp", "spectator"] as const) {
    const choice = (match.snapshotForRole(role) as Wire).view.pendingChoice;
    assert.equal(choice?.chooser, "runner", role);
    const labels = choice?.options.map((option) => option.label) ?? [];
    assert.equal(labels.length, 1, `${role}: ${labels.join(", ")}`);
    // The Runner and a spectator may not see the facedown card (CR 10.2.2a).
    // The chooser sees which card by where it is (CR 1.15.2, 1.21.1).
    if (role === "runner") assert.match(labels[0] ?? "", /protecting HQ/, labels.join(", "));
    if (role !== "corp") {
      assert.ok(!labels.some((label) => /ice wall|ice-wall/i.test(label)), `${role}: ${labels.join(", ")}`);
    }
  }
});
