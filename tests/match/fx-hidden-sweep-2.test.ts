/**
 * FX-hidden-sweep-2, as each seat and a spectator see it through the match
 * host (engine fix in the pin this test lands with).
 *
 * 1. A search of a hidden zone (CR 8.7.2, 8.7.2e, 10.2.2a, 10.2.2b).
 *    Gaslight: "search R&D for an operation and reveal it. (Shuffle R&D
 *    after searching it.) Add that operation to HQ." The Corp may fail to
 *    find (CR 8.7.2e), so the choice opens whatever R&D holds. The Runner
 *    and a spectator must be shown the same thing whether R&D holds an
 *    operation or not. Before the fix the engine took the first operation
 *    at once, so whether a choice opened told the Runner what R&D held.
 *
 * 2. A rezzed ice's strength (CR 10.2.3a). Wraparound: "While there are no
 *    installed fracter programs, this ice gets +7 strength." A rezzed ice
 *    and the board its text reads are open, so every seat and a spectator
 *    are shown its current strength, 7, not its printed 0.
 *
 * 3. Shattered Remains and Biased Reporting with a facedown card in the
 *    rig. A facedown installed Runner card has no characteristics (CR
 *    8.1.4a), so it is never hardware. Shattered Remains: "If you pay
 *    1[credit] when the Runner accesses Shattered Remains, trash 1 piece of
 *    hardware for each advancement token on Shattered Remains." Biased
 *    Reporting: "Choose resource, hardware, or program. The Runner may trash
 *    any of their installed cards of the chosen type and gain 1[credit] for
 *    each card trashed this way. Gain 2[credit] for each card of the chosen
 *    type that is still installed." The Corp and a spectator must be shown
 *    the same choices, log lines and credits whether the facedown card
 *    hides a piece of hardware or an event (CR 10.2.2a).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect, GameState, Intent, ZoneId } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";
import { inEngineIds } from "./engine-ids.js";

const SEED = 42;

type Role = "corp" | "runner" | "spectator";
type Match = ReturnType<typeof createMatch>;
type Slot = { id: string; strength?: number };
type Seen = {
  view: {
    pendingChoice?: {
      chooser: string;
      prompt?: string;
      options: Array<{ id: string; label: string }>;
    } | null;
    servers?: Array<{ id: string; ice: Slot[] }>;
  };
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: Intent }>;
};

const ROLES: readonly Role[] = ["corp", "runner", "spectator"];

const snap = (match: Match, role: Role) => match.snapshotForRole(role) as unknown as Seen;

/** What a seat is shown of the open choice: who chooses, the prompt and the option labels. */
function choiceShown(match: Match, role: Role) {
  const choice = snap(match, role).view.pendingChoice;
  if (!choice) return null;
  return { chooser: choice.chooser, prompt: choice.prompt, labels: choice.options.map((o) => o.label) };
}

function put(state: GameState, defId: string, id: string, zone: ZoneId) {
  state.cards[id] = instantiateCard(defId, id, zone);
  return state.cards[id]!;
}

function open(state: GameState, sourceId: string, action: Record<string, unknown>) {
  const opened = evalEffect({ state, sourceId }, { op: "do", action } as unknown as Effect);
  assert.equal(opened.ok, true);
}

/** Pick the chooser's option whose label matches `want` (it must exist), or its first when `want` is null. */
async function pick(match: Match, want: RegExp | null, step: number) {
  const chooser = snap(match, "corp").view.pendingChoice?.chooser as "corp" | "runner";
  const own = snap(match, chooser);
  const options = own.view.pendingChoice?.options ?? [];
  const index = want ? options.findIndex((o) => want.test(o.label)) : 0;
  assert.ok(index >= 0, `an option matches ${want}: ${options.map((o) => o.label).join(" | ")}`);
  const optionId = options[index]!.id;
  const entry = own.legal.find((e) => e.intent.type === "choose_option" && e.intent.optionId === optionId);
  assert.ok(entry, `the pick is a listed move: ${options.map((o) => o.label).join(" | ")}`);
  await match.submit(match.tokens[chooser], `pick-${step}`, entry.intent);
}

// --- 1. A search of R&D -----------------------------------------------------

/** The Corp's R&D: every card Ice Wall, or (`withOperation`) the top one Hedge Fund. */
function gaslight(withOperation: boolean) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.corp.deck.forEach((id, index) => {
        const defId = withOperation && index === 0 ? "hedge-fund" : "ice-wall";
        state.cards[id] = instantiateCard(defId, id, "corp:rd");
      });
      put(state, "gaslight", "gaslight-1", "corp:play-area");
      open(state, "gaslight-1", { kind: "search_rd_type_to_hq", cardType: "operation" });
      return state;
    },
  });
}

test("Gaslight's search opens a Corp choice whether or not R&D holds an operation (CR 8.7.2e)", () => {
  for (const withOperation of [true, false]) {
    const shown = choiceShown(gaslight(withOperation), "corp");
    assert.equal(shown?.chooser, "corp", `a Corp choice is open (R&D ${withOperation ? "holds" : "has no"} operation)`);
  }
});

test("the Runner and a spectator are shown the same Gaslight search whether R&D holds an operation or not (CR 10.2.2a, 10.2.2b)", () => {
  const found = gaslight(true);
  const none = gaslight(false);
  for (const role of ["runner", "spectator"] as const) {
    assert.ok(choiceShown(found, role), `${role} is shown the open choice`);
    assert.deepEqual(choiceShown(found, role), choiceShown(none, role), role);
  }
});

