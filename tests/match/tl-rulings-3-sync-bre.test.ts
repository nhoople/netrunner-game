/**
 * SYNC BRE on HQ with an upgrade in its root, played through the match host
 * (engine fix in the pin this test lands with).
 *
 * SYNC BRE: "[subroutine] Trace[2]. If successful, whenever the Runner
 * breaches a server for the remainder of this run, they access 1 fewer card."
 * No CR rule says how that works; the verified ruling of 2024-05-03 does: one
 * access comes off the whole breach, root cards included (CR 7.4.1a), and the
 * Runner chooses which card they miss. The host lists both candidates to the
 * Runner, and after either access the breach is over.
 *
 * The engine also keeps notes in the run on what the breach has still to do.
 * They could tell a seat which card entered or left a root, or what became of
 * a hidden card, so no seat is sent them (CR 10.2.2a, 10.2.2b).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instantiateCard } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";
import { engineSnapshot, engineState } from "./engine-ids.js";

const SEED = 42;
const GRID = "grid-9";
const ICE = "sync-bre-9";
/** The two that name cards are empty in this run, so the test fills them in. */
const CARD_NOTES = ["prunedAccessCandidateIds", "pendingRootEntryIds"];
const ENGINE_NOTES = [...CARD_NOTES, "cardsEnteredRootSinceCheckpoint", "accessTotalLeft", "reducedZoneAccessesLeft"];

type Match = ReturnType<typeof createMatch>;

/** HQ holds only Hedge Fund, with SanSan City Grid in its root behind a facedown SYNC BRE. */
function matchOnHq(): Match {
  const state: GameState = learnToPlaySetup(SEED);
  for (const id of [...state.corp.hand, ...state.corp.deck]) {
    state.cards[id] = instantiateCard("hedge-fund", id, state.cards[id]!.zone);
  }
  state.corp.credits = 20;
  state.runner.credits = 20;
  state.cards[ICE] = instantiateCard("sync-bre", ICE, "server:hq:ice");
  state.servers.hq!.ice.push(ICE);
  state.cards[GRID] = instantiateCard("sansan-city-grid", GRID, "server:hq:root");
  state.servers.hq!.root.push(GRID);
  return createMatch({ setup: () => state });
}

let stepCount = 0;

/** The seat that may takes its first listed move `wanted` accepts. */
async function step(match: Match, wanted: (intent: Intent) => boolean): Promise<boolean> {
  for (const seat of ["runner", "corp"] as const) {
    const item = engineSnapshot(match, seat).legal.find((entry) => wanted(entry.intent));
    if (item) {
      stepCount += 1;
      await match.submit(match.tokens[seat], `step-${stepCount}`, item.intent);
      return true;
    }
  }
  return false;
}

/** The first move listed of these types, in this order. */
async function advance(match: Match, types: readonly string[]): Promise<void> {
  for (const type of types) {
    if (await step(match, (intent) => intent.type === type)) return;
  }
  const listed = (["runner", "corp"] as const).flatMap((s) => engineSnapshot(match, s).legal.map((e) => e.intent.type));
  assert.fail(`stuck; listed: ${[...new Set(listed)].join(", ")}`);
}

/** The cards the Runner's listed moves may access now. */
function offers(match: Match): string[] {
  return engineSnapshot(match, "runner")
    .legal.flatMap(({ intent }) => (intent.type === "access_card" ? [intent.cardId] : []))
    .sort();
}

/** Neither seat, nor a spectator, is sent an engine note about the breach. */
function assertNoNotes(match: Match): void {
  for (const role of ["corp", "runner", "spectator"] as const) {
    const sent = JSON.stringify(match.snapshotForRole(role));
    for (const note of ENGINE_NOTES) assert.ok(!sent.includes(`"${note}"`), `${role} is sent ${note}`);
  }
  const run = engineState(match).run as unknown as Record<string, unknown>;
  for (const note of ENGINE_NOTES) assert.ok(note in run, `the run holds ${note}`);
}

/** The Runner runs HQ, SYNC BRE is rezzed and its subroutines resolve, up to the first access. */
async function breachHq(): Promise<Match> {
  const match = matchOnHq();
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  const isRun = (intent: Intent) => intent.type === "basic_run" && intent.serverId === "hq";
  for (let i = 0; i < 40 && !(await step(match, isRun)); i += 1) {
    await advance(match, ["basic_gain_credit", "discard_to_hand_size", "choose_option", "pass_window"]);
  }
  for (let i = 0; i < 60 && offers(match).length === 0; i += 1) {
    await advance(match, ["rez_ice", "choose_option", "continue_run", "pass_window"]);
  }
  assert.equal(engineState(match).cards[ICE]!.rezzed, true);
  return match;
}

for (const [what, wanted] of [
  ["the upgrade in its root, and misses the card in HQ", (id: string) => id === GRID],
  ["a card in HQ, and misses the upgrade in its root", (id: string) => id !== GRID],
] as const) {
  test(`SYNC BRE: the Runner accesses ${what} (ruling 3; CR 7.4.1a)`, async () => {
    const match = await breachHq();
    assert.equal(offers(match).length, 2, "one card in HQ and the upgrade are offered");
    assert.ok(await step(match, (intent) => intent.type === "access_card" && wanted(intent.cardId)));
    assert.ok(await step(match, (intent) => intent.type === "finish_access"));
    assert.deepEqual(offers(match), [], "the breach's one access is used");
    for (let i = 0; i < 20 && engineState(match).run; i += 1) {
      await advance(match, ["finish_breach", "continue_run", "pass_window"]);
      assert.deepEqual(offers(match), []);
    }
    assert.equal(engineState(match).run, null);
  });
}

test("no seat is sent the engine's notes on what the breach has still to do (CR 10.2.2a, 10.2.2b)", async () => {
  const match = await breachHq();
  const run = engineState(match).run as unknown as Record<string, unknown>;
  for (const note of CARD_NOTES) run[note] = [GRID];
  assertNoNotes(match);
});
