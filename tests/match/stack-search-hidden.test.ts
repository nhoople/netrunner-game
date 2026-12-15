/**
 * Meeting of Minds: "You may search your stack for 1 resource with the
 * chosen subtype and reveal it" (engine v1.148.47). The stack is a hidden
 * zone, so whether it holds a matching resource is the Runner's to know
 * (CR 8.7.2e, 10.2.2a). The Runner is asked, with finding nothing offered,
 * whether or not the stack holds a match, and the Corp and a spectator see
 * the same table either way, at the first question and in the search itself,
 * and read the same log line when the Runner finds nothing (CR 10.2.2a,
 * 10.2.2b). Each match hides card ids
 * under its own key, so ids are numbered in the order they appear before the
 * two games are compared.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evalEffect, instantiateCard } from "netrunner-engine";
import type { Effect } from "netrunner-engine";
import { learnToPlaySetup } from "../../src/setup/decks.js";
import { createMatch } from "../../src/match/match.js";

type Seen = {
  log?: Array<{ summary: string }>;
  legal: Array<{ intent: { type: string; optionId?: string } & Record<string, unknown> }>;
  view: { pendingChoice?: { chooser: string; options: Array<{ id: string; label: string }> } | null };
};

/** The value as JSON, with each hidden card id replaced by its order of appearance. */
function sameIds(value: unknown): string {
  const seen = new Map<string, string>();
  return JSON.stringify(value).replace(/obj[0-9a-f]{16}/g, (id) => {
    if (!seen.has(id)) seen.set(id, `id-${seen.size}`);
    return seen.get(id)!;
  });
}

/** A match where Meeting of Minds searches a 3-card stack for a connection. */
function searchWith(stackDefs: string[]) {
  return createMatch({
    setup: () => {
      const state = learnToPlaySetup(42);
      for (const id of state.runner.deck) delete state.cards[id];
      state.runner.deck = stackDefs.map((def, i) => {
        const card = instantiateCard(def, `stack-${i}`, "runner:stack");
        state.cards[card.id] = card;
        return card.id;
      });
      const meeting = instantiateCard("meeting-of-minds", "meeting-of-minds-1", "runner:heap");
      meeting.faceup = true;
      state.cards[meeting.id] = meeting;
      state.runner.discardPile.push(meeting.id);
      const search = {
        op: "do",
        action: { kind: "resolve_meeting_of_minds", subtype: "connection" },
      } as unknown as Effect;
      const opened = evalEffect({ state, sourceId: meeting.id }, search);
      assert.equal(opened.ok, true);
      return state;
    },
  });
}

/** Answer the Runner's first question with "search", so the stack search itself is open. */
async function intoTheSearch(stackDefs: string[]) {
  const match = searchWith(stackDefs);
  const runner = match.snapshotForRole("runner") as unknown as Seen;
  const search = runner.legal.find(
    (entry) => entry.intent.type === "choose_option" && entry.intent.optionId === "search",
  );
  assert.ok(search, `${stackDefs[0]}: the Runner may search`);
  await match.submit(match.tokens.runner, "search", search.intent as never);
  return match;
}

const withConnection = ["kati-jones", "sure-gamble", "sure-gamble"];
const withoutConnection = ["sure-gamble", "sure-gamble", "sure-gamble"];

test("Meeting of Minds asks the Runner to search whether or not the stack holds a connection (CR 8.7.2e)", () => {
  for (const stack of [withConnection, withoutConnection]) {
    const runner = (searchWith(stack).snapshotForRole("runner") as unknown as Seen).view.pendingChoice;
    assert.equal(runner?.chooser, "runner", `${stack[0]}: the Runner is asked`);
  }
});

test("in the search, the Runner may find nothing whether or not the stack holds a connection (CR 8.7.2e)", async () => {
  for (const stack of [withConnection, withoutConnection]) {
    const match = await intoTheSearch(stack);
    const runner = (match.snapshotForRole("runner") as unknown as Seen).view.pendingChoice;
    assert.equal(runner?.chooser, "runner", `${stack[0]}: the search is open`);
    assert.ok(
      runner?.options.some((option) => option.id === "choose-cards-done"),
      `${stack[0]}: finding nothing is offered`,
    );
  }
  const runnerWith = ((await intoTheSearch(withConnection)).snapshotForRole("runner") as unknown as Seen).view;
  assert.ok(
    runnerWith.pendingChoice?.options.some((option) => /kati/i.test(option.label)),
    "the Runner sees Kati Jones in its own search",
  );
});

test("Meeting of Minds' first question looks the same to the Corp and a spectator whether the stack holds a connection (CR 10.2.2a, 10.2.2b)", () => {
  const withMatch = searchWith(withConnection);
  const withoutMatch = searchWith(withoutConnection);
  for (const role of ["corp", "spectator"] as const) {
    const seenWith = (withMatch.snapshotForRole(role) as unknown as Seen).view;
    const seenWithout = (withoutMatch.snapshotForRole(role) as unknown as Seen).view;
    assert.equal(seenWith.pendingChoice?.chooser, "runner", `${role}: the Runner's question is pending`);
    assert.equal(sameIds(seenWithout), sameIds(seenWith), `${role}: the whole table`);
  }
});

test("the search looks the same to the Corp and a spectator whether the stack holds a connection (CR 10.2.2a, 10.2.2b)", async () => {
  const withMatch = await intoTheSearch(withConnection);
  const withoutMatch = await intoTheSearch(withoutConnection);
  for (const role of ["corp", "spectator"] as const) {
    const seenWith = (withMatch.snapshotForRole(role) as unknown as Seen).view;
    const seenWithout = (withoutMatch.snapshotForRole(role) as unknown as Seen).view;
    assert.equal(seenWith.pendingChoice?.chooser, "runner", `${role}: the Runner's search is pending`);
    assert.equal(sameIds(seenWithout.pendingChoice), sameIds(seenWith.pendingChoice), `${role}: the search`);
    assert.equal(sameIds(seenWithout), sameIds(seenWith), `${role}: the whole table`);
  }
});

test("when the Runner finds nothing, the Corp and a spectator read the same log line whether the stack held a connection (CR 10.2.2a, 10.2.2b)", async () => {
  const reads = [];
  for (const stack of [withConnection, withoutConnection]) {
    const match = await intoTheSearch(stack);
    const runner = match.snapshotForRole("runner") as unknown as Seen;
    const none = runner.legal.find(
      (entry) => entry.intent.type === "choose_option" && entry.intent.optionId === "choose-cards-done",
    );
    assert.ok(none, `${stack[0]}: the Runner may find nothing`);
    await match.submit(match.tokens.runner, "none", none.intent as never);
    reads.push(
      ["corp", "spectator"].map(
        (role) => (match.snapshotForRole(role as "corp") as unknown as Seen).log?.at(-1)?.summary ?? "",
      ),
    );
  }
  assert.ok(
    reads[0]!.every((line) => line.length > 0),
    "the pick is logged",
  );
  assert.deepEqual(reads[1], reads[0]);
});
