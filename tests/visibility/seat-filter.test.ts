/**
 * CR audit area 4 (Visibility): the seats' and the spectator's snapshots are
 * built from the engine's one seat filter (`getPublicView`, `hiddenCards`,
 * `redactSecretIds`), not from a rule of the game's own (CR 1.21, 10.2).
 * Each test name says what a seat may or may not see and cites the rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HQ_RANDOM_CANDIDATE, instantiateCard } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch, describeIntent } from "../../src/match/match.js";
import { engineSnapshot } from "../match/engine-ids.js";
import { answerBreachQuestion } from "../match/breach-question.js";

const SEED = 42;
const SERVER = "remote-9";

type Match = ReturnType<typeof createMatch>;
type ServerRow = {
  id: string;
  root: Array<{ id: string; title?: string | null; hostedCards?: Array<{ id: string; title: string | null }> }>;
};

/** The match's own board, for setting up a position. */
function board(match: Match): GameState {
  return (match as unknown as { state: GameState }).state;
}

/** Learn to play, with a facedown PAD Campaign in a remote hosting a facedown Ash 2X3ZB9CY. */
function matchWithHostedCard(): Match {
  const state: GameState = learnToPlaySetup(SEED);
  const pad = instantiateCard("pad-campaign", "pad-9", `server:${SERVER}:root` as never);
  pad.rezzed = false;
  pad.faceup = false;
  pad.hostedCardIds = ["ash-9"];
  const ash = instantiateCard("ash-2x3zb9cy", "ash-9", "hosted:pad-9" as never);
  ash.rezzed = false;
  ash.faceup = false;
  ash.hostId = "pad-9";
  state.cards["pad-9"] = pad;
  state.cards["ash-9"] = ash;
  (state.servers as Record<string, unknown>)[SERVER] = { id: SERVER, kind: "remote", root: ["pad-9"], ice: [] };
  return createMatch({ setup: () => state });
}

/** Keep both hands, then have the Corp take credits until the Runner's turn. */
async function toRunnerTurn(match: Match): Promise<void> {
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  for (let i = 0; i < 20; i += 1) {
    const corp = engineSnapshot(match, "corp");
    if (String((corp.view as { timingKey: string }).timingKey).startsWith("runner.")) return;
    const choice =
      corp.legal.find((item) => item.intent.type === "basic_gain_credit") ??
      corp.legal.find((item) => item.intent.type === "pass_window" || item.intent.type === "discard_to_hand_size") ??
      corp.legal[0];
    assert.ok(choice);
    await match.submit(match.tokens.corp, `corp-${i}`, choice.intent);
  }
  assert.fail("the Runner's turn did not start");
}

let stepCount = 0;

/** The seat that may act takes the first legal intent `wanted` accepts. */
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

/** HQ holds only PAD Campaigns, which the Runner may trash, so each access waits for them. */
function padsInHq(match: Match, ids: string[]): void {
  const state = board(match);
  for (const id of ids) state.cards[id] = instantiateCard("pad-campaign", id, "corp:hq" as never);
  state.corp.hand = [...ids];
}

/** Run `serverId` and pass until the Runner may access a card. */
async function runToAccess(match: Match, serverId: string): Promise<void> {
  await toRunnerTurn(match);
  const isRun = (intent: Intent) => intent.type === "basic_run" && intent.serverId === serverId;
  for (let i = 0; i < 10; i += 1) {
    if (engineSnapshot(match, "runner").legal.some((entry) => isRun(entry.intent))) break;
    assert.ok(await step(match, (intent) => intent.type === "pass_window"), "stuck before the run");
  }
  assert.ok(await step(match, isRun));
  for (let i = 0; i < 30; i += 1) {
    await answerBreachQuestion(match);
    if (engineSnapshot(match, "runner").legal.some((entry) => entry.intent.type === "access_card")) return;
    assert.ok(await step(match, (intent) => ["continue_run", "pass_window"].includes(intent.type)), "stuck");
  }
  assert.fail("no access");
}

