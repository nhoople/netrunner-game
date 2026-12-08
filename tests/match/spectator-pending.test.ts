/**
 * A spectator sees that a player is choosing and that damage is about to be
 * dealt, as the players do: both are open information (CR 10.2.3a). What
 * an option would do, and an option naming a card the spectator may not
 * see, stay hidden (CR 10.2.2a, 1.21.2), even when the choice is shown to
 * the chooser's opponent (Chronos Protocol: the Corp looks at the grip).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Wire = {
  view: {
    pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null;
    pendingDamage?: { type: string; remaining: number; sourceId?: string | null } | null;
  };
};

function matchWith(choiceNamesHandCard: boolean) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const inHq = state.corp.hand[0]!;
      state.pendingDamage = { type: "net", remaining: 2, sourceId: state.corp.identityId };
      state.pendingChoice = {
        sourceId: state.corp.identityId,
        chooser: "corp",
        options: [
          {
            id: "gain",
            label: "Gain 1 credit",
            effect: { op: "do", action: { kind: "gain_credits", side: "corp", amount: 1 } },
          },
          ...(choiceNamesHandCard
            ? [
                {
                  id: `trash:${inHq}`,
                  label: `Trash ${state.cards[inHq]!.title}`,
                  effect: { op: "do" as const, action: { kind: "trash_card" as const, cardId: inHq } },
                },
              ]
            : []),
        ],
      } as typeof state.pendingChoice;
      return state;
    },
  });
}

test("a spectator sees the open choice and the pending damage (CR 10.2.3a)", () => {
  const match = matchWith(false);
  const spectator = (match.snapshotForRole("spectator") as Wire).view;
  assert.equal(spectator.pendingChoice?.chooser, "corp");
  assert.deepEqual(
    spectator.pendingChoice?.options.map((option) => option.label),
    ["Gain 1 credit"],
  );
  assert.equal(spectator.pendingDamage?.type, "net");
  assert.equal(spectator.pendingDamage?.remaining, 2);
});

test("a spectator does not see what an option does, or a card in HQ it names (CR 10.2.2a)", () => {
  const match = matchWith(true);
  const wire = JSON.stringify(match.snapshotForRole("spectator"));
  const corp = (match.snapshotForRole("corp") as Wire).view;
  const spectator = (match.snapshotForRole("spectator") as Wire).view;
  const named = corp.pendingChoice?.options[1]?.label ?? "";
  assert.match(named, /^Trash /);
  // One hidden entry: how many options there are would tell how many HQ
  // cards qualify (CR 10.2.2b; engine v1.148.40).
  assert.equal(spectator.pendingChoice?.options.length, 1);
  assert.ok(!wire.includes(named), "the spectator's snapshot names the card in HQ");
  assert.ok(!wire.includes("trash_card"), "the spectator's snapshot carries an option's effect");
});

test("a spectator does not see the grip cards a choice shows the chooser's opponent (CR 1.21.2, 10.2.2a)", () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      // Chronos Protocol: the Corp looks at the grip and picks the card to trash.
      state.pendingChoice = {
        sourceId: state.corp.identityId,
        chooser: "corp",
        shownToOpponent: true,
        options: state.runner.hand.map((id) => ({
          id: `chronos:${id}`,
          label: `Trash ${state.cards[id]!.title}`,
          effect: { op: "do" as const, action: { kind: "trash_chronos_pick" as const, cardId: id } },
        })),
      } as typeof state.pendingChoice;
      return state;
    },
  });
  const runner = (match.snapshotForRole("runner") as Wire).view;
  const shown = runner.pendingChoice?.options.map((option) => option.label) ?? [];
  assert.ok(shown.length > 0 && shown.every((label) => label.startsWith("Trash ") && label !== "Trash "));
  const spectator = (match.snapshotForRole("spectator") as Wire).view;
  assert.equal(spectator.pendingChoice?.chooser, "corp");
  const wire = JSON.stringify(spectator.pendingChoice);
  for (const label of shown) assert.ok(!wire.includes(label), `the spectator sees "${label}"`);
});

test("a spectator sees pending damage, but not a source in HQ (CR 10.2.3a, 10.2.2a)", () => {
  let inHq = "";
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      inHq = state.corp.hand[0]!;
      state.pendingDamage = { type: "net", remaining: 1, sourceId: inHq };
      return state;
    },
  });
  const spectator = (match.snapshotForRole("spectator") as Wire).view;
  assert.equal(spectator.pendingDamage?.remaining, 1);
  assert.equal(spectator.pendingDamage?.sourceId ?? null, null);
  assert.ok(!JSON.stringify(match.snapshotForRole("spectator")).includes(inHq));
});
