/**
 * A choice over some hidden cards in a hand (Humanoid Resources plays an
 * operation from HQ): the engine shows the other seat one hidden entry, so
 * it cannot tell how many cards qualified (CR 10.2.2a, 10.2.2b; engine
 * v1.148.40). The log must read the same whichever option was picked, or
 * the position of the pick would tell that more than one qualified.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

type Seen = {
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent }>;
};

function choiceOverHq() {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(42);
      for (const [id, defId] of [
        ["h-1", "hedge-fund"],
        ["h-2", "hedge-fund"],
        ["h-3", "hostile-takeover"],
      ] as const) {
        state.cards[id] = instantiateCard(defId, id, "corp:hq");
        state.corp.hand.push(id);
      }
      const choose = {
        op: "choose",
        chooser: "corp",
        options: ["h-1", "h-2"].map((id) => ({
          id: `pick:${id}`,
          label: "Play Hedge Fund",
          effect: { op: "do", action: { kind: "gain_credits", side: "corp", amount: 0 } },
        })),
      } as unknown as Effect;
      const opened = evalEffect({ state, sourceId: state.corp.identityId }, choose);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

async function runnerReads(pick: number): Promise<string[]> {
  const match = choiceOverHq();
  const corp = match.snapshotForRole("corp") as unknown as Seen;
  const picks = corp.legal.filter((entry) => entry.intent.type === "choose_option");
  assert.equal(picks.length, 2, "the Corp is offered both Hedge Funds");
  await match.submit(match.tokens.corp, `pick-${pick}`, picks[pick]!.intent);
  return ["runner", "spectator"].map(
    (role) => (match.snapshotForRole(role as "runner") as unknown as Seen).log?.at(-1)?.summary ?? "",
  );
}

test("the other seat and a spectator read the same log line whichever hidden option the Corp picked (CR 10.2.2a, 10.2.2b)", async () => {
  const first = await runnerReads(0);
  const second = await runnerReads(1);
  assert.deepEqual(second, first);
  assert.ok(
    first.every((line) => !/hedge/i.test(line)),
    first.join(" | "),
  );
});