test("the spectator's snapshot holds no id of the HQ card the Runner is accessing, and the Runner's does (CR 7.1.2, 10.2.2a)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  await runToAccess(match, "hq");
  padsInHq(match, ["pad-a"]);
  assert.ok(await step(match, (intent) => intent.type === "access_card" && intent.cardId === HQ_RANDOM_CANDIDATE));
  const accessing = board(match).run?.accessingCardId;
  assert.ok(accessing, "a card is being accessed");
  const title = board(match).cards[accessing]!.title;
  const spectator = JSON.stringify(engineSnapshot(match, "spectator"));
  assert.equal(spectator.includes(accessing), false);
  assert.equal(JSON.stringify(engineSnapshot(match, "spectator").view).includes(title), false);
  const runner = engineSnapshot(match, "runner");
  assert.equal((runner.view as { run?: { accessingCardId?: string } }).run?.accessingCardId, accessing);
  assert.equal(runner.glossary[accessing]?.title, title);
});

test("the Runner still sees an HQ card they accessed while they access the next one in the breach (CR 7.3.1a)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  await toRunnerTurn(match);
  padsInHq(match, ["pad-a", "pad-b"]);
  // Legwork: "Run HQ. If successful, access 2 additional cards when you breach HQ."
  const state = board(match);
  state.cards["lw-1"] = instantiateCard("legwork", "lw-1", "runner:grip" as never);
  state.runner.hand.push("lw-1");
  state.runner.credits = 10;
  assert.ok(await step(match, (intent) => intent.type === "play_event" && intent.cardId === "lw-1"));
  for (let i = 0; i < 30; i += 1) {
    await answerBreachQuestion(match);
    if (engineSnapshot(match, "runner").legal.some((entry) => entry.intent.type === "access_card")) break;
    assert.ok(await step(match, (intent) => ["continue_run", "pass_window"].includes(intent.type)), "stuck");
  }
  assert.ok(await step(match, (intent) => intent.type === "access_card" && intent.cardId === HQ_RANDOM_CANDIDATE));
  const first = board(match).run!.accessingCardId!;
  assert.ok(await step(match, (intent) => intent.type === "finish_access"));
  assert.ok(board(match).corp.hand.includes(first), "the first card is still in HQ");
  const runner = engineSnapshot(match, "runner");
  assert.equal(runner.glossary[first]?.title, board(match).cards[first]!.title);
  assert.ok(((runner.view as { run?: { accessedCardIds?: string[] } }).run?.accessedCardIds ?? []).includes(first));
  assert.equal(engineSnapshot(match, "spectator").glossary[first], undefined);
});

test("the Corp's snapshot carries the Runner's grip while a card says it is revealed (Harishchandra Ent.; CR 1.21.3, 10.2.3b)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  await toRunnerTurn(match);
  const state = board(match);
  (state.cards[state.corp.identityId] as { revealGripWhileRunnerTagged?: boolean }).revealGripWhileRunnerTagged = true;
  state.runner.tags = 1;
  const grip = [...state.runner.hand];
  assert.ok(grip.length > 0);
  const corp = engineSnapshot(match, "corp");
  assert.deepEqual((corp.view as { opponent: { revealedHand?: string[] } }).opponent.revealedHand, grip);
  for (const id of grip) assert.equal(corp.glossary[id]?.title, state.cards[id]!.title);
  state.runner.tags = 0;
  const hidden = JSON.stringify(engineSnapshot(match, "corp"));
  for (const id of grip) assert.equal(hidden.includes(id), false);
});

test("the Runner sees a facedown hosted card they are accessing, and the spectator does not (CR 7.1.2, 7.3.1a)", async () => {
  const match = matchWithHostedCard();
  await runToAccess(match, SERVER);
  // No played path accesses a card hosted on a facedown root card yet, so
  // the access is set on the board (the engine's own fields, as an access
  // writes them).
  const run = board(match).run!;
  run.accessingCardId = "ash-9";
  run.accessedCardIds = [...run.accessedCardIds, "ash-9"];
  run.accessedCardZones = [...(run.accessedCardZones ?? []), { cardId: "ash-9", zone: "hosted:pad-9" as never }];
  const hosted = (role: "runner" | "spectator" | "corp") => {
    const view = engineSnapshot(match, role).view as { servers: ServerRow[] };
    const server = view.servers.find((row) => row.id === SERVER);
    return server?.root.find((card) => card.id === "pad-9")?.hostedCards?.[0]?.title ?? null;
  };
  assert.equal(hosted("runner"), "Ash 2X3ZB9CY");
  assert.equal(hosted("corp"), "Ash 2X3ZB9CY");
  assert.equal(hosted("spectator"), null);
  assert.equal(JSON.stringify(engineSnapshot(match, "spectator")).includes("Ash 2X3ZB9CY"), false);
});

