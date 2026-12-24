/**
 * What the Runner and a spectator are sent does not depend on what a facedown
 * card is (CR 10.2.2a, 10.2.2b). Each test plays the same moves through the
 * match host in matches that differ only in one facedown card, and compares
 * every snapshot on the way (engine fixes in the pin these tests land with).
 *
 * - An unrezzed upgrade's ability is not active (CR 1.8.3a, 9.1.7), so an
 *   agenda beside a facedown Red Herrings costs nothing more to steal.
 * - Awakening Center hosts only bioroid ice (CR 8.8.2), so the number of ice
 *   Tenma Line can swap would tell whether a facedown one is a bioroid.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instantiateCard } from "netrunner-engine";
import type { GameState, Intent, ServerId } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";
import { engineSnapshot, engineState } from "../match/engine-ids.js";

const SEED = 42;
const AGENDA = "agenda-9";
const BESIDE = "beside-9";
const TENMA = "tenma-9";
const CENTER = "center-9";
const HOSTED = "hosted-9";
const LOOSE = "loose-9";

type Match = ReturnType<typeof createMatch>;
type Wanted = (intent: Intent) => boolean;

/** A match whose other cards are plain events and operations. */
function plainMatch(deal: (state: GameState) => void): Match {
  const state: GameState = learnToPlaySetup(SEED);
  for (const id of [...state.corp.hand, ...state.corp.deck]) {
    state.cards[id] = instantiateCard("hedge-fund", id, state.cards[id]!.zone);
  }
  for (const id of [...state.runner.hand, ...state.runner.deck]) {
    state.cards[id] = instantiateCard("sure-gamble", id, state.cards[id]!.zone);
  }
  state.corp.credits = 40;
  state.runner.credits = 40;
  deal(state);
  return createMatch({ setup: () => state });
}

/** Put a card in the root of a central server, or protecting it. */
function place(state: GameState, id: string, title: string, server: ServerId, where: "root" | "ice"): void {
  state.cards[id] = instantiateCard(title, id, `server:${server}:${where}`);
  state.servers[server]![where].push(id);
}

/** What the Runner and a spectator are sent, one entry for each move. */
type Seen = string[];

function look(match: Match, seen: Seen): void {
  for (const role of ["runner", "spectator"] as const) {
    seen.push(`${role} ${JSON.stringify(engineSnapshot(match, role))}`);
  }
}

async function step(match: Match, seen: Seen, wanted: Wanted): Promise<boolean> {
  for (const seat of ["runner", "corp"] as const) {
    const item = engineSnapshot(match, seat).legal.find((entry) => wanted(entry.intent));
    if (item) {
      await match.submit(match.tokens[seat], `step-${seen.length}`, item.intent);
      look(match, seen);
      return true;
    }
  }
  return false;
}

/** Both seats pass, or fill a turn, until a listed move is `wanted`. */
async function until(match: Match, seen: Seen, what: string, wanted: Wanted): Promise<void> {
  const passes: Wanted = (intent) =>
    ["keep_starting_hand", "pass_window", "continue_run"].includes(intent.type) ||
    (intent.type === "choose_option" && intent.optionId.includes("breach")) ||
    (!engineState(match).run && ["basic_gain_credit", "discard_to_hand_size", "choose_option"].includes(intent.type));
  for (let i = 0; i < 60; i += 1) {
    if (await step(match, seen, wanted)) return;
    assert.ok(await step(match, seen, passes), `stuck before: ${what}`);
  }
  assert.fail(`never offered: ${what}`);
}

/** Every snapshot of `one` equals that of `other`, move by move. */
function assertSame(one: Seen, other: Seen, what: string): void {
  assert.equal(one.length, other.length, `${what}: the same number of moves`);
  one.forEach((sent, i) => assert.equal(sent, other[i], `${what}: snapshot ${i + 1}`));
}

async function stealBeside(title: string): Promise<Seen> {
  const match = plainMatch((state) => {
    place(state, AGENDA, "hostile-takeover", "hq", "root");
    place(state, BESIDE, title, "hq", "root");
  });
  const seen: Seen = [];
  look(match, seen);
  await until(match, seen, "run on HQ", (i) => i.type === "basic_run" && i.serverId === "hq");
  await until(match, seen, "access the agenda", (i) => i.type === "access_card" && i.cardId === AGENDA);
  const credits = engineState(match).runner.credits;
  await until(match, seen, "steal the agenda", (i) => i.type === "steal_agenda");
  assert.equal(engineState(match).cards[AGENDA]!.zone, "runner:score");
  assert.equal(engineState(match).runner.credits, credits, `${title}: the steal costs no credits`);
  return seen;
}

test("a facedown Red Herrings does not change what a steal costs, or show itself (CR 1.8.3a, 10.2.2a)", async () => {
  const plain = await stealBeside("hokusai-grid");
  assertSame(await stealBeside("red-herrings"), plain, "Red Herrings");
});

async function swapWith(title: string): Promise<Seen> {
  const match = plainMatch((state) => {
    place(state, TENMA, "tenma-line", "archives", "root");
    place(state, CENTER, "awakening-center", "hq", "root");
    for (const id of [TENMA, CENTER]) Object.assign(state.cards[id]!, { rezzed: true, faceup: true });
    state.cards[HOSTED] = instantiateCard("eli-1-0", HOSTED, `hosted:${CENTER}`);
    Object.assign(state.cards[HOSTED], { hostId: CENTER, installedOnHost: true });
    state.cards[CENTER]!.hostedCardIds = [HOSTED];
    place(state, LOOSE, title, "rd", "ice");
  });
  const seen: Seen = [];
  look(match, seen);
  await until(match, seen, "use Tenma Line", (i) => i.type === "use_paid_ability" && i.cardId === TENMA);
  assert.equal(engineState(match).pendingChoice?.chooser, "corp", `${title}: the Corp is asked`);
  return seen;
}

test("Tenma Line does not tell whether a facedown ice is a bioroid (CR 8.8.2, 10.2.2a)", async () => {
  const bioroid = await swapWith("eli-1-0");
  assertSame(await swapWith("ice-wall"), bioroid, "Ice Wall for Eli 1.0");
});
