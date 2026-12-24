/**
 * A card that goes back to HQ during a run and is installed facedown again is
 * a new card to the Runner and a spectator (CR 1.12.1, 1.12.2), so the run
 * they are sent must not name it (CR 10.2.2a, 10.2.2b). Played through the
 * match host (engine fix in the pin this test lands with).
 *
 * The Runner bypasses a rezzed Himitsu-Bako with Inside Job, so the run lists
 * it as passed. The Corp returns it to HQ. The Runner steals an agenda, and
 * Poétrï Luxury Brands installs the same card facedown, still in that run.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instantiateCard, seatRefs } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";
import { engineSnapshot, engineState } from "../match/engine-ids.js";

const SEED = 42;
const ICE = "himitsu-bako-9";
const AGENDA = "hostile-takeover-9";
const EVENT = "inside-job-9";

type Match = ReturnType<typeof createMatch>;
type Wanted = (intent: Intent) => boolean;

function matchOnHq(): Match {
  const state: GameState = learnToPlaySetup(SEED);
  for (const id of [...state.corp.hand, ...state.corp.deck]) {
    state.cards[id] = instantiateCard("hedge-fund", id, state.cards[id]!.zone);
  }
  for (const id of [...state.runner.hand, ...state.runner.deck]) {
    state.cards[id] = instantiateCard("sure-gamble", id, state.cards[id]!.zone);
  }
  state.corp.credits = 40;
  state.runner.credits = 40;
  const corp = state.corp.identityId;
  state.cards[corp] = instantiateCard("poetri-luxury-brands-all-the-rage", corp, state.cards[corp]!.zone);
  state.cards[corp].faceup = true;
  state.cards[ICE] = instantiateCard("himitsu-bako", ICE, "server:hq:ice");
  state.servers.hq!.ice.push(ICE);
  state.cards[AGENDA] = instantiateCard("hostile-takeover", AGENDA, "server:hq:root");
  state.servers.hq!.root.push(AGENDA);
  state.cards[EVENT] = instantiateCard("inside-job", EVENT, "runner:grip");
  state.runner.hand.push(EVENT);
  return createMatch({ setup: () => state });
}

let stepCount = 0;

/** The seat that may takes its first listed move `wanted` accepts. */
async function step(match: Match, wanted: Wanted): Promise<boolean> {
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

const isPass: Wanted = (intent) =>
  ["keep_starting_hand", "pass_window", "continue_run"].includes(intent.type) ||
  (intent.type === "choose_option" && intent.optionId.includes("breach"));

/** Both seats pass, or fill the Corp's turn, until a listed move is `wanted`. */
async function until(match: Match, what: string, wanted: Wanted): Promise<void> {
  const fillsTurn: Wanted = (intent) =>
    !engineState(match).run && ["basic_gain_credit", "discard_to_hand_size", "choose_option"].includes(intent.type);
  for (let i = 0; i < 60; i += 1) {
    if (await step(match, wanted)) return;
    assert.ok(await step(match, (intent) => isPass(intent) || fillsTurn(intent)), `stuck before: ${what}`);
  }
  assert.fail(`never offered: ${what}`);
}

/** Whether the run sent to `role` names the ice by the ref it has now. */
function runNamesIce(match: Match, role: "corp" | "runner" | "spectator"): boolean {
  const ref = seatRefs(engineState(match), role).byId.get(ICE)!;
  const { view } = match.snapshotForRole(role) as unknown as {
    view: { run: unknown; servers: Array<{ ice: Array<{ id: string }> }> };
  };
  assert.ok(
    view.servers.some((server) => server.ice.some((ice) => ice.id === ref)),
    `${role} is shown the ice where it stands`,
  );
  return JSON.stringify(view.run).includes(`"${ref}"`);
}

test("a run does not tell the Runner or a spectator which facedown card was reinstalled (CR 1.12.2, 10.2.2a)", async () => {
  const match = matchOnHq();
  await until(match, "Inside Job on HQ", (i) => i.type === "play_event" && i.cardId === EVENT && i.serverId === "hq");
  await until(match, "rez Himitsu-Bako", (i) => i.type === "rez_ice");
  for (let i = 0; i < 20 && !engineState(match).run?.passedIceIds?.includes(ICE); i += 1) {
    assert.ok(await step(match, isPass), "the Runner passes the bypassed ice");
  }
  for (const role of ["corp", "runner", "spectator"] as const) {
    assert.ok(runNamesIce(match, role), `before it moves, ${role} is still told which ice was passed (CR 10.2.3a)`);
  }

  await until(match, "return it to HQ", (i) => i.type === "use_paid_ability" && i.cardId === ICE);
  assert.equal(engineState(match).cards[ICE]!.zone, "corp:hq");
  await until(match, "access the agenda", (i) => i.type === "access_card" && i.cardId === AGENDA);
  await until(match, "steal the agenda", (i) => i.type === "steal_agenda");
  await until(match, "choose the ice", (i) => i.type === "choose_option" && i.optionId.includes(ICE));
  await until(match, "install on HQ", (i) => i.type === "choose_option" && i.optionId.startsWith("install-dest:hq"));

  const ice = engineState(match).cards[ICE]!;
  assert.equal(ice.zone, "server:hq:ice");
  assert.equal(ice.faceup, false);
  assert.ok(engineState(match).run, "the run goes on");
  for (const role of ["runner", "spectator"] as const) {
    assert.equal(runNamesIce(match, role), false, `${role} is not told it is the ice passed before`);
  }
  for (const role of ["corp", "runner", "spectator", "log"] as const) {
    const sent = JSON.stringify(match.snapshotForRole(role));
    assert.ok(!sent.includes("earlierObjectNames"), `${role} is not sent the engine's note of it`);
  }
});
