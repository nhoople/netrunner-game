/**
 * Space Camp: "you may place 1 advancement counter on an installed card you
 * can advance" (engine v1.148.46). Whether a facedown card can be advanced
 * depends on what it is: an agenda always can (CR 1.18.3), PAD Campaign
 * cannot. So once the Corp takes the placement, the Runner and a spectator
 * must see the same thing whichever card sits facedown in the remote: the
 * same pending choice and the same table (CR 10.2.2a, 10.2.2b). The Corp
 * is asked in both games, even when no card can take the counter. Each
 * match hides card ids under its own key, so ids are numbered in the order
 * they appear before the two games are compared.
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
  view: { pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null };
};

/** The value as JSON, with each hidden card id replaced by its order of appearance. */
function sameIds(value: unknown): string {
  const seen = new Map<string, string>();
  return JSON.stringify(value).replace(/obj[0-9a-f]{16}/g, (id) => {
    if (!seen.has(id)) seen.set(id, `id-${seen.size}`);
    return seen.get(id)!;
  });
}

function placementWith(facedownDef: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(42);
      const hidden = instantiateCard(facedownDef, "hidden-card", "server:remote-1:root");
      hidden.rezzed = false;
      hidden.faceup = false;
      state.cards[hidden.id] = hidden;
      state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: [hidden.id] };
      const camp = instantiateCard("space-camp", "space-camp-1", "corp:archives");
      camp.faceup = true;
      state.cards[camp.id] = camp;
      state.corp.discardPile.push(camp.id);
      const place = { op: "do", action: { kind: "place_advancement_on_advanceable_installed" } } as unknown as Effect;
      const opened = evalEffect({ state, sourceId: camp.id }, place);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

/** What the Runner and a spectator read in the log once the Corp takes its first option. */
async function logAfterPick(facedownDef: string): Promise<string[]> {
  const match = placementWith(facedownDef);
  const corp = match.snapshotForRole("corp") as unknown as Seen;
  const pick = corp.legal.find((entry) => entry.intent.type === "choose_option");
  assert.ok(pick, "the Corp can answer the choice");
  await match.submit(match.tokens.corp, "pick-0", pick.intent);
  return ["runner", "spectator"].map(
    (role) => (match.snapshotForRole(role as "runner") as unknown as Seen).log?.at(-1)?.summary ?? "",
  );
}

test("Space Camp's placement looks the same to the Runner and a spectator whether the facedown card can be advanced (CR 1.18.3, 10.2.2a, 10.2.2b)", () => {
  const agenda = placementWith("hostile-takeover");
  const asset = placementWith("pad-campaign");
  for (const match of [agenda, asset]) {
    const corp = (match.snapshotForRole("corp") as unknown as Seen).view.pendingChoice;
    assert.equal(corp?.chooser, "corp", "the Corp is asked even when no card can take the counter");
  }
  for (const role of ["runner", "spectator"] as const) {
    const seenWithAgenda = (agenda.snapshotForRole(role) as unknown as Seen).view;
    const seenWithAsset = (asset.snapshotForRole(role) as unknown as Seen).view;
    assert.equal(seenWithAgenda.pendingChoice?.chooser, "corp", `${role}: the Corp's choice is pending`);
    assert.equal(
      sameIds(seenWithAsset.pendingChoice),
      sameIds(seenWithAgenda.pendingChoice),
      `${role}: the pending choice`,
    );
    assert.equal(sameIds(seenWithAsset), sameIds(seenWithAgenda), `${role}: the whole table`);
  }
});

test("the Runner and a spectator read the same log line after the Corp's pick, whichever card is facedown (CR 10.2.2a, 10.2.2b)", async () => {
  const withAgenda = await logAfterPick("hostile-takeover");
  const withAsset = await logAfterPick("pad-campaign");
  assert.ok(
    withAgenda.every((line) => line.length > 0),
    "the pick is logged",
  );
  assert.deepEqual(withAsset, withAgenda);
});
