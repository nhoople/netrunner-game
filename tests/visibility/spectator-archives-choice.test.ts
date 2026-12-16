/**
 * A spectator cannot tell, from what the host sends it, whether a facedown
 * card in Archives matches a Corp choice over Archives.
 *
 * The facedown cards in Archives are seen by the Corp only (CR 4.4.6c): they
 * are hidden information (CR 10.2.2a), and a spectator receives open
 * information only (CR 10.2.3a, 10.2.2b). Plutus lets the Corp play a
 * transaction from Archives. With Hedge Fund (a transaction) facedown in
 * Archives, or Ice Wall (not one), the spectator's snapshot must be the same:
 * whether a choice opens, and how many options it shows (engine
 * FX-archives-choice-leaks).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

/** A match whose Corp has `defId` facedown in Archives and Plutus's choice under way. */
function plutusWith(defId: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(42);
      state.cards["archived-1"] = instantiateCard(defId, "archived-1", "corp:archives");
      state.cards["archived-1"].faceup = false;
      state.corp.discardPile.push("archived-1");
      const play = {
        op: "do",
        action: { kind: "may_play_transaction_from_archives" },
      } as unknown as Effect;
      const result = evalEffect({ state, sourceId: state.corp.identityId }, play);
      assert.equal(result.ok, true);
      return state;
    },
  });
}

/** A seat's snapshot, with each card ref renamed in the order it first appears. */
function seen(defId: string, role: "runner" | "spectator"): unknown {
  const names = new Map<string, string>();
  const text = JSON.stringify(plutusWith(defId).snapshotForRole(role)).replace(/obj[0-9a-f]{16}/g, (ref) => {
    if (!names.has(ref)) names.set(ref, `ref-${names.size + 1}`);
    return names.get(ref)!;
  });
  return JSON.parse(text);
}

for (const role of ["spectator", "runner"] as const) {
  test(`the ${role} sees the same table whether a transaction or a piece of ice is facedown in Archives when Plutus asks the Corp (CR 4.4.6c, 10.2.2a, 10.2.3a)`, () => {
    for (const defId of ["ice-wall", "hedge-fund"]) {
      const view = (seen(defId, role) as { view: { pendingChoice?: unknown } }).view;
      assert.ok(view.pendingChoice, `Plutus asks the Corp with ${defId} facedown in Archives`);
    }
    assert.deepEqual(seen("ice-wall", role), seen("hedge-fund", role));
  });
}
