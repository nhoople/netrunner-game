/**
 * The host never passes for a seat that has a pending mandatory ability:
 * resolving it is a legal play, so the seat is not passing with nothing to
 * decide (CR 9.2.8e, 9.2.9f). `settleEmptyWindows` passes only for a seat
 * whose one legal play is Pass, so this plays seeded matches and checks, at
 * every position, that no seat in that spot holds a pending mandatory
 * ability.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent, autoWalk, queryLegality } from "netrunner-engine";
import type { GameState } from "netrunner-engine";
import { mulberry32 } from "../../src/setup/decks.js";
import { FUZZ_FORMATS, setupFor } from "../../src/visibility/visibility-fuzz.js";

const STEPS = 150;

function heldBy(state: GameState, seat: string): string[] {
  return state.pendingAbilities
    .filter((p) => p.controller === seat && p.mandatory && p.status === "pending")
    .map((p) => p.abilityKey);
}

test("wherever the host would pass for a seat, the seat holds no pending mandatory ability (CR 9.2.8e, 9.2.9f)", () => {
  let checked = 0;
  let held = 0;
  for (const format of FUZZ_FORMATS) {
    for (const seed of [6, 9]) {
      let state = setupFor(format, seed)();
      autoWalk(state);
      const random = mulberry32(seed * 7919);
      for (let step = 0; step < STEPS && !state.done; step++) {
        const legal = queryLegality(state).legal.filter((e) => e.actor !== "system");
        if (legal.length === 0) break;
        for (const seat of ["corp", "runner"] as const) {
          const plays = legal.filter((e) => e.actor === seat);
          if (heldBy(state, seat).length > 0) held += 1;
          if (plays.length !== 1 || plays[0]!.action.type !== "pass_window") continue;
          checked += 1;
          assert.deepEqual(heldBy(state, seat), [], `${format} ${seed} step ${step} at ${state.timingKey}: ${seat}`);
        }
        const pick = legal[Math.floor(random() * legal.length)]!;
        const applied = applyIntent(state, pick.action);
        if (!applied.ok) continue;
        state = applied.state;
        autoWalk(state);
      }
    }
  }
  assert.ok(checked > 100, `positions where the host would pass: ${checked}`);
  // The matches reach a pending mandatory ability, so the check is not empty.
  assert.ok(held > 0, "no position held a pending mandatory ability");
});
