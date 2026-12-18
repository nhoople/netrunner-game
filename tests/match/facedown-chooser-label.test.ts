/**
 * Hunter Seeker: "Trash 1 installed card." The Corp chooses among the
 * Runner's installed cards, some of them facedown (FX-hidden-sweep-1a;
 * engine fix in the pin this test lands with).
 *
 * A facedown installed Runner card has no name (CR 8.1.4a), and the Corp
 * does not learn it from a choice that offers it (CR 10.2.2a, 10.2.2b).
 * Where it is stays open (CR 4.6.3, 10.2.3a), so it is still offered, by
 * its place in the rig. The Corp's own options, and the Corp's log line
 * for the pick, must be the same whichever cards are facedown.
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

const snap = (match: ReturnType<typeof createMatch>, role: "corp" | "runner") =>
  match.snapshotForRole(role) as unknown as Seen;

function put(state: GameState, defId: string, id: string, zone: Parameters<typeof instantiateCard>[2]) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

/** Kati Jones faceup, then two cards facedown, in the rig; the Corp's Hunter Seeker choice open. */
function hunterSeeker(facedown: readonly [string, string]) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      put(state, "kati-jones", "rig-1", "runner:installed");
      state.runner.installed.push("rig-1");
      facedown.forEach((defId, i) => {
        const card = put(state, defId, `rig-${i + 2}`, "runner:installed");
        card.faceup = false;
        state.runner.installed.push(card.id);
      });
      const source = put(state, "hunter-seeker", "hs-1", "corp:play-area");
      const opened = evalEffect({ state, sourceId: source.id }, {
        op: "do",
        action: { kind: "trash_hunter_seeker_installed" },
      } as unknown as Effect);
      assert.equal(opened.ok, true);
      assert.equal(state.pendingChoice?.chooser, "corp", "Hunter Seeker asks the Corp");
      return state;
    },
  });
}

const WORLDS = [
  ["gordian-blade", "corroder"],
  ["sure-gamble", "akamatsu-mem-chip"],
] as const;
const TITLES = /Gordian Blade|Corroder|Sure Gamble|Akamatsu/i;

test("Hunter Seeker: the Corp's own options do not name a facedown Runner card, and are the same whichever cards are facedown (CR 8.1.4a, 10.2.2b)", () => {
  const [a, b] = WORLDS.map((cards) =>
    snap(hunterSeeker(cards), "corp").view.pendingChoice?.options.map((o) => o.label),
  );
  assert.ok(a && a.length === 3, `three installed cards offered: ${a?.join(" | ")}`);
  assert.ok(
    a.some((label) => /Kati Jones/.test(label)),
    a.join(" | "),
  );
  assert.ok(!a.some((label) => TITLES.test(label)), a.join(" | "));
  assert.deepEqual(a, b);
});

test("Hunter Seeker: the Corp's listed moves do not name a facedown Runner card either (CR 8.1.4a, 10.2.2b)", () => {
  const [a, b] = WORLDS.map((cards) =>
    snap(hunterSeeker(cards), "corp")
      .legal.filter((entry) => entry.intent.type === "choose_option")
      .map((entry) => entry.label ?? ""),
  );
  assert.ok(a && a.length === 3, `three picks listed: ${a?.join(" | ")}`);
  assert.ok(!a.some((label) => TITLES.test(label)), a.join(" | "));
  assert.deepEqual(a, b);
});

test("Hunter Seeker: the Runner still sees its own facedown cards named, in the choice and in the Corp's log line (CR 1.21.2a)", async () => {
  const match = hunterSeeker(WORLDS[0]);
  const seen = snap(match, "runner").view.pendingChoice?.options.map((o) => o.label) ?? [];
  assert.ok(
    seen.some((label) => /Gordian Blade/.test(label)),
    seen.join(" | "),
  );
  const own = snap(match, "corp");
  const optionId = own.view.pendingChoice?.options.find((o) => !/Kati Jones/.test(o.label))?.id;
  const pick = own.legal.find((entry) => entry.intent.type === "choose_option" && entry.intent.optionId === optionId);
  assert.ok(pick, "the pick is a listed move");
  await match.submit(match.tokens.corp, "pick-runner-view", pick.intent);
  const line = snap(match, "runner").log?.at(-1)?.summary ?? "";
  assert.match(line, /Gordian Blade/);
});

test("Hunter Seeker: the Corp's log line for trashing a facedown card does not name it (CR 8.1.4a, 10.2.2b)", async () => {
  const lines: string[] = [];
  for (const cards of WORLDS) {
    const match = hunterSeeker(cards);
    const own = snap(match, "corp");
    const options = own.view.pendingChoice?.options ?? [];
    // Kati Jones is the one faceup card; the first other option is a facedown one.
    const index = options.findIndex((o) => !/Kati Jones/.test(o.label));
    assert.ok(index >= 0, `no option for a facedown card: ${options.map((o) => o.label).join(" | ")}`);
    const optionId = options[index]!.id;
    const pick = own.legal.find((entry) => entry.intent.type === "choose_option" && entry.intent.optionId === optionId);
    assert.ok(pick, "the pick is a listed move");
    await match.submit(match.tokens.corp, `pick-${index}`, pick.intent);
    lines.push(snap(match, "corp").log?.at(-1)?.summary ?? "");
  }
  assert.ok(!lines.some((line) => TITLES.test(line)), lines.join(" | "));
  assert.equal(lines[0], lines[1]);
});
