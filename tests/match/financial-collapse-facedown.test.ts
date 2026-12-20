/**
 * Financial Collapse: "The Runner loses 2[credit] for each installed
 * resource. The Runner can trash a resource to prevent this." The Runner
 * has Kati Jones faceup and one card facedown (FX-hidden-sweep-1d).
 *
 * A facedown installed Runner card has no card type (CR 8.1.4a), so it is
 * not a resource: it is neither counted in the loss nor offered to trash.
 * The Runner loses 2 for Kati Jones alone. The Corp sees the amount, so it
 * must be the same whichever card is facedown, or the Corp would learn
 * whether a facedown card is a resource (CR 10.2.2a, 10.2.2b).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

const SEED = 42;

type Role = "corp" | "runner" | "spectator";
type Seen = {
  view: { pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null };
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent; label?: string }>;
};

const snap = (match: ReturnType<typeof createMatch>, role: Role) => match.snapshotForRole(role) as unknown as Seen;

function put(state: GameState, defId: string, id: string, zone: Parameters<typeof instantiateCard>[2]) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

/** Kati Jones faceup and `facedown` facedown in the rig; the Corp plays Financial Collapse and the Runner chooses. */
function financialCollapse(facedown: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.runner.credits = 10;
      put(state, "kati-jones", "rig-1", "runner:installed");
      state.runner.installed.push("rig-1");
      const hidden = put(state, facedown, "rig-2", "runner:installed");
      hidden.faceup = false;
      state.runner.installed.push(hidden.id);
      const source = put(state, "financial-collapse", "fc-1", "corp:play-area");
      // A played operation is placed faceup in the play area (CR 8.6.7a), so
      // every seat may read its name (CR 1.21.1).
      source.faceup = true;
      const opened = evalEffect({ state, sourceId: source.id }, {
        op: "do",
        action: { kind: "lose_2_per_resource_or_trash" },
      } as unknown as Effect);
      assert.equal(opened.ok, true);
      assert.equal(state.pendingChoice?.chooser, "runner", "Financial Collapse asks the Runner");
      return state;
    },
  });
}

// Daily Casts is a resource; Datasucker is a program.
const WORLDS = ["daily-casts", "datasucker"] as const;
const TITLES = /Daily Casts|Datasucker/i;

/** Every seat's option labels, then the Runner takes the loss; every seat's last log line and the Runner's credits after. */
async function takeTheLoss(facedown: string) {
  const match = financialCollapse(facedown);
  const labels = Object.fromEntries(
    (["corp", "runner", "spectator"] as const).map((role) => [
      role,
      (snap(match, role).view.pendingChoice?.options ?? []).map((o) => o.label),
    ]),
  ) as Record<Role, string[]>;
  const before = match.stateCopy().runner.credits;
  const own = snap(match, "runner");
  const pick = own.legal.find((entry) => entry.intent.type === "choose_option" && entry.intent.optionId === "lose");
  assert.ok(pick, `taking the loss is a listed move: ${labels.runner.join(" | ")}`);
  await match.submit(match.tokens.runner, "take-loss", pick.intent);
  const lines = Object.fromEntries(
    (["corp", "runner", "spectator"] as const).map((role) => [role, snap(match, role).log?.at(-1)?.summary ?? ""]),
  ) as Record<Role, string>;
  return { labels, lines, lost: before - match.stateCopy().runner.credits };
}

test("Financial Collapse: a facedown card is not a resource, so the Runner loses 2 for Kati Jones alone, and only Kati Jones may be trashed (CR 8.1.4a)", async () => {
  const [resource, program] = await Promise.all(WORLDS.map(takeTheLoss));
  for (const played of [resource!, program!]) {
    assert.deepEqual(played.labels.runner, ["Lose 2¢ (1 resources × 2)", "Trash Kati Jones to prevent"]);
    assert.equal(played.lost, 2);
  }
});

test("Financial Collapse: each seat's options and log line are the same whichever card is facedown, and never name it (CR 10.2.2a, 10.2.2b)", async () => {
  const [resource, program] = await Promise.all(WORLDS.map(takeTheLoss));
  for (const role of ["corp", "runner", "spectator"] as const) {
    assert.deepEqual(resource!.labels[role], program!.labels[role], `${role}'s options`);
    assert.equal(resource!.lines[role], program!.lines[role], `${role}'s log line`);
    for (const played of [resource!, program!]) {
      assert.ok(!played.labels[role].some((label) => TITLES.test(label)), played.labels[role].join(" | "));
      assert.ok(!TITLES.test(played.lines[role]), played.lines[role]);
    }
  }
  // What each seat is shown, as the PR names it: the faceup operation is
  // named to everyone (CR 8.6.7a, 1.21.1), the facedown card to no one.
  for (const role of ["corp", "runner", "spectator"] as const) {
    assert.equal(resource!.lines[role], "Runner: Financial Collapse: Lose 2¢ (1 resources × 2)", `${role}'s log line`);
  }
});
