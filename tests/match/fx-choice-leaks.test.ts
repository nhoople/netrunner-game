/**
 * Six choices that told a seat what hidden HQ or the grip holds
 * (FX-choice-leaks; engine fix in the pin this test lands with). Each
 * opened, or skipped straight to a result, depending on the hidden cards
 * (CR 10.2.2a, 10.2.2b):
 *
 * - Subcontract: "Play up to 2 operations from HQ": asked only while HQ
 *   held an operation.
 * - Pivot: "You may play or install 1 card from HQ": asked only when an HQ
 *   card could be played or installed.
 * - Lakshmi Smartfabrics: "Reveal an agenda worth X points from HQ": one
 *   eligible agenda was revealed at once, two opened a Corp choice.
 * - London Library: "Install a non-virus program from your grip": asked
 *   only while the grip held one.
 * - Freelance Coding Contract: "Trash up to 5 programs from your grip":
 *   asked only while the grip held a program.
 * - Ibrahim Salem: "trash 1 card in it of the named type": one match was
 *   trashed at once, two opened a Corp choice a spectator could see.
 *
 * Each other seat, and a spectator, must be shown the same thing whichever
 * hidden cards are there. The positions differ only in hidden cards, never
 * in how many (CR 10.2.3a).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, ZoneId } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Role = "corp" | "runner" | "spectator";
type Match = ReturnType<typeof createMatch>;
type Seen = {
  view: {
    pendingChoice?: {
      chooser: string;
      prompt?: string;
      options: Array<{ id: string; label: string }>;
    } | null;
  };
};

/** What a seat is shown of the open choice: who chooses, the prompt and the option labels. */
function choiceShown(match: Match, role: Role) {
  const choice = (match.snapshotForRole(role) as unknown as Seen).view.pendingChoice;
  return choice ? { chooser: choice.chooser, prompt: choice.prompt, labels: choice.options.map((o) => o.label) } : null;
}

function put(state: GameState, defId: string, id: string, zone: ZoneId) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

/** A match where `source` has just resolved `action`, HQ or the grip set to `cards`. */
function opened(
  zone: "hq" | "grip",
  cards: readonly string[],
  source: { defId: string; zone: ZoneId; installed?: boolean; powerCounters?: number },
  action: Record<string, unknown>,
  credits?: number,
): Match {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const hand = zone === "hq" ? state.corp : state.runner;
      hand.hand = [];
      cards.forEach((defId, i) => {
        put(state, defId, `${zone}-${i + 1}`, zone === "hq" ? "corp:hq" : "runner:grip");
        hand.hand.push(`${zone}-${i + 1}`);
      });
      const card = put(state, source.defId, `${source.defId}-src`, source.zone);
      if (source.installed) state.runner.installed.push(card.id);
      if (source.powerCounters !== undefined) {
        card.rezzed = true;
        card.powerCounters = source.powerCounters;
      }
      if (credits !== undefined) state.corp.credits = credits;
      const result = evalEffect({ state, sourceId: card.id }, { op: "do", action } as unknown as Effect);
      assert.equal(result.ok, true);
      return state;
    },
  });
}

/** For each seat in `roles`, both positions show a choice by `chooser`, and the same one. */
function sameChoice(roles: readonly Role[], chooser: "corp" | "runner", a: () => Match, b: () => Match) {
  for (const role of roles) {
    const first = choiceShown(a(), role);
    assert.equal(first?.chooser, chooser, `${role}: a choice is open in the first position`);
    assert.deepEqual(choiceShown(b(), role), first, role);
  }
}

const CORP_SOURCE = { zone: "corp:play-area" as ZoneId };

test("Subcontract: the Runner and a spectator are shown the same Corp choice whether HQ holds an operation or not (CR 10.2.2a, 10.2.2b)", () => {
  const subcontract = (hq: string[]) => () =>
    opened("hq", hq, { defId: "subcontract", ...CORP_SOURCE }, { kind: "play_ops_from_hq", max: 2 });
  sameChoice(
    ["runner", "spectator"],
    "corp",
    subcontract(["hedge-fund", "pad-campaign"]),
    subcontract(["pad-campaign", "pad-campaign"]),
  );
});

test("Pivot: the Runner and a spectator are shown the same Corp choice whether HQ holds a card the Corp can install or not (CR 10.2.2a, 10.2.2b)", () => {
  // No credits: Ice Wall installs for 0 on a new remote; Hedge Fund cannot be paid for.
  const pivot = (hq: string[]) => () =>
    opened("hq", hq, { defId: "pivot", ...CORP_SOURCE }, { kind: "may_play_or_install_from_hq" }, 0);
  sameChoice(["runner", "spectator"], "corp", pivot(["ice-wall"]), pivot(["hedge-fund"]));
});

test("Lakshmi Smartfabrics: the Runner and a spectator are shown the same Corp choice whether HQ holds two eligible agendas or one (CR 10.2.2a, 10.2.2b)", () => {
  const lakshmi = (hq: string[]) => () =>
    opened(
      "hq",
      hq,
      { defId: "lakshmi-smartfabrics", ...CORP_SOURCE, powerCounters: 3 },
      { kind: "cannot_steal_copies_of_revealed_agenda" },
    );
  sameChoice(
    ["runner", "spectator"],
    "corp",
    lakshmi(["hostile-takeover", "breaking-news"]),
    lakshmi(["hostile-takeover", "hedge-fund"]),
  );
});

test("London Library: the Corp and a spectator are shown the same Runner choice whether the grip holds a non-virus program or not (CR 10.2.2a, 10.2.2b)", () => {
  const library = (grip: string[]) => () =>
    opened(
      "grip",
      grip,
      { defId: "london-library", zone: "runner:installed", installed: true },
      { kind: "host_non_virus_program_ignore_cost" },
    );
  sameChoice(
    ["corp", "spectator"],
    "runner",
    library(["corroder", "sure-gamble"]),
    library(["sure-gamble", "sure-gamble"]),
  );
});

test("Freelance Coding Contract: the Corp and a spectator are shown the same Runner choice whether the grip holds a program or not (CR 10.2.2a, 10.2.2b)", () => {
  const contract = (grip: string[]) => () =>
    opened(
      "grip",
      grip,
      { defId: "freelance-coding-contract", zone: "runner:play-area" },
      { kind: "trash_up_to_grip_cards_gain_credits_each", remaining: 5, per: 2, types: ["program"] },
    );
  sameChoice(
    ["corp", "spectator"],
    "runner",
    contract(["corroder", "sure-gamble"]),
    contract(["sure-gamble", "sure-gamble"]),
  );
});

test("Ibrahim Salem: a spectator is shown the same Corp choice whether the grip holds one program or two (CR 10.2.2a, 10.2.2b)", () => {
  const ibrahim = (grip: string[]) => () =>
    opened("grip", grip, { defId: "ibrahim-salem", ...CORP_SOURCE }, { kind: "trash_named_type", cardType: "program" });
  sameChoice(["spectator"], "corp", ibrahim(["corroder", "gordian-blade"]), ibrahim(["corroder", "sure-gamble"]));
});
