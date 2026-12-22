/**
 * Hatchet Job: "Trace[5]. If successful, add an installed non-virtual card
 * to the Runner's grip." The Corp chooses among the Runner's installed
 * cards, one of them facedown (FX-hidden-sweep-1b and -1c).
 *
 * A facedown installed Runner card has no subtypes (CR 8.1.4a), so it is a
 * non-virtual card and Hatchet Job may take it (CR 2.16.3). It also has no
 * name, and the Corp does not learn it from the choice or from the log line
 * for the pick (CR 10.2.2a, 10.2.2b). Where it is stays open (CR 4.6.3,
 * 10.2.3a), so it is offered by its place in the rig. The Corp's options and
 * log line must be the same whichever card is facedown, even when that card
 * hides a virtual one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Seen = {
  view: { pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null };
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent; label?: string }>;
};

const snap = (match: ReturnType<typeof createMatch>, role: "corp" | "runner" | "spectator") =>
  match.snapshotForRole(role) as unknown as Seen;

function put(state: GameState, defId: string, id: string, zone: Parameters<typeof instantiateCard>[2]) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

/** Kati Jones faceup, then `facedown` facedown, in the rig; Hatchet Job's successful trace has the Corp choose. */
function hatchetJob(facedown: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      put(state, "kati-jones", "rig-1", "runner:installed");
      state.runner.installed.push("rig-1");
      const hidden = put(state, facedown, "rig-2", "runner:installed");
      hidden.faceup = false;
      state.runner.installed.push(hidden.id);
      const source = put(state, "hatchet-job", "hj-1", "corp:play-area");
      const opened = evalEffect({ state, sourceId: source.id }, {
        op: "do",
        action: { kind: "add_installed_non_virtual_runner_to_grip" },
      } as unknown as Effect);
      assert.equal(opened.ok, true);
      assert.equal(state.pendingChoice?.chooser, "corp", "Hatchet Job asks the Corp");
      return state;
    },
  });
}

// Datasucker is a virtual program; Sure Gamble is an event with no subtypes.
const WORLDS = ["datasucker", "sure-gamble"] as const;
const TITLES = /Datasucker|Sure Gamble/i;

/** Pick the option that is not Kati Jones (the facedown card) as the Corp; return the Corp's and a spectator's views. */
async function pickFacedown(facedown: string) {
  const match = hatchetJob(facedown);
  const own = snap(match, "corp");
  const options = own.view.pendingChoice?.options ?? [];
  const labels = options.map((o) => o.label);
  const index = options.findIndex((o) => !/Kati Jones/.test(o.label));
  assert.ok(index >= 0, `no option for the facedown card: ${labels.join(" | ")}`);
  const optionId = options[index]!.id;
  const pick = own.legal.find((entry) => entry.intent.type === "choose_option" && entry.intent.optionId === optionId);
  assert.ok(pick, "the pick is a listed move");
  await match.submit(match.tokens.corp, `pick-${index}`, pick.intent);
  const state = match.stateCopy();
  return {
    labels: labels.map((label) => label.replace(/rig-\d/g, "rig")),
    corpLine: snap(match, "corp").log?.at(-1)?.summary ?? "",
    spectatorLine: snap(match, "spectator").log?.at(-1)?.summary ?? "",
    grip: state.runner.hand.map((id) => state.cards[id]!.defId),
  };
}

test("Hatchet Job: a facedown card is a non-virtual card, offered to the Corp without its name, whatever it hides (CR 2.16.3, 8.1.4a, 10.2.2a)", async () => {
  const [virtual, other] = await Promise.all(WORLDS.map(pickFacedown));
  for (const played of [virtual!, other!]) {
    assert.equal(played.labels.length, 2, `Kati Jones and the facedown card: ${played.labels.join(" | ")}`);
    assert.ok(!played.labels.some((label) => TITLES.test(label)), played.labels.join(" | "));
  }
  assert.deepEqual(virtual!.labels, other!.labels);
  // The facedown card is named by its place in the rig, which is open (CR 8.1.4b).
  // The engine's label names the hidden title, so the view rebuilds it whole
  // from the card's place (engine v1.148.60), never by editing out the title.
  assert.deepEqual(virtual!.labels, ["Add Kati Jones to grip", "Choose the facedown card in the rig"]);
  assert.ok(virtual!.grip.includes("datasucker"), `the facedown card went to the grip: ${virtual!.grip.join(", ")}`);
  assert.ok(other!.grip.includes("sure-gamble"), `the facedown card went to the grip: ${other!.grip.join(", ")}`);
});

test("Hatchet Job: the Corp's and a spectator's log lines for adding a facedown card to the grip do not name it (CR 8.1.4a, 10.2.2b)", async () => {
  const [virtual, other] = await Promise.all(WORLDS.map(pickFacedown));
  for (const played of [virtual!, other!]) {
    assert.ok(!TITLES.test(played.corpLine), played.corpLine);
    assert.ok(!TITLES.test(played.spectatorLine), played.spectatorLine);
  }
  assert.equal(virtual!.corpLine, other!.corpLine);
  assert.equal(virtual!.spectatorLine, other!.spectatorLine);
  assert.equal(virtual!.corpLine, "Corp: Hatchet Job: Choose the facedown card in the rig");
  // Which installed card was picked is open, so a spectator reads its place
  // too (CR 8.1.4b, 10.2.3a), the same whatever the card hides.
  assert.equal(virtual!.spectatorLine, "Corp: Choose the facedown card in the rig");
});