test("after the Corp fails to find, the Runner and a spectator read the same log whether R&D held an operation or not (CR 8.7.2e, 10.2.2b)", async () => {
  const found = gaslight(true);
  const none = gaslight(false);
  await pick(found, /^none$/i, 1);
  await pick(none, /^none$/i, 1);
  for (const role of ["runner", "spectator"] as const) {
    const log = (match: Match) => (snap(match, role).log ?? []).map((entry) => entry.summary);
    assert.ok(log(found).length > 0, `${role} reads a log`);
    assert.deepEqual(log(found), log(none), role);
  }
});

// --- 2. A rezzed ice's current strength ------------------------------------

test("every seat and a spectator are shown a rezzed Wraparound's current strength, 7, with no fracter installed (CR 10.2.3a)", () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const wrap = put(state, "wraparound", "wrap-1", "server:hq:ice");
      wrap.rezzed = true;
      wrap.faceup = true;
      state.servers.hq.ice.unshift(wrap.id);
      return state;
    },
  });
  for (const role of ROLES) {
    const slot = inEngineIds(match, role, snap(match, role))
      .view.servers?.find((server) => server.id === "hq")
      ?.ice.find((ice) => ice.id === "wrap-1");
    assert.equal(slot?.strength, 7, role);
  }
});

// --- 3. Shattered Remains and Biased Reporting with a facedown rig card ----

/** Akamatsu Mem Chip faceup, then `facedown` facedown, in the rig. */
function rig(state: GameState, facedown: string) {
  put(state, "akamatsu-mem-chip", "rig-1", "runner:installed").faceup = true;
  put(state, facedown, "rig-2", "runner:installed").faceup = false;
  state.runner.installed.push("rig-1", "rig-2");
}

/** Pick through every open choice; return what the Corp and a spectator were shown, and the Corp's credits. */
async function playOut(match: Match, picks: Array<RegExp | null>) {
  const seen: unknown[] = [];
  for (let step = 0; snap(match, "corp").view.pendingChoice && step < 6; step++) {
    seen.push({ corp: choiceShown(match, "corp"), spectator: choiceShown(match, "spectator") });
    await pick(match, picks[step] ?? null, step);
  }
  assert.equal(snap(match, "corp").view.pendingChoice ?? null, null, "every choice resolved");
  const state = match.stateCopy();
  return {
    seen,
    corpLog: (snap(match, "corp").log ?? []).map((entry) => entry.summary),
    spectatorLog: (snap(match, "spectator").log ?? []).map((entry) => entry.summary),
    corpCredits: state.corp.credits,
    rig: state.runner.installed,
  };
}

// Clone Chip is hardware; Sure Gamble is an event.
const WORLDS = ["clone-chip", "sure-gamble"] as const;

function shatteredRemains(facedown: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      rig(state, facedown);
      const sr = put(state, "shattered-remains", "sr-1", "server:hq:root");
      sr.advancementCounters = 2;
      state.servers.hq.root.push(sr.id);
      state.corp.credits = 5;
      open(state, "sr-1", { kind: "shattered_remains_access" });
      return state;
    },
  });
}

test("Shattered Remains trashes the faceup hardware and never the facedown card (CR 8.1.4a)", async () => {
  for (const facedown of WORLDS) {
    const out = await playOut(shatteredRemains(facedown), [/^Pay/]);
    assert.deepEqual(out.rig, ["rig-2"], facedown);
  }
});

test("the Corp and a spectator are shown the same Shattered Remains whether the facedown card is hardware or an event (CR 10.2.2a)", async () => {
  const [hardware, event] = await Promise.all(WORLDS.map((w) => playOut(shatteredRemains(w), [/^Pay/])));
  assert.deepEqual(hardware!.seen, event!.seen);
  assert.deepEqual(hardware!.corpLog, event!.corpLog);
  assert.deepEqual(hardware!.spectatorLog, event!.spectatorLog);
  assert.equal(hardware!.corpCredits, event!.corpCredits);
});

function biasedReporting(facedown: string) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      rig(state, facedown);
      put(state, "biased-reporting", "br-1", "corp:play-area");
      open(state, "br-1", { kind: "choose_type" });
      return state;
    },
  });
}

// The Corp names hardware; the Runner trashes nothing.
const BIASED_PICKS = [/hardware/i, /done|none|decline|no card|trash nothing/i, /done|none|decline/i];

test("Biased Reporting counts only the faceup hardware: the Corp gains 2 credits (CR 8.1.4a)", async () => {
  for (const facedown of WORLDS) {
    const before = createMatch({ setup: () => learnToPlaySetup(SEED) }).stateCopy().corp.credits;
    const out = await playOut(biasedReporting(facedown), BIASED_PICKS);
    assert.equal(out.corpCredits, before + 2, facedown);
    assert.deepEqual(out.rig, ["rig-1", "rig-2"], facedown);
  }
});

test("the Corp and a spectator are shown the same Biased Reporting whether the facedown card is hardware or an event (CR 10.2.2a)", async () => {
  const [hardware, event] = await Promise.all(WORLDS.map((w) => playOut(biasedReporting(w), BIASED_PICKS)));
  assert.deepEqual(hardware!.seen, event!.seen);
  assert.deepEqual(hardware!.corpLog, event!.corpLog);
  assert.deepEqual(hardware!.spectatorLog, event!.spectatorLog);
  assert.equal(hardware!.corpCredits, event!.corpCredits);
});
