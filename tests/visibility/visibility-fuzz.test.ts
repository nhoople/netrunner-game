/**
 * Visibility fuzz (CR audit tool 1.7). See `visibility-fuzz.ts` for the
 * oracle, the hidden classes with their CR rules, and how titles are matched.
 *
 * The seeded CI run itself is in `ci-fuzz.ts`, one test file per format.
 * The baseline `tests/baselines/visibility-leaks.json` only shrinks: a leak it
 * does not list fails, and so does a listed leak this run no longer finds.
 * After fixing a leak, drop its entry (or rerun
 * `npm run fuzz:visibility -- --write-baseline` and check the diff only removes).
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { abilityFireRecords, applyIntent, instantiateCard, setAbilityFireSink } from "netrunner-engine";
import type { GameState, Intent } from "netrunner-engine";
import type { SeatSnapshot } from "../../src/match/match.js";
import { createMatch } from "../../src/match/match.js";
import {
  CI_FUZZ,
  checkShape,
  checkSnapshot,
  hiddenFrom,
  leakKey,
  progressLine,
  readBaseline,
  playMatch,
  runFuzz,
  setupFor,
} from "../../src/visibility/visibility-fuzz.js";

const none = new Set<string>();

function plantedState(): { state: GameState; facedown: string; handId: string } {
  const state = setupFor("learn_to_play", 7)();
  const [facedown, handId] = state.corp.hand;
  // Install one HQ card facedown in a remote root by hand.
  state.corp.hand = state.corp.hand.filter((id) => id !== facedown);
  state.cards[facedown!]!.zone = "server:remote-1:root";
  state.cards[facedown!]!.faceup = false;
  state.cards[facedown!]!.rezzed = false;
  return { state, facedown: facedown!, handId: handId! };
}

test("the oracle hides hands, decks and facedown cards by seat (CR 10.2.2a, CR 4.1.5, CR 1.21.1)", () => {
  const { state, facedown, handId } = plantedState();
  const runner = hiddenFrom(state, "runner");
  const corp = hiddenFrom(state, "corp");
  const spectator = hiddenFrom(state, "spectator");
  assert.equal(runner.get(handId)?.cls, "hand");
  assert.equal(runner.get(facedown)?.cls, "facedown_installed");
  assert.equal(corp.has(handId), false);
  assert.equal(corp.has(facedown), false, "the Corp may look at its facedown cards (CR 1.21.2a)");
  assert.equal(corp.get(state.corp.deck[0]!)?.cls, "deck", "a deck is hidden from its owner too (CR 4.1.5)");
  assert.equal(spectator.get(handId)?.cls, "hand");
  assert.equal(spectator.get(state.runner.hand[0]!)?.cls, "hand");
  assert.equal(spectator.get(facedown)?.cls, "facedown_installed");
  state.cards[facedown]!.lookedBy = "runner";
  assert.equal(hiddenFrom(state, "runner").has(facedown), false, "a look opens the card to that seat (CR 1.21.2)");
  assert.equal(hiddenFrom(state, "spectator").has(facedown), true, "but not to the spectator");
});

test("the oracle hides R&D cards set aside while the other seat arranges them, ids too (CR 8.3.3, 8.3.3a)", () => {
  for (const looker of ["runner", "corp"] as const) {
    const state = setupFor("learn_to_play", 7)();
    const [waiting, placed] = state.corp.deck.splice(0, 2) as [string, string];
    for (const id of [waiting, placed]) {
      state.cards[id]!.zone = "corp:set-aside";
      state.cards[id]!.faceup = false;
      state.cards[id]!.lookedBy = looker;
    }
    state.corp.setAside = [...(state.corp.setAside ?? []), waiting, placed];
    state.turn.rdLookedCards = [waiting];
    state.turn.rdArrangePlaced = [placed];
    const other = looker === "runner" ? "corp" : "runner";
    for (const id of [waiting, placed]) {
      // Cataloguer: the Runner arranges, and the Corp may not see its own
      // cards. Shiro: the Corp arranges, and the Runner may not see them.
      assert.equal(hiddenFrom(state, other).get(id)?.idHidden, true, `${looker} arranges: ${other} sees ${id}`);
      assert.equal(hiddenFrom(state, "spectator").get(id)?.idHidden, true, `${looker} arranges: spectator sees ${id}`);
      assert.equal(hiddenFrom(state, looker).has(id), false, `${looker} arranges: it looks at ${id}`);
    }
  }
});

test("the oracle opens a must-reveal card for the whole access in R&D, and no other R&D card (CR 1.21.7, CR 7.1.2)", () => {
  const state = setupFor("learn_to_play", 7)();
  const id = state.corp.deck[0]!;
  const accessed = state.cards[id]!;
  state.run = { accessingCardId: id, accessedCardIds: [id] } as unknown as GameState["run"];
  // An ordinary card accessed in R&D: the Runner looks at it, no one else does.
  assert.equal(hiddenFrom(state, "runner").has(id), false);
  assert.equal(hiddenFrom(state, "corp").get(id)?.cls, "deck");
  assert.equal(hiddenFrom(state, "spectator").get(id)?.cls, "deck");
  // "While the Runner is accessing this card in R&D, they must reveal it":
  // open to every viewer while accessed, with no `revealing` flag left.
  accessed.mustRevealWhenAccessedFromRd = true;
  for (const viewer of ["corp", "runner", "spectator"] as const) assert.equal(hiddenFrom(state, viewer).has(id), false);
  // Ending the run ends the access, and the reveal with it (CR 6.1.4a).
  state.run = { accessingCardId: id, accessedCardIds: [id], endedTheRun: true } as unknown as GameState["run"];
  assert.equal(hiddenFrom(state, "corp").get(id)?.cls, "deck");
  assert.equal(hiddenFrom(state, "spectator").get(id)?.cls, "deck");
  // Once the Runner accesses another card, it is a hidden R&D card again.
  state.run = { accessingCardId: state.corp.deck[1]!, accessedCardIds: [id] } as unknown as GameState["run"];
  assert.equal(hiddenFrom(state, "corp").get(id)?.cls, "deck");
  assert.equal(hiddenFrom(state, "spectator").get(id)?.cls, "deck");
  // The ability names R&D: accessed in HQ, the card is not revealed, so the
  // spectator does not see it (CR 1.21.7, CR 10.2.2a).
  state.corp.deck.splice(state.corp.deck.indexOf(id), 1);
  state.corp.hand.push(id);
  accessed.zone = "corp:hq";
  state.run = { accessingCardId: id, accessedCardIds: [id] } as unknown as GameState["run"];
  assert.equal(hiddenFrom(state, "spectator").get(id)?.cls, "hand");
});

test("the checker finds planted ids and linked titles, and skips open copies", () => {
  const { state, facedown, handId } = plantedState();
  const title = state.cards[facedown]!.title;
  const snapshot = {
    view: {
      run: { accessCandidates: [handId] },
      servers: [{ root: [{ id: facedown, title }] }],
    },
    glossary: { [facedown]: { title } },
    log: [{ summary: `Corp installs ${state.cards[handId]!.title}` }],
  } as unknown as SeatSnapshot;
  const { leaks } = checkSnapshot("runner", state, snapshot, null, none, new Set());
  const keys = new Set(leaks.map(leakKey));
  assert.ok(keys.has("runner id hand view.run.accessCandidates[]"), [...keys].join("\n"));
  assert.ok(keys.has("runner title facedown_installed view.servers[].root[].title"), [...keys].join("\n"));
  assert.ok(keys.has("runner title facedown_installed glossary.{id}.title"), [...keys].join("\n"));
  // The same title on an open copy is not a leak.
  const open = Object.values(state.cards).find(
    (card) => card.side === "corp" && card.type !== "identity" && card.id !== facedown,
  );
  state.corp.deck = state.corp.deck.filter((id) => id !== open!.id);
  state.corp.hand = state.corp.hand.filter((id) => id !== open!.id);
  state.corp.discardPile.push(open!.id);
  open!.zone = "corp:archives";
  open!.faceup = true;
  const copy = { view: { note: open!.title } } as unknown as SeatSnapshot;
  const sameTitle = checkSnapshot("runner", state, copy, null, none, new Set()).leaks;
  assert.deepEqual(sameTitle, []);
});

test("a hidden title inside a longer open title is not a leak (Capacitor in Flux Capacitor)", () => {
  const { state } = plantedState();
  const hidden = state.cards[state.corp.deck[0]!]!;
  const open = Object.values(state.cards).find((card) => card.side === "runner" && card.type === "identity")!;
  // An open card whose title holds the hidden card's title as a word, as the
  // Runner's Flux Capacitor holds the Corp's Capacitor.
  open.title = `Flux ${hidden.title}`;
  const inside = { view: { note: `Install ${open.title}` } } as unknown as SeatSnapshot;
  assert.deepEqual(checkSnapshot("corp", state, inside, null, none, new Set()).leaks, []);
  const runner = checkSnapshot("runner", state, inside, null, none, new Set()).leaks;
  assert.deepEqual(runner, []);
  // The hidden title on its own still is.
  const alone = { view: { note: `Install ${hidden.title}` } } as unknown as SeatSnapshot;
  const found = checkSnapshot("runner", state, alone, null, none, new Set()).leaks.map(leakKey);
  assert.ok(found.includes("runner title deck view.note"), found.join("\n"));
});

test("the sweep covers legal anchors and targets (product UI U0)", () => {
  const { state, facedown, handId } = plantedState();
  const snapshot = {
    legal: [
      { anchor: { kind: "card", cardId: handId }, target: { kind: "card", cardId: handId }, group: "run" },
      // A facedown installed card's id is its open location (CR 1.21.1, CR 4.1.4).
      { anchor: { kind: "card", cardId: facedown }, group: "run" },
    ],
  } as unknown as SeatSnapshot;
  const keys = new Set(checkSnapshot("runner", state, snapshot, null, none, new Set()).leaks.map(leakKey));
  assert.deepEqual([...keys].sort(), ["runner id hand legal[].anchor.cardId", "runner id hand legal[].target.cardId"]);
});

test("the opening snapshots show no hidden card", () => {
  const match = createMatch({ setup: setupFor("learn_to_play", 1) });
  const state = (match as unknown as { state: GameState }).state;
  for (const viewer of ["corp", "runner", "spectator"] as const) {
    const snapshot = match.snapshotForRole(viewer);
    assert.deepEqual(checkSnapshot(viewer, state, snapshot, null, none, new Set()).leaks, [], viewer);
  }
});

test("the shape check finds a snapshot that follows the cards in HQ, for the seats that may not see HQ (CR 10.2.2a, 10.2.3a)", () => {
  const match = createMatch({ setup: setupFor("learn_to_play", 1) });
  const state = (match as unknown as { state: GameState }).state;
  for (const viewer of ["corp", "runner", "spectator"] as const) {
    assert.equal(checkShape(match, state, viewer), null, `${viewer}: the real snapshot follows no hidden card`);
  }
  // Planted: every snapshot carries what HQ holds, though only the Corp may see it.
  Object.assign(match, {
    snapshotForRole(this: { state: GameState }, role: "corp" | "runner" | "spectator"): SeatSnapshot {
      const hq = this.state.corp.hand.map((id) => this.state.cards[id]!.defId);
      return {
        ...(Object.getPrototypeOf(match) as typeof match).snapshotForRole.call(this, role),
        tell: hq,
      } as SeatSnapshot;
    },
  });
  for (const viewer of ["runner", "spectator"] as const) {
    const leak = checkShape(match, state, viewer);
    assert.equal(leak?.kind, "shape", viewer);
    assert.match(leak?.path ?? "", /^\.tell/, viewer);
  }
  assert.equal(checkShape(match, state, "corp"), null, "the Corp may see HQ, so the field tells it nothing new");
});

test("the CI run has one test file per format, and the baseline was recorded with it", () => {
  const baseline = readBaseline();
  assert.deepEqual(
    { seeds: baseline.seeds, steps: baseline.steps, formats: baseline.formats },
    { seeds: CI_FUZZ.seeds, steps: CI_FUZZ.steps, formats: CI_FUZZ.formats },
    "the baseline was recorded with a different CI run",
  );
  // `ci-fuzz.ts` plays each format in its own file, so `node --test` runs them
  // in parallel; a format with no file would go unchecked.
  const files = readdirSync(dirname(fileURLToPath(import.meta.url)))
    .map((name) => /^visibility-fuzz-(.+)\.test\.ts$/.exec(name)?.[1])
    .filter((name) => name !== undefined)
    .sort();
  assert.deepEqual(files, CI_FUZZ.formats.map((format) => format.replaceAll("_", "-")).sort());
  // Each listed leak is checked in the format of its example.
  for (const leak of baseline.leaks) assert.ok(CI_FUZZ.formats.includes(leak.example.format), leakKey(leak));
});

test("a fuzz run says how far it has got after each match: game 1 of 2, then game 2 of 2", async () => {
  const lines: string[] = [];
  const run = await runFuzz(["learn_to_play"], [1, 2], 5, (result, done, total, ms) =>
    lines.push(progressLine(result, done, total, ms)),
  );
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^game 1 of 2: learn_to_play seed 1, \w+ at step \d+, \d+ leaks?, \d+ s since start$/);
  assert.match(lines[1]!, /^game 2 of 2: learn_to_play seed 2, /);
  assert.equal(run.results.length, 2);
});

// One 150-step match for both lists: it takes about 40 seconds.
test("a fuzz match lists the cards it installed and rezzed and the card abilities that fired, each once, sorted (TL-test-speed, TL-coverage)", async () => {
  const result = await playMatch("learn_to_play", 1, 150);
  assert.ok(result.installed.length > 0, "150 random steps install something");
  assert.ok(result.rezzed.length > 0, "and rez something");
  assert.deepEqual(result.installed, [...new Set(result.installed)].sort());
  assert.deepEqual(result.rezzed, [...new Set(result.rezzed)].sort());
  for (const title of result.rezzed) assert.ok(result.installed.includes(title), `${title} was rezzed, so installed`);
  assert.ok(result.fired.length > 0, "and fire some card ability");
  assert.deepEqual(result.fired, [...new Set(result.fired)].sort());
  const known = new Set(abilityFireRecords().map((record) => record.key));
  for (const key of result.fired) assert.ok(known.has(key), `${key} is a counted ability`);
  assert.equal(setAbilityFireSink(null), null, "the match closed its recorder");
});

test("the host's trial applies of the legal intents fire no ability while a recorder is open (TL-coverage)", () => {
  // The Corp about to act with Hedge Fund in HQ: its seat lists playing it,
  // and the host trial-applies that play to check the Corp can pay.
  const match = createMatch({
    setup: () => {
      let state = setupFor("learn_to_play", 1)();
      const step = (intent: Intent) => {
        const applied = applyIntent(state, intent);
        assert.ok(applied.ok, applied.ok ? "" : applied.error);
        state = applied.state;
      };
      step({ type: "keep_starting_hand" });
      step({ type: "keep_starting_hand" });
      for (let n = 0; n < 8 && state.timingKey !== "corp.takeAction"; n += 1) step({ type: "pass_window" });
      assert.equal(state.timingKey, "corp.takeAction");
      const fund = instantiateCard("hedge-fund", "fund-1", "corp:hq");
      state.cards[fund.id] = fund;
      state.corp.hand.push(fund.id);
      return state;
    },
  });
  const fired: string[] = [];
  setAbilityFireSink((key) => fired.push(key));
  let corp: SeatSnapshot;
  try {
    corp = match.snapshotForRole("corp");
    match.snapshotForRole("runner");
  } finally {
    setAbilityFireSink(null);
  }
  assert.ok(
    JSON.stringify(corp).includes('"play_operation"'),
    "the Corp's snapshot lists playing Hedge Fund, so the host tried it",
  );
  assert.deepEqual(fired, []);
});

test("each leak only the full weekly run finds is listed apart from the CI run's, with the reason it is there", () => {
  const baseline = readBaseline() as ReturnType<typeof readBaseline> & {
    fullRun?: { viewer: string; kind: string; cls: string; path: string; note?: string }[];
  };
  const ci = new Set(baseline.leaks.map(leakKey));
  for (const entry of baseline.fullRun ?? []) {
    const key = leakKey(entry as Parameters<typeof leakKey>[0]);
    assert.ok(entry.note && entry.note.length > 20, `${key} needs a note saying why it is listed`);
    assert.equal(ci.has(key), false, `${key} is in the CI run's leaks already`);
  }
});
