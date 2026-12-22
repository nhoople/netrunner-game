/**
 * FX-search-leaks, as each seat and a spectator see it through the match host
 * (engine fix in the pin this test lands with).
 *
 * 1. Eminent Domain: "When you score this agenda, you may search R&D for 1
 *    card." The Corp says whether it searches before it is shown a card of
 *    R&D (CR 4.1.5, 8.7.1). The Runner and a spectator are shown the same
 *    question, search and log whether or not R&D holds a card the Corp can
 *    install (CR 10.2.2a, 10.2.2b).
 *
 * 2. Titanium Ribs: "You choose the card(s) from your grip to trash whenever
 *    you take damage." The Runner is asked even when every grip card is a
 *    copy of one card: a skipped question would tell the Corp so (CR 10.2.2a,
 *    10.2.2b). While the grip is revealed its cards are open, so every seat
 *    is shown their names (CR 10.2.3b). Harishchandra Ent.: "While the Runner
 *    is tagged, they play with the grip revealed."
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, Intent } from "netrunner-engine";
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
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent }>;
};

const snap = (match: Match, role: Role) => match.snapshotForRole(role) as unknown as Seen;
const logOf = (match: Match, role: Role) => (snap(match, role).log ?? []).map((entry) => entry.summary);

/** What a seat is shown of the open choice: who chooses, the prompt and the option labels. */
function choiceShown(match: Match, role: Role) {
  const choice = snap(match, role).view.pendingChoice;
  if (!choice) return null;
  return { chooser: choice.chooser, prompt: choice.prompt, labels: choice.options.map((o) => o.label) };
}

function open(state: GameState, sourceId: string, action: Record<string, unknown>) {
  const opened = evalEffect({ state, sourceId }, { op: "do", action } as unknown as Effect);
  assert.equal(opened.ok, true);
}

/** Submit the chooser's option whose label matches `want`. */
async function pick(match: Match, chooser: "corp" | "runner", want: RegExp) {
  const own = snap(match, chooser);
  const option = own.view.pendingChoice?.options.find((o) => want.test(o.label));
  assert.ok(option, `an option matches ${want}`);
  const entry = own.legal.find((e) => e.intent.type === "choose_option" && e.intent.optionId === option.id);
  assert.ok(entry, `"${option.label}" is a listed move`);
  await match.submit(match.tokens[chooser], `pick ${want}`, entry.intent);
}

// --- 1. An optional search of R&D -------------------------------------------

/** Eminent Domain's search over an R&D of Hedge Fund, with PAD Campaign on top or not. */
function eminentDomain(withInstallable: boolean) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.corp.deck.forEach((id, index) => {
        const defId = withInstallable && index === 0 ? "pad-campaign" : "hedge-fund";
        state.cards[id] = instantiateCard(defId, id, "corp:rd");
      });
      state.cards["eminent-1"] = instantiateCard("eminent-domain", "eminent-1", "corp:score");
      state.corp.scoreArea.push("eminent-1");
      open(state, "eminent-1", { kind: "may_search_rd_install_rez_ignore_costs" });
      return state;
    },
  });
}

test("Eminent Domain asks the Corp whether to search before it is shown a card of R&D (CR 4.1.5, 8.7.1)", async () => {
  const match = eminentDomain(true);
  const question = choiceShown(match, "corp");
  assert.equal(question?.chooser, "corp");
  assert.equal(question?.labels.length, 2);
  assert.match(question?.labels[0] ?? "", /^Search R&D/);
  assert.match(question?.labels[1] ?? "", /^Do not search/);
  await pick(match, "corp", /^Search R&D/);
  assert.deepEqual(choiceShown(match, "corp")?.labels, ["PAD Campaign"], "it must take the card it can install");
});

test("the Runner and a spectator are shown the same question, search and log whatever R&D holds (CR 10.2.2a, 10.2.2b)", async () => {
  const same = (a: Match, b: Match, when: string) => {
    for (const role of ["runner", "spectator"] as const) {
      assert.deepEqual(choiceShown(a, role), choiceShown(b, role), `${role}, ${when}`);
      assert.deepEqual(logOf(a, role), logOf(b, role), `${role}'s log, ${when}`);
    }
  };
  for (const answer of [/^Search R&D/, /^Do not search/]) {
    const some = eminentDomain(true);
    const none = eminentDomain(false);
    for (const role of ["runner", "spectator"] as const) {
      assert.ok(choiceShown(some, role), `${role} is shown the open question`);
    }
    same(some, none, "asked");
    await pick(some, "corp", answer);
    await pick(none, "corp", answer);
    same(some, none, `after ${answer}`);
  }
});

// --- 2. Titanium Ribs -------------------------------------------------------

const COPIES = Array<string>(5).fill("corroder");
const MIXED = ["corroder", "daily-casts", "dirty-laundry", "imp", "diesel"];

/** Titanium Ribs in the rig, a grip of `defs`, and 2 meat damage. */
function ribs(defs: readonly string[], revealed = false) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.cards["ribs-1"] = instantiateCard("titanium-ribs", "ribs-1", "runner:installed");
      state.cards["ribs-1"].faceup = true;
      state.runner.installed.push("ribs-1");
      state.runner.hand = defs.map((defId, index) => {
        const id = `grip-${index}`;
        state.cards[id] = instantiateCard(defId, id, "runner:grip");
        return id;
      });
      if (revealed) {
        const identity = state.corp.identityId;
        const { zone } = state.cards[identity]!;
        state.cards[identity] = instantiateCard("harishchandra-ent-where-youre-the-star", identity, zone);
        state.cards[identity].faceup = true;
        state.runner.tags = 1;
      }
      open(state, "ribs-1", { kind: "meat_damage", amount: 2 });
      return state;
    },
  });
}

test("Titanium Ribs asks the Runner over a grip of five copies, and the other seats cannot tell it from five different cards (CR 10.2.2a, 10.2.2b)", () => {
  const copies = ribs(COPIES);
  const mixed = ribs(MIXED);
  assert.deepEqual(choiceShown(copies, "runner")?.labels, Array(5).fill("Corroder"));
  for (const role of ["corp", "spectator"] as const) {
    const shown = choiceShown(copies, role);
    assert.ok(shown, `${role} is shown the open choice`);
    assert.doesNotMatch(JSON.stringify(shown), /Corroder/);
    assert.deepEqual(shown, choiceShown(mixed, role), role);
    assert.deepEqual(logOf(copies, role), logOf(mixed, role), `${role}'s log`);
  }
});

test("while the grip is revealed, every seat is shown the cards Titanium Ribs offers (CR 10.2.3b)", () => {
  const match = ribs(MIXED, true);
  const labels = ["Corroder", "Daily Casts", "Dirty Laundry", "Imp", "Diesel"];
  for (const role of ["corp", "runner", "spectator"] as const) {
    assert.deepEqual(choiceShown(match, role)?.labels, labels, role);
  }
});
