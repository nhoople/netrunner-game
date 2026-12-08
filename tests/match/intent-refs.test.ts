/**
 * Which refs an intent may name a card by (engine `seatRefs`, CR 1.12.1,
 * 10.2.2b). A card a seat cannot track, such as one in its own stack, gets a
 * new ref every action. The host accepts the refs of the last snapshot it
 * gave the seat, however many actions the other seat took since, and no
 * older ones: a seat holding a newer ref for a card cannot have an older one
 * confirmed as the same card.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { seatRefs } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch, type Match } from "../../src/match/match.js";
import { engineSnapshot, engineState } from "./engine-ids.js";

const SEED = 42;

type Entry = { intent: { type: string } };

type Seat = "corp" | "runner";

const gainOf = (match: Match, seat: Seat) =>
  (engineSnapshot(match, seat).legal as Entry[]).find((e) => e.intent.type === "basic_gain_credit");

/** Play the seats' first legal intents until `seat` may click for a credit. */
async function toClicks(match: Match, seat: Seat, tag: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (gainOf(match, seat)) return;
    const acting = engineSnapshot(match, "corp").legal.length > 0 ? "corp" : "runner";
    const intent = engineSnapshot(match, acting).legal[0]?.intent;
    assert.ok(intent, `no legal intent for ${acting}`);
    await match.submit(match.tokens[acting], `${tag}-${i}`, intent);
  }
  assert.fail(`${seat} never reached its action phase`);
}

async function gainsCredit(match: Match, seat: Seat, id: string): Promise<void> {
  const gain = gainOf(match, seat);
  assert.ok(gain, `${seat} cannot click for a credit`);
  await match.submit(match.tokens[seat], id, gain.intent as never);
}

test("an intent names a card by the refs of the seat's last snapshot, however many actions the other seat took since, and by no older ones (CR 10.2.2b)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  await toClicks(match, "corp", "setup");
  const state = () => engineState(match);
  // The bottom of the stack: the Runner cannot track it, so its ref changes
  // every action (CR 4.1.5).
  const card = state().runner.deck.at(-1)!;
  const refNow = () => seatRefs(state(), "runner").byId.get(card)!;

  match.snapshotForRole("runner");
  const sentAt = state().viewEpoch ?? 0;
  const first = refNow();
  await gainsCredit(match, "corp", "gain-1");
  await gainsCredit(match, "corp", "gain-2");
  await gainsCredit(match, "corp", "gain-3");
  assert.ok((state().viewEpoch ?? 0) - sentAt > 3, "the Corp's clicks moved the refs on by more than 3 actions");
  assert.notEqual(refNow(), first);
  // The Runner has had no snapshot since: its refs still resolve.
  assert.equal(match.resolveRefs(first, "runner"), card);

  // A ref from the snapshot before the Runner's latest one no longer
  // resolves, though only one action has passed since it was current. The
  // reply to the Runner's own action is its latest snapshot.
  await toClicks(match, "runner", "to-runner");
  match.snapshotForRole("runner");
  const older = refNow();
  const olderAt = state().viewEpoch ?? 0;
  await gainsCredit(match, "runner", "runner-gain");
  const latest = refNow();
  assert.ok((state().viewEpoch ?? 0) - olderAt <= 3, "within the old 3-action window");
  assert.notEqual(latest, older);
  assert.equal(match.resolveRefs(older, "runner"), older);
  assert.equal(match.resolveRefs(latest, "runner"), card);
});