test("the other seat's log line for a pick names the option it may see, though the choice is gone after the pick (CR 10.2.3a)", () => {
  const offeredOn: GameState = learnToPlaySetup(SEED);
  const ice = offeredOn.corp.identityId;
  offeredOn.pendingChoice = {
    sourceId: ice,
    chooser: "runner",
    options: [
      {
        id: "pay",
        label: "Pay 1 credit",
        effect: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
      },
      {
        id: "decline",
        label: "Decline",
        effect: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
      },
    ],
  };
  const after = structuredClone(offeredOn);
  after.pendingChoice = null;
  const intent: Intent = { type: "choose_option", optionId: "pay" };
  assert.match(describeIntent(after, intent, "spectator", offeredOn), /Pay 1 credit$/);
  assert.match(describeIntent(after, intent, "corp", offeredOn), /Pay 1 credit$/);
});

test("the other seat's log line for a pick names its own facedown card, which the spectator's does not (CR 1.21.2a, 10.2.3b)", () => {
  const offeredOn: GameState = learnToPlaySetup(SEED);
  const pad = instantiateCard("pad-campaign", "pad-9", `server:${SERVER}:root` as never);
  pad.rezzed = false;
  pad.faceup = false;
  offeredOn.cards["pad-9"] = pad;
  (offeredOn.servers as Record<string, unknown>)[SERVER] = { id: SERVER, kind: "remote", root: ["pad-9"], ice: [] };
  offeredOn.pendingChoice = {
    sourceId: offeredOn.runner.identityId,
    chooser: "runner",
    options: [
      {
        id: "pick:pad-9",
        label: "Choose PAD Campaign",
        effect: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
      },
      {
        id: "decline",
        label: "Decline",
        effect: { op: "do", action: { kind: "gain_credits", side: "runner", amount: 0 } },
      },
    ],
  };
  const after = structuredClone(offeredOn);
  after.pendingChoice = null;
  const intent: Intent = { type: "choose_option", optionId: "pick:pad-9" };
  assert.match(describeIntent(after, intent, "corp", offeredOn), /Choose PAD Campaign$/);
  assert.doesNotMatch(describeIntent(after, intent, "spectator", offeredOn), /PAD Campaign/);
});

test("an install's note that it replaces the card in a root is left out for a reader who cannot see the cards' types (CR 8.5.6a, 10.2.2a)", () => {
  const state: GameState = learnToPlaySetup(SEED);
  const there = instantiateCard("pad-campaign", "pad-9", `server:${SERVER}:root` as never);
  there.rezzed = false;
  there.faceup = false;
  state.cards["pad-9"] = there;
  (state.servers as Record<string, unknown>)[SERVER] = { id: SERVER, kind: "remote", root: ["pad-9"], ice: [] };
  const incoming = instantiateCard("adonis-campaign", "adonis-9", "corp:hq");
  state.cards["adonis-9"] = incoming;
  state.corp.hand.push("adonis-9");
  const intent: Intent = {
    type: "basic_install",
    cardId: "adonis-9",
    destination: { kind: "remote_root", serverId: SERVER },
  } as Intent;
  // The Corp sees both cards are assets, so the one there is replaced.
  assert.match(describeIntent(state, intent, "corp"), /trashing the card it replaces/);
  // The Runner and a spectator see neither type, so the line says nothing of it.
  assert.doesNotMatch(describeIntent(state, intent, "runner"), /trashing/);
  assert.doesNotMatch(describeIntent(state, intent, "spectator"), /trashing/);
});
