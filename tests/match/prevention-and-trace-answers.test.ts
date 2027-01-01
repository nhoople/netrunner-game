/**
 * A prevention question and a trace are answered by the player each asks
 * (CR 9.2.9c, 10.8.6c-e). That seat, and only that seat, is offered every
 * answer, the decline included, under a label a player can read, and the
 * host never answers for it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent, dealDamage, instantiateCard, startTrace } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import { createMatch, describeIntent, settleEmptyWindows } from "../../src/match/match.js";
import { learnToPlaySetup } from "../../src/setup/decks.js";

/** Both hands kept, the Corp about to act, with these cards in play and 9 credits each. */
function atCorpAction(rig: string[], root: string[] = []): GameState {
  let state = learnToPlaySetup(42);
  const step = (intent: Intent) => {
    const applied = applyIntent(state, intent);
    assert.ok(applied.ok, applied.ok ? "" : applied.error);
    state = applied.state;
  };
  step({ type: "keep_starting_hand" });
  step({ type: "keep_starting_hand" });
  for (let n = 0; n < 8 && state.timingKey !== "corp.takeAction"; n += 1) step({ type: "pass_window" });
  assert.equal(state.timingKey, "corp.takeAction");
  state.corp.credits = 9;
  state.runner.credits = 9;
  for (const defId of rig) {
    state.cards[`rig-${defId}`] = instantiateCard(defId, `rig-${defId}`, "runner:installed");
    state.runner.installed.push(`rig-${defId}`);
  }
  for (const defId of root) {
    const card = instantiateCard(defId, `root-${defId}`, "server:hq:root");
    card.rezzed = true;
    card.faceup = true;
    state.cards[card.id] = card;
    state.servers.hq!.root.push(card.id);
  }
  return state;
}

const matchOf = (state: GameState) => createMatch({ setup: () => state });
type Match = ReturnType<typeof matchOf>;
const labels = (match: Match, seat: "corp" | "runner") =>
  (match.snapshotForRole(seat).legal ?? []).map((entry) => entry.label);

const viewOf = (match: Match) =>
  match.snapshotForRole("corp").view as Pick<GameState, "pendingDamage" | "trace"> & {
    opponent: { handCount: number };
  };

let sent = 0;
async function take(match: Match, seat: "corp" | "runner", label: string): Promise<void> {
  const entry = (match.snapshotForRole(seat).legal ?? []).find((item) => item.label === label);
  assert.ok(entry, `${seat} is offered "${label}": ${labels(match, seat).join(" | ")}`);
  await match.submit(match.tokens[seat], `answer-${(sent += 1)}`, entry.intent);
}

test("the Runner may use Feedback Filter or decline, and declining takes the damage (CR 9.2.9c, 9.12.3e)", async () => {
  const state = atCorpAction(["feedback-filter"]);
  const grip = state.runner.hand.length;
  assert.equal(dealDamage(state, "net", 1, state.corp.identityId), "pending");
  const match = matchOf(state);
  assert.ok(viewOf(match).pendingDamage, "the host left the question open");
  assert.deepEqual(labels(match, "corp"), []);
  const offered = labels(match, "runner");
  assert.ok(
    offered.some((label) => label.startsWith("Feedback Filter")),
    offered.join(" | "),
  );
  await take(match, "runner", "Don't prevent the 1 net damage");
  assert.equal(viewOf(match).pendingDamage ?? null, null);
  assert.equal(viewOf(match).opponent.handCount, grip - 1);
  assert.ok(labels(match, "corp").length > 0, "the match goes on");
});

test("on the Corp's turn the Corp answers about damage first, then the Runner (CR 9.2.9c)", async () => {
  const state = atCorpAction(["feedback-filter"], ["prana-condenser"]);
  assert.equal(dealDamage(state, "net", 1, state.corp.identityId), "pending");
  const match = matchOf(state);
  assert.deepEqual(labels(match, "runner"), [], "one player is asked at a time");
  assert.ok(labels(match, "corp").some((label) => label.startsWith("Prāna Condenser")));
  await take(match, "corp", "Leave the 1 net damage as it is");
  assert.deepEqual(labels(match, "corp"), []);
  assert.ok(labels(match, "runner").includes("Don't prevent the 1 net damage"));
});

test("a trace asks the Corp to spend, then the Runner, then compares (CR 10.8.6c-e)", async () => {
  const state = atCorpAction([]);
  startTrace(state, state.corp.identityId, 2, { op: "do", action: { kind: "gain_credits", side: "corp", amount: 0 } });
  assert.ok(state.trace);
  const match = matchOf(state);
  assert.deepEqual(labels(match, "runner"), []);
  assert.equal(labels(match, "corp").filter((label) => label.startsWith("Spend")).length, 10);
  await take(match, "corp", "Spend 3¢ on the trace (strength 5)");
  assert.deepEqual(labels(match, "corp"), []);
  await take(match, "runner", "Spend 4¢ on link (link 4)");
  await take(match, "runner", "Compare trace and link");
  assert.equal(viewOf(match).trace ?? null, null);
});

test("the host's automatic passing answers neither a prevention nor a trace (CR 9.2.9c, 10.8.6)", () => {
  const damage = atCorpAction(["feedback-filter"]);
  dealDamage(damage, "net", 1, damage.corp.identityId);
  assert.equal(settleEmptyWindows(damage), damage);
  // With no credits the Runner has one answer left to the trace, and it is still theirs to give.
  const trace = atCorpAction([]);
  trace.corp.credits = 0;
  trace.runner.credits = 0;
  startTrace(trace, trace.corp.identityId, 2, { op: "do", action: { kind: "gain_credits", side: "corp", amount: 0 } });
  assert.equal(settleEmptyWindows(trace), trace);
});

test("hosting an accessed card on Cupellation shows its 1 credit cost (CR 1.16.1)", () => {
  const state = atCorpAction([], ["pad-campaign"]);
  const host: Intent = { type: "access_host_non_agenda_faceup", cardId: "root-pad-campaign" };
  assert.equal(describeIntent(state, host, "runner"), "Host PAD Campaign faceup — 1¢");
});

test("the log names Harbinger to every reader, though using it turns it facedown (CR 1.21.1, 10.2.3b)", () => {
  const before = atCorpAction(["harbinger"]);
  const after = structuredClone(before);
  after.cards["rig-harbinger"]!.faceup = false;
  const use: Intent = { type: "trigger_pending_trash_interrupt", cardId: "rig-harbinger" };
  for (const reader of ["runner", "corp", "spectator", "log"] as const) {
    assert.equal(describeIntent(after, use, reader, before), "Use Harbinger", reader);
  }
});

test("the Corp reads which card would be exposed, and the others do not (CR 1.21.2a, 10.2.2b)", () => {
  const state = atCorpAction([], ["pad-campaign"]);
  const card = state.cards["root-pad-campaign"]!;
  card.rezzed = false;
  card.faceup = false;
  state.pendingExpose = { cardId: card.id, phase: "interrupt" };
  const accept: Intent = { type: "accept_expose" };
  assert.equal(describeIntent(state, accept, "corp"), "Let PAD Campaign be exposed");
  for (const reader of ["runner", "spectator", "log"] as const) {
    assert.equal(describeIntent(state, accept, reader), "Let a card be exposed", reader);
  }
  // Once it is exposed, the others' log lines still describe the move as it was offered.
  const exposed = structuredClone(state);
  exposed.cards[card.id]!.faceup = true;
  assert.equal(describeIntent(exposed, accept, "runner", state), "Let a card be exposed");
});
