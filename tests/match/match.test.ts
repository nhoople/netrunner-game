import assert from "node:assert/strict";
import { test } from "node:test";
import { applyIntent, autoWalk, HQ_RANDOM_CANDIDATE, instantiateCard, queryLegality } from "netrunner-engine";
import type { GameState, Intent, ZoneId } from "netrunner-engine";
import { learnToPlaySetup, mulberry32 } from "../../src/setup/decks.js";
import { checkScenario, scenarioSetup } from "../../src/setup/scenario.js";
import { defaultIndex, legalPlacement, type LegalAnchor } from "../../src/match/legal-anchors.js";
import { openStop } from "../../src/match/open-stops.js";
import { FUZZ_FORMATS, hiddenFrom, setupFor } from "../../src/visibility/visibility-fuzz.js";

// Deterministic opening hands for every learn-to-play scenario (#34).
const SEED = 42;
const seededSetup = () => learnToPlaySetup(SEED);
import { cardImageUrl } from "../../src/cards/card-images.js";
import { actionSource, createMatch, describeIntent, getMatch, settleEmptyWindows } from "../../src/match/match.js";
import { exportMatch } from "../../src/records/export.js";
import { engineSnapshot, engineState, inEngineIds } from "./engine-ids.js";
import { answerBreachQuestion } from "./breach-question.js";

function secretCardIds(match: ReturnType<typeof createMatch>, side: "corp" | "runner"): string[] {
  const hidden = match.hiddenIds(side);
  return [...hidden.hand, ...hidden.deck];
}

test("learn-to-play decks are the starter lists", () => {
  const state = learnToPlaySetup(SEED);
  assert.equal(state.corp.hand.length + state.corp.deck.length, 34);
  assert.equal(state.runner.hand.length + state.runner.deck.length, 30);
  assert.equal(state.cards["corp-id"]?.title, "The Syndicate: Profit over Principle");
  assert.equal(state.cards["runner-id"]?.title, "The Catalyst: Convention Breaker");
  assert.equal(state.config.agendaPointsToWin, 6);
});

test("a seat snapshot hides the other seat's hand and deck", () => {
  const match = createMatch({ setup: seededSetup });
  const runnerJson = JSON.stringify(engineSnapshot(match, "runner"));
  for (const id of secretCardIds(match, "corp")) {
    assert.equal(runnerJson.includes(id), false, id);
  }
  const corpJson = JSON.stringify(engineSnapshot(match, "corp"));
  for (const id of secretCardIds(match, "runner")) {
    assert.equal(corpJson.includes(id), false, id);
  }
  const corpHand = match.hiddenIds("corp").hand;
  assert.ok(corpHand.length > 0);
  assert.equal(corpJson.includes(corpHand[0]!), true);
});

test("the host plays with the engine's text log off: no line is added as the match goes on", async () => {
  const match = createMatch({ setup: seededSetup });
  const state = () => engineState(match);
  assert.equal(state().config.log, false);
  const start = [...state().log];
  for (let i = 0; i < 6; i++) {
    const seat = engineSnapshot(match, "corp").legal.length > 0 ? "corp" : "runner";
    const intent = engineSnapshot(match, seat).legal[0]?.intent;
    assert.ok(intent);
    await match.submit(match.tokens[seat], `step-${i}`, intent);
  }
  assert.deepEqual(state().log, start);
});

test("a step's events stay in the host: no seat, spectator, log page, debug view, game log or record carries them", async () => {
  const match = createMatch({ setup: seededSetup });
  // What each reader is sent, after every step.
  const sent: Array<[string, string]> = [];
  const readAll = () => {
    const readers: Record<string, unknown> = {
      corp: match.snapshotForRole("corp"),
      runner: match.snapshotForRole("runner"),
      spectator: match.snapshotForRole("spectator"),
      log: match.snapshotForRole("log"),
      debug: match.snapshotForRole("debug"),
      gameLog: match.gameLog(),
      record: exportMatch(match),
    };
    for (const [reader, value] of Object.entries(readers)) sent.push([reader, JSON.stringify(value)]);
  };
  for (let i = 0; i < 12; i++) {
    const seat = engineSnapshot(match, "corp").legal.length > 0 ? "corp" : "runner";
    const intent = engineSnapshot(match, seat).legal[0]?.intent;
    assert.ok(intent);
    await match.submit(match.tokens[seat], `step-${i}`, intent);
    readAll();
  }
  // The engine returned events for those steps: replay them as the match did.
  const { opening, steps } = match.trace();
  let state: GameState = opening;
  const kinds = new Set<string>();
  for (const step of steps) {
    const applied = applyIntent(state, step.action);
    assert.ok(applied.ok);
    for (const event of applied.events) kinds.add(event.kind);
    state = applied.state;
    autoWalk(state);
  }
  assert.ok(kinds.has("move_card"));
  // Events name cards by engine id, so none may reach a reader (CR 1.21, 10.2.2a).
  for (const [reader, json] of sent) {
    assert.equal(json.includes('"events"'), false, `${reader} carries an events field`);
    for (const kind of kinds) {
      assert.equal(json.includes(`"kind":"${kind}"`), false, `${reader} carries a ${kind} event`);
    }
  }
});

test("a spectator token is read-only and hides both hands", async () => {
  const match = createMatch({ setup: seededSetup });
  const snapshot = engineSnapshot(match, "spectator");
  assert.equal(snapshot.viewer, "spectator");
  assert.deepEqual(snapshot.legal, []);
  const json = JSON.stringify(snapshot);
  for (const id of [...secretCardIds(match, "corp"), ...secretCardIds(match, "runner")]) {
    assert.equal(json.includes(id), false, id);
  }
  const corp = engineSnapshot(match, "corp");
  const intent = corp.legal[0]?.intent;
  assert.ok(intent);
  await assert.rejects(() => match.submit(match.tokens.spectator, "watch", intent), /Unknown seat/);
  await assert.rejects(() => match.concede(match.tokens.spectator), /Unknown seat/);
});

test("facedown set-aside groups stay distinct per effect (CR 4.8.7)", () => {
  let groupA = "";
  let groupB = "";
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const a = state.runner.hand[0]!;
      const b = state.runner.hand[1]!;
      const c = state.runner.hand[2]!;
      state.runner.hand = state.runner.hand.filter((id) => id !== a && id !== b && id !== c);
      for (const id of [a, b, c]) {
        state.cards[id]!.zone = "runner:set-aside";
        state.cards[id]!.faceup = false;
      }
      groupA = "set-aside-group-1";
      groupB = "set-aside-group-2";
      state.cards[a]!.setAsideGroupId = groupA;
      state.cards[b]!.setAsideGroupId = groupA;
      state.cards[c]!.setAsideGroupId = groupB;
      state.runner.setAside = [a, b, c];
      return state;
    },
  });
  for (const role of ["corp", "runner", "spectator"] as const) {
    const view = engineSnapshot(match, role).view as {
      setAside: Array<{ id: string; groupId?: string | null; title: string | null }>;
    };
    const byGroup = new Map<string, string[]>();
    for (const card of view.setAside) {
      assert.ok(card.groupId, "facedown group id open");
      if (role !== "runner") assert.equal(card.title, null);
      const list = byGroup.get(card.groupId!) ?? [];
      list.push(card.id);
      byGroup.set(card.groupId!, list);
    }
    assert.equal(byGroup.size, 2);
    assert.equal(byGroup.get(groupA)?.length, 2);
    assert.equal(byGroup.get(groupB)?.length, 1);
  }
});

test("the Corp does not see its R&D cards while the Runner arranges them, placed or not (CR 8.3.3a, Cataloguer)", () => {
  let ids: string[] = [];
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const [waiting, placed] = state.corp.deck.splice(0, 2) as [string, string];
      ids = [waiting, placed];
      for (const id of ids) {
        state.cards[id]!.zone = "corp:set-aside";
        state.cards[id]!.faceup = false;
        state.cards[id]!.lookedBy = "runner";
      }
      state.corp.setAside = [...(state.corp.setAside ?? []), ...ids];
      state.turn.rdLookedCards = [waiting];
      state.turn.rdArrangePlaced = [placed];
      state.turn.rdLooker = "runner";
      return state;
    },
  });
  const corp = engineSnapshot(match, "corp");
  const json = JSON.stringify(corp);
  for (const id of ids) assert.equal(json.includes(id), false, id);
  const setAside = (corp.view as { setAside: Array<{ title: string | null }> }).setAside;
  assert.equal(setAside.length, ids.length, "the Corp sees that two cards are set aside");
  for (const card of setAside) assert.equal(card.title, null);
});

test("play area, set-aside, BP fund, and hosted cards are open on seat views (CR 4.6 / 4.8 / 10.6.2)", () => {
  let playAreaOpId = "";
  let setAsideId = "";
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      state.badPublicityFund = 2;

      playAreaOpId = state.corp.hand[0]!;
      state.corp.hand = state.corp.hand.filter((id) => id !== playAreaOpId);
      const op = state.cards[playAreaOpId]!;
      op.zone = "corp:play-area";
      op.faceup = true;
      state.corp.playArea = [playAreaOpId];

      const iceId = "hq-ice-host";
      state.cards[iceId] = {
        ...state.cards[state.corp.identityId]!,
        id: iceId,
        title: "Ice Wall",
        type: "ice",
        zone: "server:hq:ice",
        faceup: true,
        rezzed: true,
        hostedCardIds: ["hosted-on-ice"],
        hostedCredits: 0,
      };
      state.servers.hq!.ice = [iceId];
      state.cards["hosted-on-ice"] = {
        ...state.cards[state.runner.identityId]!,
        id: "hosted-on-ice",
        title: "Daemon Hosted",
        type: "program",
        zone: "hosted:hq-ice-host",
        faceup: true,
        side: "runner",
        hostId: iceId,
        hostedCardIds: [],
      };

      setAsideId = state.runner.hand[0]!;
      state.runner.hand = state.runner.hand.filter((id) => id !== setAsideId);
      const aside = state.cards[setAsideId]!;
      aside.zone = "runner:set-aside";
      aside.faceup = true;
      state.runner.setAside = [setAsideId];
      return state;
    },
  });

  for (const role of ["corp", "runner", "spectator"] as const) {
    const view = engineSnapshot(match, role).view as {
      badPublicityFund: number;
      setAside: Array<{ id: string; title: string | null }>;
      self?: { playArea: Array<{ id: string; title: string | null }> };
      opponent?: { playArea: Array<{ id: string; title: string | null }> };
      corp?: { playArea: Array<{ id: string; title: string | null }> };
      servers: Array<{
        id: string;
        ice: Array<{ id: string; hostedCards?: Array<{ id: string; title: string | null }> }>;
      }>;
    };
    assert.equal(view.badPublicityFund, 2);
    const aside = view.setAside.find((c) => c.id === setAsideId);
    assert.ok(aside, "set-aside location open");
    assert.ok(aside!.title, "faceup set-aside title open");
    assert.equal((aside as { groupId?: string | null }).groupId, undefined);

    const playArea =
      role === "spectator" ? view.corp?.playArea : role === "corp" ? view.self?.playArea : view.opponent?.playArea;
    assert.ok(
      playArea?.some((c) => c.id === playAreaOpId && c.title != null),
      "lingering play area open",
    );

    const hqIce = view.servers.find((s) => s.id === "hq")?.ice[0];
    assert.equal(hqIce?.id, "hq-ice-host");
    assert.ok(hqIce?.hostedCards?.some((h) => h.id === "hosted-on-ice" && h.title === "Daemon Hosted"));
  }
});

test("removed-from-game cards are open on every view (CR 4.9.6)", () => {
  const empty = createMatch({ setup: seededSetup });
  for (const role of ["corp", "runner", "spectator"] as const) {
    const view = engineSnapshot(empty, role).view as { removedFromGame: unknown[] };
    assert.deepEqual(view.removedFromGame, []);
  }

  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const runnerId = state.runner.hand[0]!;
      const corpId = state.corp.hand[0]!;
      state.runner.hand = state.runner.hand.filter((id) => id !== runnerId);
      state.corp.hand = state.corp.hand.filter((id) => id !== corpId);
      state.cards[runnerId]!.zone = "removed-from-game";
      state.cards[runnerId]!.faceup = true;
      state.cards[corpId]!.zone = "removed-from-game";
      state.cards[corpId]!.faceup = false;
      state.removedFromGame = [runnerId, corpId];
      return state;
    },
  });
  const views = (["corp", "runner", "spectator"] as const).map(
    (role) =>
      engineSnapshot(match, role).view as {
        removedFromGame: Array<{
          id: string;
          title: string;
          code?: string;
          side: string;
          faceup?: boolean;
        }>;
      },
  );
  assert.deepEqual(views[1]!.removedFromGame, views[0]!.removedFromGame);
  assert.deepEqual(views[2]!.removedFromGame, views[0]!.removedFromGame);
  const pile = views[0]!.removedFromGame;
  assert.equal(pile.length, 2);
  assert.equal(pile[0]!.side, "runner");
  assert.equal(pile[1]!.side, "corp");
  assert.equal(pile[1]!.faceup, undefined);
  for (const card of pile) {
    assert.ok(card.title.length > 0);
    assert.match(card.code ?? "", /^\d{5}$/);
  }
  const watching = engineSnapshot(match, "spectator");
  for (const card of pile) {
    assert.equal(watching.glossary[card.id]?.title, card.title);
    assert.equal(watching.glossary[card.id]?.code, card.code);
  }
});

test("a spectator snapshot hides both hands and both decks", () => {
  const match = createMatch({ setup: seededSetup });
  const snapshot = engineSnapshot(match, "spectator");
  const json = JSON.stringify(snapshot);
  for (const id of [...secretCardIds(match, "corp"), ...secretCardIds(match, "runner")]) {
    assert.equal(json.includes(id), false, id);
  }
  assert.deepEqual(snapshot.legal, []);
});

test("the other seat cannot play your action", async () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  const intent = corp.legal[0]?.intent;
  assert.ok(intent);
  const before = JSON.stringify(match.result());
  await assert.rejects(() => match.submit(match.tokens.runner, "cross-1", intent), /not legal/);
  assert.equal(JSON.stringify(match.result()), before);
});

test("repeating an intent id does not apply it twice", async () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  const intent = corp.legal[0]!.intent;
  await match.submit(match.tokens.corp, "once", intent);
  const after = engineSnapshot(match, "corp").view as { timingKey: string };
  await match.submit(match.tokens.corp, "once", intent);
  const again = engineSnapshot(match, "corp").view as { timingKey: string };
  assert.equal(again.timingKey, after.timingKey);
  const applied = match.gameLog().filter((entry) => entry.ok);
  assert.equal(applied.length, 1);
});

test("a spectator sees table chat and a seat does not see spectator chat", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.postChat("corp", "table", "offer a click");
  await match.postChat("spectator", "spectator", "the top of R&D is Hedge Fund");
  const corp = engineSnapshot(match, "corp");
  assert.equal(
    corp.chat.some((line) => line.text === "offer a click"),
    true,
  );
  assert.equal(JSON.stringify(corp.chat).includes("Hedge Fund"), false);
  const watching = engineSnapshot(match, "spectator");
  assert.equal(
    watching.chat.some((line) => line.text === "offer a click"),
    true,
  );
  assert.equal(
    watching.chat.some((line) => line.text.includes("Hedge Fund")),
    true,
  );
});

test("every seat sees the open timing step, and a legal intent carries its citations", async () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  const runner = engineSnapshot(match, "runner");
  const watching = engineSnapshot(match, "spectator");
  assert.equal(corp.timing.stepNumber, "1.6.6a");
  assert.equal(corp.timing.stepId, "rule_mulligan");
  assert.equal(corp.timing.label, "Corp may take a mulligan.");
  assert.equal(corp.timing.priority, "corp");
  assert.deepEqual(runner.timing, corp.timing);
  assert.deepEqual(watching.timing, corp.timing);
  assert.ok(
    corp.legal.every((item) => item.cites.some((cite) => cite.number === "1.6.6a" && cite.id === "rule_mulligan")),
  );

  await match.submit(match.tokens.corp, "keep", { type: "keep_starting_hand" });
  const logged = engineSnapshot(match, "runner").log.at(-1);
  assert.match(logged?.summary ?? "", /Keep/);
  assert.ok(logged?.cites?.some((cite) => cite.number === "1.6.6a" && cite.id === "rule_mulligan"));
  const runnerJson = JSON.stringify(engineSnapshot(match, "runner"));
  for (const id of secretCardIds(match, "corp")) assert.equal(runnerJson.includes(id), false, id);
});

test("each player may mulligan once, Corp first", async () => {
  const match = createMatch({ setup: seededSetup });
  const before = match.hiddenIds("corp");
  const pile = [...before.hand, ...before.deck].sort();
  const corp = engineSnapshot(match, "corp");
  assert.deepEqual(
    corp.legal.map((item) => item.label),
    ["Keep this hand", "Mulligan — shuffle back and draw 5"],
  );
  assert.equal(engineSnapshot(match, "runner").legal.length, 0);
  assert.equal(engineSnapshot(match, "spectator").legal.length, 0);

  await match.submit(match.tokens.corp, "corp-mulligan", { type: "mulligan" });
  const after = match.hiddenIds("corp");
  assert.equal(after.hand.length, 5);
  assert.deepEqual([...after.hand, ...after.deck].sort(), pile);
  const runnerView = JSON.stringify(engineSnapshot(match, "runner"));
  for (const id of after.hand) assert.equal(runnerView.includes(id), false, id);
  const log = JSON.stringify(match.gameLog());
  assert.match(log, /Mulligan/);
  for (const id of pile) assert.equal(log.includes(id), false, id);

  await assert.rejects(() => match.submit(match.tokens.corp, "corp-again", { type: "mulligan" }), /not legal/);
  const runner = engineSnapshot(match, "runner");
  assert.equal((runner.view as { timingKey: string }).timingKey, "opening.runnerMulligan");
  assert.equal(runner.legal.length, 2);
  await match.submit(match.tokens.runner, "runner-keep", { type: "keep_starting_hand" });
  const started = engineSnapshot(match, "corp");
  const startedView = started.view as { timingKey: string; self: { clicks: number; hand: string[] } };
  assert.equal(startedView.timingKey, "corp.takeAction");
  assert.equal(startedView.self.clicks, 3);
  assert.equal(startedView.self.hand.length, 6);
  assert.equal(
    started.legal.some((item) => item.intent.type === "pass_window"),
    false,
  );
  assert.deepEqual(
    started.log.map((entry) => entry.summary),
    ["Corp: Mulligan — shuffle back and draw 5", "Corp action rejected", "Runner: Keep this hand"],
  );
});

test("choosing a log entry restores that position", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "corp-keep", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "runner-keep", { type: "keep_starting_hand" });
  let corp = engineSnapshot(match, "corp");
  for (let n = 0; n < 6 && !corp.legal.some((item) => item.intent.type === "basic_gain_credit"); n += 1) {
    const pass = corp.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(pass);
    await match.submit(match.tokens.corp, `pass-${n}`, pass.intent);
    corp = engineSnapshot(match, "corp");
  }
  const atStart = corp;
  const startSeq = atStart.log.at(-1)!.seq;
  const startView = atStart.view as { timingKey: string; self: { clicks: number; credits: number; hand: string[] } };
  const gain = atStart.legal.find((item) => item.intent.type === "basic_gain_credit");
  assert.ok(gain);
  await match.submit(match.tokens.corp, "gain", gain.intent);
  const after = engineSnapshot(match, "corp");
  assert.equal(after.log.length, startSeq + 1);
  assert.equal((after.view as { self: { clicks: number } }).self.clicks, startView.self.clicks - 1);

  await assert.rejects(() => match.seek(match.tokens.runner, startSeq), /log page/);
  const restored = await match.seek(match.tokens.log, startSeq);
  assert.equal(restored.viewer, "log");
  assert.equal(restored.legal.length, 0);
  const logJson = JSON.stringify(restored);
  for (const id of startView.self.hand) assert.equal(logJson.includes(id), false, id);
  const corpAgain = engineSnapshot(match, "corp");
  const restoredView = corpAgain.view as {
    timingKey: string;
    self: { clicks: number; credits: number; hand: string[] };
  };
  assert.equal(restoredView.timingKey, startView.timingKey);
  assert.equal(restoredView.self.clicks, startView.self.clicks);
  assert.equal(restoredView.self.credits, startView.self.credits);
  assert.deepEqual(restoredView.self.hand, startView.self.hand);
  assert.equal(restored.log.length, startSeq);
  assert.equal(restored.log.at(-1)?.summary, atStart.log.at(-1)?.summary);
  const watching = engineSnapshot(match, "spectator");
  assert.equal((watching.view as { timingKey: string }).timingKey, startView.timingKey);
  assert.equal(watching.log.length, startSeq);
  const runnerJson = JSON.stringify(engineSnapshot(match, "runner"));
  for (const id of startView.self.hand) assert.equal(runnerJson.includes(id), false, id);

  const again = await match.seek(match.tokens.log, startSeq);
  assert.equal(again.log.length, startSeq);
  await assert.rejects(() => match.seek(match.tokens.log, startSeq + 5), /Unknown log position/);

  const replay = match
    .snapshotForToken(match.tokens.corp)
    .legal.find((item) => item.intent.type === "basic_gain_credit");
  assert.ok(replay);
  await match.submit(match.tokens.corp, "gain", replay.intent);
  assert.equal(engineSnapshot(match, "corp").log.at(-1)?.summary, "Corp: Gain 1 credit — 1 click");

  await match.concede(match.tokens.corp);
  assert.equal(engineSnapshot(match, "runner").result.done, true);
  const resumed = await match.seek(match.tokens.log, startSeq);
  assert.equal(resumed.result.done, false);
  assert.equal(resumed.result.winner, null);
});

test("legal plays name the card and the cost", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "corp-keep", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "runner-keep", { type: "keep_starting_hand" });
  let corp = engineSnapshot(match, "corp");
  for (let n = 0; n < 6 && !corp.legal.some((item) => item.intent.type === "basic_gain_credit"); n += 1) {
    const pass = corp.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(pass, corp.legal.map((item) => item.label).join(" | "));
    await match.submit(match.tokens.corp, `pass-${n}`, pass.intent);
    corp = engineSnapshot(match, "corp");
  }
  const labels = corp.legal.map((item) => item.label);
  assert.ok(labels.includes("Gain 1 credit — 1 click"), labels.join(" | "));
  assert.ok(labels.includes("Draw 1 card — 1 click"));
  const install = labels.find((label) => label.startsWith("Install "));
  assert.ok(install, labels.join(" | "));
  assert.match(install, /— 1 click(?:, \d+¢)?/);
  assert.equal(
    labels.some((label) => /cardId=/.test(label)),
    false,
  );
  const hand = (corp.view as { self: { hand: string[] } }).self.hand;
  assert.ok(hand.length > 0);
  assert.ok((corp.glossary[hand[0]!]?.cost ?? "").length > 0);
  for (const id of hand) {
    assert.ok((corp.glossary[id]?.text ?? "").length > 0, corp.glossary[id]?.title);
  }
  const gain = corp.legal.find((item) => item.intent.type === "basic_gain_credit");
  assert.ok(gain);
  assert.equal(gain.source, "basic");
  assert.ok(
    corp.legal.every((item) => item.source === "basic"),
    corp.legal.map((item) => `${item.source} ${item.label}`).join(" | "),
  );
  const clicksBefore = (corp.view as { self: { clicks: number } }).self.clicks;
  await match.submit(match.tokens.corp, "gain", gain.intent);
  const afterGain = engineSnapshot(match, "corp");
  const afterView = afterGain.view as { timingKey: string; self: { clicks: number } };
  assert.equal(afterView.timingKey, "corp.takeAction");
  assert.equal(afterView.self.clicks, clicksBefore - 1);
  assert.equal(
    afterGain.legal.some((item) => item.intent.type === "pass_window"),
    false,
  );
  assert.equal(afterGain.log.at(-1)?.summary, "Corp: Gain 1 credit — 1 click");
  const runnerLog = engineSnapshot(match, "runner").log.at(-1)?.summary;
  assert.equal(runnerLog, "Corp: Gain 1 credit — 1 click");

  const opening = engineSnapshot(match, "corp");
  const openingHand = (opening.view as { self: { hand: string[] } }).self.hand;
  for (const id of openingHand) {
    assert.equal(JSON.stringify(engineSnapshot(match, "runner")).includes(id), false);
  }
});

test("a visible card carries its printing code and the other seat does not receive it", () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  const hand = (corp.view as { self: { hand: string[] } }).self.hand;
  assert.ok(hand.length > 0);
  const codes = hand.map((id) => corp.glossary[id]?.code);
  for (const code of codes) assert.match(code ?? "", /^\d{5}$/);
  for (const id of hand) {
    assert.equal((corp.glossary[id]?.cost ?? "").includes("install"), false, corp.glossary[id]?.title);
  }
  const runner = engineSnapshot(match, "runner");
  const grip = (runner.view as { self: { hand: string[] } }).self.hand;
  assert.ok(grip.some((id) => (runner.glossary[id]?.cost ?? "").includes("install")));
  const hiddenFrom = (token: string) =>
    new Set(Object.values(match.snapshotForToken(token).glossary).map((card) => card.code));
  const runnerCodes = hiddenFrom(match.tokens.runner);
  const spectator = engineSnapshot(match, "spectator");
  const spectatorCodes = new Set(Object.values(spectator.glossary).map((card) => card.code));
  for (const code of codes) {
    assert.ok(code);
    assert.equal(runnerCodes.has(code), false, code);
    assert.equal(spectatorCodes.has(code), false, code);
  }
});

test("a seat is not offered an install it cannot pay for", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "corp-keep", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "runner-keep", { type: "keep_starting_hand" });
  for (let n = 0; n < 12; n += 1) {
    const corp = engineSnapshot(match, "corp");
    const timing = (corp.view as { timingKey: string }).timingKey;
    if (timing.startsWith("runner.")) break;
    const next = corp.legal.find(
      (item) =>
        item.intent.type === "basic_gain_credit" ||
        item.intent.type === "discard_to_hand_size" ||
        item.intent.type === "choose_option" ||
        item.intent.type === "pass_window",
    );
    assert.ok(next, `${timing}: ${corp.legal.map((item) => item.label).join(" | ")}`);
    await match.submit(match.tokens.corp, `corp-${n}`, next.intent);
  }
  let runner = engineSnapshot(match, "runner");
  assert.equal((runner.view as { timingKey: string }).timingKey, "runner.takeAction");
  for (let n = 0; n < 8; n += 1) {
    const view = runner.view as { timingKey: string; self: { credits: number; clicks: number } };
    if (view.timingKey !== "runner.takeAction" || view.self.clicks < 1) break;
    const installs = runner.legal.filter((item) => item.intent.type === "basic_install");
    for (const item of installs) {
      const cost = Number(item.label.match(/(\d+)¢/)?.[1]);
      assert.ok(cost <= view.self.credits, `${item.label} with ${view.self.credits}¢`);
    }
    const drain = installs
      .map((item) => ({ item, cost: Number(item.label.match(/(\d+)¢/)?.[1]) }))
      .filter((row) => row.cost > 0)
      .sort((a, b) => b.cost - a.cost)[0];
    if (!drain) break;
    await match.submit(match.tokens.runner, `install-${n}`, drain.item.intent);
    runner = engineSnapshot(match, "runner");
  }
});

test("the runner can access the top of an unprotected R&D without learning the card first", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  for (let i = 0; i < 20; i += 1) {
    const corp = engineSnapshot(match, "corp");
    if (String((corp.view as { timingKey: string }).timingKey).startsWith("runner.")) break;
    const choice =
      corp.legal.find((item) => item.intent.type === "basic_gain_credit") ??
      corp.legal.find((item) => item.intent.type === "pass_window" || item.intent.type === "discard_to_hand_size") ??
      corp.legal[0];
    assert.ok(choice);
    await match.submit(match.tokens.corp, `corp-${i}`, choice.intent);
  }
  const running = engineSnapshot(match, "runner");
  const run = running.legal.find((item) => item.intent.type === "basic_run" && item.intent.serverId === "rd");
  assert.ok(run);
  await match.submit(match.tokens.runner, "run-rd", run.intent);
  // A server with no ice still has a Movement Phase: the Runner may jack
  // out before approaching the server (CR 6.9.1f, 6.9.4c).
  const moving = engineSnapshot(match, "runner");
  assert.ok(moving.legal.some((item) => item.intent.type === "jack_out"));
  const onward = moving.legal.find((item) => item.intent.type === "continue_run");
  assert.ok(onward, moving.legal.map((item) => item.label).join(" | "));
  await match.submit(match.tokens.runner, "continue-rd", onward.intent);
  await answerBreachQuestion(match);
  const breach = engineSnapshot(match, "runner");
  const access = breach.legal.find((item) => item.intent.type === "access_card");
  assert.ok(access);
  assert.equal(access.label, "Access the top card of R&D");
  const hidden = secretCardIds(match, "corp");
  const before = JSON.stringify(breach);
  for (const id of hidden) assert.equal(before.includes(id), false, id);
  for (const id of hidden) assert.equal(JSON.stringify(access.intent).includes(id), false);
  const after = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "access-rd", access.intent));
  const line = after.log.at(-1);
  assert.match(line?.summary ?? "", /^Runner: Access /);
  assert.notEqual(line?.summary, "Runner: Access the top card of R&D");
  const view = after.view as { run?: { accessingCardId?: string | null } };
  const accessedId = view.run?.accessingCardId;
  const seen = accessedId ? after.glossary[accessedId] : after.access;
  assert.ok(seen?.title);
  assert.match(line?.summary ?? "", new RegExp(seen.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(engineSnapshot(match, "spectator").access, undefined);
  const revealed = hidden.filter((id) => JSON.stringify(after).includes(id));
  assert.ok(revealed.length <= 1);
  if (revealed[0]) assert.ok(after.glossary[revealed[0]]?.title);
  for (const id of hidden) {
    if (id !== revealed[0]) assert.equal(JSON.stringify(after).includes(id), false, id);
  }
});

test("a run event names the server on each button", async () => {
  const match = createMatch({
    setup: () => {
      const state = learnToPlaySetup(SEED);
      const id =
        state.runner.deck.find((cardId) => state.cards[cardId]?.defId === "jailbreak") ??
        state.runner.hand.find((cardId) => state.cards[cardId]?.defId === "jailbreak");
      assert.ok(id);
      state.runner.deck = state.runner.deck.filter((cardId) => cardId !== id);
      if (!state.runner.hand.includes(id)) state.runner.hand.push(id);
      state.cards[id]!.zone = "runner:grip";
      return state;
    },
  });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  for (let i = 0; i < 20; i += 1) {
    const corp = engineSnapshot(match, "corp");
    if (String((corp.view as { timingKey: string }).timingKey).startsWith("runner.")) break;
    const choice =
      corp.legal.find((item) => item.intent.type === "basic_gain_credit") ??
      corp.legal.find((item) => item.intent.type === "pass_window" || item.intent.type === "discard_to_hand_size") ??
      corp.legal[0];
    assert.ok(choice);
    await match.submit(match.tokens.corp, `corp-${i}`, choice.intent);
  }
  const runner = engineSnapshot(match, "runner");
  const plays = runner.legal.filter((item) => item.label.startsWith("Play Jailbreak"));
  assert.ok(plays.length >= 2, runner.legal.map((item) => item.label).join(" | "));
  assert.ok(plays.some((item) => item.label.includes("HQ")));
  assert.ok(plays.some((item) => item.label.includes("R&D")));
  for (const item of plays) {
    if (item.intent.type !== "play_event" || !item.intent.serverId) continue;
    const serverId = item.intent.serverId;
    const name = serverId === "hq" ? "HQ" : serverId === "rd" ? "R&D" : serverId;
    assert.ok(item.label.includes(name), item.label);
  }
});

test("card abilities are marked separately from basic actions", () => {
  assert.equal(actionSource("basic_gain_credit"), "basic");
  assert.equal(actionSource("basic_draw"), "basic");
  assert.equal(actionSource("basic_install"), "basic");
  assert.equal(actionSource("play_event"), "basic");
  assert.equal(actionSource("play_operation"), "basic");
  assert.equal(actionSource("basic_run"), "basic");
  assert.equal(actionSource("rez_ice"), "basic");
  assert.equal(actionSource("access_card"), "basic");
  assert.equal(actionSource("use_paid_ability"), "card");
  assert.equal(actionSource("use_identity_ability"), "card");
  assert.equal(actionSource("break_subroutine"), "card");
  assert.equal(actionSource("break_bioroid_subroutine"), "card");
  assert.equal(actionSource("choose_option"), "card");
});

test("smartware starts empty, loads 3 credits for a click, and has no click ability to take them", () => {
  const state = learnToPlaySetup(SEED);
  const card = Object.values(state.cards).find((item) => item.defId === "smartware-distributor");
  assert.ok(card);
  state.runner.deck = state.runner.deck.filter((id) => id !== card.id);
  state.runner.hand = state.runner.hand.filter((id) => id !== card.id);
  state.runner.hand.push(card.id);
  card.zone = "runner:grip";
  state.activeSide = "runner";
  state.timingKey = "runner.takeAction";
  state.runner.clicks = 5;
  const installed = applyIntent(state, {
    type: "basic_install",
    cardId: card.id,
    destination: { kind: "installed" },
  });
  assert.equal(installed.ok, true);
  if (!installed.ok) return;
  assert.equal(installed.state.cards[card.id]?.hostedCredits, undefined);
  const take = {
    type: "use_paid_ability" as const,
    cardId: card.id,
    abilityId: "smartware-take",
  };
  assert.equal(
    queryLegality(installed.state).legal.some(
      (entry) => entry.action.type === "use_paid_ability" && entry.action.abilityId === "smartware-take",
    ),
    false,
  );
  const emptyInstall = applyIntent(installed.state, take);
  assert.equal(emptyInstall.ok, false);
  assert.equal(
    queryLegality(installed.state).legal.some(
      (entry) => entry.action.type === "use_paid_ability" && entry.action.abilityId === "smartware-load",
    ),
    false,
  );
  const atTakeAction = (current: typeof installed.state) => {
    assert.equal(current.timingKey, "runner.actionPaw");
    // The Runner passes, then the Corp, which receives priority even with
    // nothing to do (CR 9.2.7a).
    const passed = applyIntent(current, { type: "pass_window" });
    assert.equal(passed.ok, true);
    if (!passed.ok) return current;
    assert.equal(passed.state.timingKey, "runner.actionPaw");
    const corpPassed = applyIntent(passed.state, { type: "pass_window" });
    assert.equal(corpPassed.ok, true);
    if (!corpPassed.ok) return current;
    assert.equal(corpPassed.state.timingKey, "runner.takeAction");
    return corpPassed.state;
  };
  const readyToLoad = atTakeAction(installed.state);
  const loaded = applyIntent(readyToLoad, {
    type: "use_paid_ability",
    cardId: card.id,
    abilityId: "smartware-load",
  });
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.equal(loaded.state.cards[card.id]?.hostedCredits, 3);
  // Taking a credit is not a click ability: Smartware Distributor gives 1
  // when the Runner's turn begins (cards v1.148.4, CR 1.2.1), so the take
  // is never offered and its old ability id is refused.
  const ready = atTakeAction(loaded.state);
  assert.equal(
    queryLegality(ready).legal.some(
      (entry) => entry.action.type === "use_paid_ability" && entry.action.abilityId === "smartware-take",
    ),
    false,
  );
  const refused = applyIntent(ready, take);
  assert.equal(refused.ok, false);
  assert.equal(ready.cards[card.id]?.hostedCredits, 3);
});

test("the runner does not learn the name of an unrezzed Corp install", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  let corp = engineSnapshot(match, "corp");
  for (let n = 0; n < 6 && !corp.legal.some((item) => item.intent.type === "basic_install"); n += 1) {
    const pass = corp.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(pass);
    await match.submit(match.tokens.corp, `pass-${n}`, pass.intent);
    corp = engineSnapshot(match, "corp");
  }
  const install = corp.legal.find(
    (item) => item.intent.type === "basic_install" && item.intent.destination.kind === "new_remote",
  );
  assert.ok(install);
  const title = install.label.replace(/^Install /, "").replace(/ (?:in|protecting|hosted) .*/, "");
  assert.ok(title.length > 0);
  await match.submit(match.tokens.corp, "install", install.intent);
  const corpLine = engineSnapshot(match, "corp").log.at(-1)?.summary ?? "";
  const runnerLine = engineSnapshot(match, "runner").log.at(-1)?.summary ?? "";
  const spectatorLine = engineSnapshot(match, "spectator").log.at(-1)?.summary ?? "";
  assert.match(corpLine, new RegExp(`Corp: Install ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} in a new remote`));
  assert.equal(runnerLine.includes(title), false);
  assert.match(runnerLine, /^Corp: Install a card in a new remote/);
  assert.equal(spectatorLine, runnerLine);
  assert.equal(JSON.stringify(engineSnapshot(match, "runner")).includes(title), false);
});

/**
 * Pass the Corp's (R)(S) window before its click, which waits for the Corp
 * whenever it has a facedown card installed (CR 5.6.2a, 10.2.2a).
 */
let passCount = 0;
async function passCorpWindow(match: ReturnType<typeof createMatch>): Promise<void> {
  const corp = engineSnapshot(match, "corp");
  if ((corp.view as { timingKey: string }).timingKey !== "corp.actionPaw") return;
  const pass = corp.legal.find((item) => item.intent.type === "pass_window");
  assert.ok(pass);
  passCount += 1;
  await match.submit(match.tokens.corp, `corp-window-pass-${passCount}`, pass.intent);
}

/** A deal whose opening Corp hand holds an asset. */
function setupWithCorpAsset(): () => ReturnType<typeof learnToPlaySetup> {
  for (let seed = 1; seed < 200; seed += 1) {
    const dealt = learnToPlaySetup(seed);
    if (dealt.corp.hand.some((id) => dealt.cards[id]?.type === "asset")) {
      return () => learnToPlaySetup(seed);
    }
  }
  throw new Error("No seed deals the Corp an asset");
}

test("declining to rez an installed asset is not written to the log", async () => {
  const match = createMatch({ setup: setupWithCorpAsset() });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  let corp = engineSnapshot(match, "corp");
  for (let n = 0; n < 6 && !corp.legal.some((item) => item.intent.type === "basic_install"); n += 1) {
    const pass = corp.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(pass);
    await match.submit(match.tokens.corp, `pass-${n}`, pass.intent);
    corp = engineSnapshot(match, "corp");
  }
  const install = corp.legal.find((item) => {
    if (item.intent.type !== "basic_install" || item.intent.destination.kind !== "new_remote") return false;
    return corp.glossary[item.intent.cardId]?.type === "asset";
  });
  assert.ok(install);
  await match.submit(match.tokens.corp, "install", install.intent);
  const installed = engineSnapshot(match, "corp");
  // Each role numbers the lines it reads; the passes are not among them.
  const installSeq = installed.log.at(-1)!.seq;
  assert.match(installed.log.at(-1)?.summary ?? "", /Install /);
  const decline = installed.legal.find((item) => item.intent.type === "pass_window");
  assert.ok(decline);
  await match.submit(match.tokens.corp, "decline-rez", decline.intent);
  for (const token of [match.tokens.corp, match.tokens.runner, match.tokens.log]) {
    const shown = match.snapshotForToken(token);
    assert.equal(
      shown.log.some((entry) => /Pass/.test(entry.summary)),
      false,
    );
    assert.equal(shown.log.at(-1)?.seq, installSeq);
    assert.equal(shown.logPosition, installSeq);
  }
  assert.match(JSON.stringify(match.gameLog()), /Pass/);
  const rewound = await match.seek(match.tokens.log, installSeq);
  assert.equal(rewound.logPosition, installSeq);
  const again = engineSnapshot(match, "corp");
  assert.ok(again.legal.some((item) => item.intent.type === "pass_window"));
  assert.ok(again.legal.some((item) => item.intent.type === "rez_asset"));
});

test("archives offers only the latest card, faceup or facedown", () => {
  const faceupOnTop = learnToPlaySetup(SEED);
  const facedownId = faceupOnTop.corp.hand[0];
  const faceupId = faceupOnTop.corp.deck[0];
  assert.ok(facedownId && faceupId);
  const bury = (id: string, faceup: boolean) => {
    faceupOnTop.corp.hand = faceupOnTop.corp.hand.filter((cardId) => cardId !== id);
    faceupOnTop.corp.deck = faceupOnTop.corp.deck.filter((cardId) => cardId !== id);
    faceupOnTop.corp.discardPile.push(id);
    faceupOnTop.cards[id]!.zone = "corp:archives";
    faceupOnTop.cards[id]!.faceup = faceup;
    faceupOnTop.cards[id]!.rezzed = false;
  };
  bury(facedownId, false);
  bury(faceupId, true);
  const shown = createMatch({ setup: () => faceupOnTop });
  const runner = engineSnapshot(shown, "runner");
  const corp = engineSnapshot(shown, "corp");
  const watching = engineSnapshot(shown, "spectator");
  const runnerTop = (runner.view as { opponent: { discardPileTop: { faceup: boolean; id?: string } } }).opponent
    .discardPileTop;
  const corpTop = (corp.view as { self: { discardPileTop: { faceup: boolean; id?: string } } }).self.discardPileTop;
  const spectatorTop = (watching.view as { corp: { discardPileTop: { faceup: boolean; id?: string } } }).corp
    .discardPileTop;
  assert.deepEqual(runnerTop, { faceup: true, id: faceupId });
  assert.deepEqual(corpTop, { faceup: true, id: faceupId });
  assert.deepEqual(spectatorTop, { faceup: true, id: faceupId });
  assert.equal(runner.glossary[faceupId]?.title, faceupOnTop.cards[faceupId]?.title);
  assert.equal(JSON.stringify(runner).includes(facedownId), false);

  const facedownOnTop = learnToPlaySetup(SEED);
  const older = facedownOnTop.corp.deck[0];
  const newer = facedownOnTop.corp.hand[0];
  assert.ok(older && newer);
  const stack = (id: string, faceup: boolean) => {
    facedownOnTop.corp.hand = facedownOnTop.corp.hand.filter((cardId) => cardId !== id);
    facedownOnTop.corp.deck = facedownOnTop.corp.deck.filter((cardId) => cardId !== id);
    facedownOnTop.corp.discardPile.push(id);
    facedownOnTop.cards[id]!.zone = "corp:archives";
    facedownOnTop.cards[id]!.faceup = faceup;
    facedownOnTop.cards[id]!.rezzed = false;
  };
  stack(older, true);
  stack(newer, false);
  const hidden = createMatch({ setup: () => facedownOnTop });
  const hiddenRunner = engineSnapshot(hidden, "runner");
  const hiddenCorp = engineSnapshot(hidden, "corp");
  assert.deepEqual((hiddenRunner.view as { opponent: { discardPileTop: unknown } }).opponent.discardPileTop, {
    faceup: false,
  });
  assert.deepEqual((hiddenCorp.view as { self: { discardPileTop: unknown } }).self.discardPileTop, { faceup: false });
  assert.equal(JSON.stringify(hiddenRunner).includes(newer), false);
  assert.equal(JSON.stringify(engineSnapshot(hidden, "spectator")).includes(newer), false);
});

test("the heap offers only the latest card, and a faceup card is visible", () => {
  const state = learnToPlaySetup(SEED);
  const older = state.runner.deck[0];
  const newer = state.runner.hand[0];
  assert.ok(older && newer);
  const bury = (id: string) => {
    state.runner.hand = state.runner.hand.filter((cardId) => cardId !== id);
    state.runner.deck = state.runner.deck.filter((cardId) => cardId !== id);
    state.runner.discardPile.push(id);
    state.cards[id]!.zone = "runner:heap";
    state.cards[id]!.faceup = true;
  };
  bury(older);
  bury(newer);
  const match = createMatch({ setup: () => state });
  const expected = { faceup: true, id: newer };
  const runner = engineSnapshot(match, "runner");
  const corp = engineSnapshot(match, "corp");
  const watching = engineSnapshot(match, "spectator");
  assert.deepEqual((runner.view as { self: { discardPileTop: unknown } }).self.discardPileTop, expected);
  assert.deepEqual((corp.view as { opponent: { discardPileTop: unknown } }).opponent.discardPileTop, expected);
  assert.deepEqual((watching.view as { runner: { discardPileTop: unknown } }).runner.discardPileTop, expected);
  assert.equal(corp.glossary[newer]?.title, state.cards[newer]?.title);
  assert.equal(corp.glossary[older]?.title, state.cards[older]?.title);
});

test("concede ends the game and the match stays available", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.concede(match.tokens.corp);
  const result = match.result();
  assert.equal(result.done, true);
  assert.equal(result.winner, "runner");
  assert.equal(result.hostEnd, "concede");
  assert.equal(getMatch(match.id), match);
  await assert.rejects(() => match.submit(match.tokens.runner, "late", { type: "pass_window" }), /over/);
});

test("an advanced facedown card shows its advancement counters to every seat", () => {
  const state = learnToPlaySetup(SEED);
  const agenda = Object.values(state.cards).find((card) => card.defId === "offworld-office");
  assert.ok(agenda);
  state.corp.deck = state.corp.deck.filter((id) => id !== agenda.id);
  state.corp.hand = state.corp.hand.filter((id) => id !== agenda.id);
  agenda.zone = "server:remote-1:root";
  agenda.rezzed = false;
  agenda.faceup = false;
  agenda.advancementCounters = 1;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: [agenda.id] };

  const match = createMatch({ setup: () => state });
  const installed = (snap: ReturnType<typeof match.snapshotForToken>) => {
    const servers = (
      snap.view as { servers: { root?: { title: string | null; advancementCounters?: number | null }[] }[] }
    ).servers;
    return (
      servers.find((server) => (server as { id?: string }).id === "remote-1")?.root?.[0] ??
      servers.flatMap((server) => server.root ?? []).find((card) => (card.advancementCounters ?? 0) > 0)
    );
  };
  const corpCard = installed(engineSnapshot(match, "corp"));
  const watching = installed(engineSnapshot(match, "spectator"));
  assert.equal(corpCard?.advancementCounters, 1);
  assert.equal(corpCard?.title, "Offworld Office");
  assert.equal(watching?.advancementCounters, 1);
  assert.equal(watching?.title ?? null, null);
});

test("hosted credits show on the card for every seat", () => {
  const state = learnToPlaySetup(SEED);
  const hidden = Object.values(state.cards).find((card) => card.defId === "nico-campaign");
  const program = Object.values(state.cards).find((card) => card.defId === "smartware-distributor");
  assert.ok(hidden);
  assert.ok(program);
  for (const card of [hidden, program]) {
    state.corp.deck = state.corp.deck.filter((id) => id !== card.id);
    state.corp.hand = state.corp.hand.filter((id) => id !== card.id);
    state.runner.deck = state.runner.deck.filter((id) => id !== card.id);
    state.runner.hand = state.runner.hand.filter((id) => id !== card.id);
  }
  hidden.zone = "server:remote-1:root";
  hidden.rezzed = false;
  hidden.faceup = false;
  hidden.hostedCredits = 9;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: [hidden.id] };
  program.zone = "runner:installed";
  program.faceup = true;
  program.hostedCredits = 3;
  state.runner.installed = [program.id];

  const match = createMatch({ setup: () => state });
  const corp = engineSnapshot(match, "corp");
  const runner = engineSnapshot(match, "runner");
  const watching = engineSnapshot(match, "spectator");
  const root = (snap: ReturnType<typeof match.snapshotForToken>) =>
    (snap.view as { servers: { id: string; root?: { title: string | null; hosted?: number }[] }[] }).servers.find(
      (server) => server.id === "remote-1",
    )?.root?.[0];
  assert.equal(root(corp)?.hosted, 9);
  assert.equal(root(corp)?.title, "Nico Campaign");
  assert.equal(root(runner)?.hosted, 9);
  assert.equal(root(runner)?.title, null);
  assert.equal(root(watching)?.hosted, 9);
  assert.equal(root(watching)?.title ?? null, null);
  assert.equal((root(watching) as { code?: string; type?: string } | undefined)?.code, undefined);
  // The image link names the card as plainly as its title (CR 10.2.2a).
  assert.equal((root(runner) as { image?: string } | undefined)?.image, undefined);
  assert.equal((root(watching) as { image?: string } | undefined)?.image, undefined);
  assert.equal((root(watching) as { type?: string } | undefined)?.type, undefined);
  assert.equal(JSON.stringify(runner).includes("Nico Campaign"), false);
  assert.equal(JSON.stringify(watching).includes("Nico Campaign"), false);

  const installedHosted = (entries: unknown) => {
    const list = entries as Array<string | { id?: string; hosted?: number; title?: string }>;
    const found = list.find((entry) =>
      typeof entry === "string"
        ? entry === program.id
        : entry.id === program.id || entry.title === "Smartware Distributor",
    );
    return typeof found === "string" ? corp.glossary[found]?.hosted : found?.hosted;
  };
  assert.equal(installedHosted((corp.view as { opponent: { installed: unknown } }).opponent.installed), 3);
  assert.equal(installedHosted((runner.view as { self: { installed: unknown } }).self.installed), 3);
  assert.equal(installedHosted((watching.view as { runner: { installed: unknown } }).runner.installed), 3);
  const watchingInstalled = (
    watching.view as { runner: { installed: { title?: string; type?: string; code?: string }[] } }
  ).runner.installed[0];
  assert.equal(watchingInstalled?.title, "Smartware Distributor");
  assert.equal(watchingInstalled?.type, "resource");
  assert.match(watchingInstalled?.code ?? "", /^\d{5}$/);
});

test("every seat sees both identity cards", () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  const runner = engineSnapshot(match, "runner");
  const watching = engineSnapshot(match, "spectator");
  const identityId = (snap: ReturnType<typeof match.snapshotForToken>, side: "corp" | "runner") => {
    if (snap.viewer === "spectator") {
      return (snap.view as { corp: { identityId: string }; runner: { identityId: string } })[side].identityId;
    }
    const view = snap.view as { self: { identityId: string }; opponent: { identityId: string } };
    return (snap.viewer === side ? view.self : view.opponent).identityId;
  };
  for (const snap of [corp, runner, watching]) {
    for (const side of ["corp", "runner"] as const) {
      const card = snap.glossary[identityId(snap, side)];
      assert.equal(card?.type, "identity");
      assert.match(card?.code ?? "", /^\d{5}$/);
      assert.equal(card?.image, cardImageUrl(card!.code!));
      assert.ok(card?.title);
    }
  }
  assert.equal(identityId(watching, "corp") === identityId(corp, "corp"), true);
  assert.equal(identityId(watching, "runner") === identityId(runner, "runner"), true);
});

test("a flipped identity shows its faceup face name (CR 3.1.1a)", () => {
  const state = learnToPlaySetup(SEED);
  const corpIdentity = state.cards[state.corp.identityId];
  assert.ok(corpIdentity);
  // The pinned engine predates identityFaces in the data; inject the faces
  // the current cards data stores, then flip the identity.
  (corpIdentity as { identityFaces?: Array<{ title: string }> }).identityFaces = [
    { title: corpIdentity.title },
    { title: "Earth Station: Ascending to Orbit" },
  ];
  corpIdentity.identityFlipped = true;

  const match = createMatch({ setup: () => state });
  const watching = engineSnapshot(match, "spectator");
  const corpView = (watching.view as { corp: { identity: string | null } }).corp;
  assert.equal(corpView.identity, "Earth Station: Ascending to Orbit");
  assert.equal(watching.glossary[state.corp.identityId]?.title, "Earth Station: Ascending to Orbit");
  const code = watching.glossary[state.corp.identityId]?.code;
  assert.ok(code);
  assert.equal(watching.glossary[state.corp.identityId]?.image, cardImageUrl(code, 1));

  corpIdentity.identityFlipped = false;
  const unflipped = engineSnapshot(createMatch({ setup: () => state }), "spectator");
  assert.equal(unflipped.glossary[state.corp.identityId]?.image, cardImageUrl(code));
  assert.equal((unflipped.view as { corp: { identity: string | null } }).corp.identity, corpIdentity.title);
});

test("a spectator sees the face of a rezzed card", () => {
  const state = learnToPlaySetup(SEED);
  const shown = Object.values(state.cards).find((card) => card.defId === "nico-campaign");
  assert.ok(shown);
  state.corp.deck = state.corp.deck.filter((id) => id !== shown.id);
  state.corp.hand = state.corp.hand.filter((id) => id !== shown.id);
  shown.zone = "server:remote-1:root";
  shown.rezzed = true;
  shown.faceup = true;
  shown.hostedCredits = 9;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: [shown.id] };

  const watching = engineSnapshot(createMatch({ setup: () => state }), "spectator");
  const card = (
    watching.view as {
      servers: {
        id: string;
        root?: { title: string | null; type?: string; rezzed?: boolean; code?: string; hosted?: number }[];
      }[];
    }
  ).servers.find((server) => server.id === "remote-1")?.root?.[0];
  assert.equal(card?.title, "Nico Campaign");
  assert.equal(card?.type, "asset");
  assert.equal(card?.rezzed, true);
  assert.equal(card?.hosted, 9);
  assert.match(card?.code ?? "", /^\d{5}$/);
  assert.equal((card as { id?: string } | undefined)?.id, shown.id);
});

test("the Corp can see which ice an installed Runner card has chosen", () => {
  const state = learnToPlaySetup(SEED);
  const program = Object.values(state.cards).find((card) => card.defId === "smartware-distributor");
  const ice = Object.values(state.cards).find((card) => card.type === "ice");
  assert.ok(program);
  assert.ok(ice);
  state.runner.deck = state.runner.deck.filter((id) => id !== program.id);
  state.runner.hand = state.runner.hand.filter((id) => id !== program.id);
  program.zone = "runner:installed";
  program.faceup = true;
  program.chosenIceId = ice.id;
  ice.rezzed = true;
  ice.faceup = true;
  ice.zone = "server:hq:ice";
  state.corp.deck = state.corp.deck.filter((id) => id !== ice.id);
  state.corp.hand = state.corp.hand.filter((id) => id !== ice.id);
  state.servers.hq.ice = [...new Set([...state.servers.hq.ice, ice.id])];
  state.runner.installed = [program.id];

  const match = createMatch({ setup: () => state });
  const chosen = (entries: unknown) => {
    const list = entries as Array<string | { id?: string; chosenIceId?: string }>;
    const found = list.find((entry) => (typeof entry === "string" ? entry === program.id : entry.id === program.id));
    return typeof found === "string" ? undefined : found?.chosenIceId;
  };
  const corp = engineSnapshot(match, "corp");
  const watching = engineSnapshot(match, "spectator");
  assert.equal(chosen((corp.view as { opponent: { installed: unknown } }).opponent.installed), ice.id);
  assert.equal(chosen((watching.view as { runner: { installed: unknown } }).runner.installed), ice.id);
});

test("describeIntent uses Pass for pass_window and finish_access", () => {
  const state = learnToPlaySetup(SEED);
  assert.equal(describeIntent(state, { type: "pass_window" }), "Pass");
  assert.equal(describeIntent(state, { type: "finish_access" }), "Pass (mid-access)");
});

test("a card id says nothing about the card", async () => {
  const dealt = learnToPlaySetup(SEED);
  const slugs = new Set(Object.values(dealt.cards).flatMap((card) => (card.defId ? [card.defId] : [])));
  for (const card of Object.values(dealt.cards)) {
    if (card.type === "identity") continue;
    assert.match(card.id, /^[cr]_[0-9a-z]{6}$/);
    for (const slug of slugs) assert.equal(card.id.includes(slug), false, card.id);
  }
  // Two copies of one card cannot be told apart by id, and the ids do not
  // follow the order of the deck list.
  const again = learnToPlaySetup(SEED + 1);
  const firstIds = Object.keys(dealt.cards)
    .filter((id) => id.startsWith("c_"))
    .sort();
  const otherIds = Object.keys(again.cards)
    .filter((id) => id.startsWith("c_"))
    .sort();
  assert.notDeepEqual(firstIds, otherIds);
  // The same seed deals the same ids, so a stored log replays.
  assert.deepEqual(Object.keys(learnToPlaySetup(SEED).cards).sort(), Object.keys(dealt.cards).sort());

  const match = createMatch({ setup: setupWithCorpAsset() });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  await passCorpWindow(match);
  const corp = engineSnapshot(match, "corp");
  const install = corp.legal.find(
    (item) =>
      item.intent.type === "basic_install" &&
      item.intent.destination.kind === "new_remote" &&
      corp.glossary[item.intent.cardId]?.type === "asset",
  );
  assert.ok(install);
  assert.ok(install.intent.type === "basic_install");
  const installedId = install.intent.cardId;
  const slug = corp.glossary[installedId]?.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  assert.ok(slug);
  await match.submit(match.tokens.corp, "install", install.intent);
  const runner = JSON.stringify(engineSnapshot(match, "runner"));
  // The Runner sees that a card is there, by an id that does not name it.
  assert.equal(runner.includes(installedId), true);
  assert.equal(runner.includes(slug), false, slug);
});

test("no seat receives the random stream, the id counter, or the card refs' key", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  const refKey = (match as unknown as { state: { refKey?: string } }).state.refKey;
  assert.match(refKey ?? "", /^[0-9a-f]{64}$/, "every match is keyed with 32 random bytes");
  for (const role of ["corp", "runner", "spectator", "log"] as const) {
    const wire = JSON.stringify(match.snapshotForRole(role));
    for (const key of ["rngState", "idSeq", "activeOrder", "refKey", refKey!]) {
      assert.equal(wire.includes(key), false, `${role} ${key}`);
    }
  }
});

test("a Corp over its hand size picks the discard, and the Runner does not learn it", async () => {
  const match = createMatch({ setup: seededSetup });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  let picked: { id: string; title: string } | undefined;
  for (let n = 0; n < 12; n += 1) {
    const corp = engineSnapshot(match, "corp");
    if (String((corp.view as { timingKey: string }).timingKey).startsWith("runner.")) break;
    const options = corp.legal.filter((item) => item.intent.type === "choose_option");
    if (options.length > 0) {
      // Six cards in HQ and a hand size of five: every card is offered.
      assert.equal(options.length, 6);
      const pick = options.at(-2)!;
      assert.ok(pick.intent.type === "choose_option");
      const id = pick.intent.optionId.replace(/^choose-card:/, "");
      picked = { id, title: corp.glossary[id]!.title };
      await match.submit(match.tokens.corp, `corp-${n}`, pick.intent);
      continue;
    }
    const next =
      corp.legal.find((item) => item.intent.type === "basic_gain_credit") ??
      corp.legal.find((item) => item.intent.type === "discard_to_hand_size") ??
      corp.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(next, corp.legal.map((item) => item.label).join(" | "));
    await match.submit(match.tokens.corp, `corp-${n}`, next.intent);
  }
  assert.ok(picked, "the Corp was asked which card to discard");
  const after = engineSnapshot(match, "corp");
  const corpView = after.view as { self: { hand: string[] } };
  assert.equal(corpView.self.hand.length, 5);
  assert.equal(corpView.self.hand.includes(picked.id), false);
  // The Corp's own record names the card.
  assert.ok(after.log.some((entry) => entry.summary.includes(picked!.title)));

  // The discard came from HQ, so it is facedown in Archives (CR 4.4.6b).
  // The Runner's hand may hold a card of the same name, so check the log
  // and the Archives the Runner is sent rather than the whole snapshot.
  const runner = engineSnapshot(match, "runner");
  const runnerView = runner.view as {
    opponent: { discardPileCount: number; discardPileFaceup?: string[] };
  };
  assert.equal(runnerView.opponent.discardPileCount, 1);
  assert.deepEqual(runnerView.opponent.discardPileFaceup ?? [], []);
  assert.equal(runner.glossary[picked.id]?.title, undefined);
  for (const entry of runner.log) {
    if (entry.seat !== "corp") continue;
    assert.equal(entry.summary.includes(picked.title), false, entry.summary);
  }
  assert.ok(runner.log.some((entry) => entry.summary === "Corp: Choose a hidden card"));
  for (const role of ["spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    assert.equal(
      shown.log.some((entry) => entry.summary.includes(picked!.title)),
      false,
      role,
    );
  }
});

/** The seeded deal, both hands kept, with the Corp about to take an action. */
function atCorpTakeAction(): GameState {
  let state = learnToPlaySetup(SEED);
  const step = (intent: Intent) => {
    const applied = applyIntent(state, intent);
    assert.ok(applied.ok, applied.ok ? "" : applied.error);
    state = applied.state;
  };
  step({ type: "keep_starting_hand" });
  step({ type: "keep_starting_hand" });
  for (let n = 0; n < 8 && state.timingKey !== "corp.takeAction"; n += 1) step({ type: "pass_window" });
  assert.equal(state.timingKey, "corp.takeAction");
  return state;
}

/** The match's own board, which names every card. Only the debug view carries it. */
function boardOf(match: ReturnType<typeof createMatch>) {
  const board = match.snapshotForRole("debug").debug?.board;
  assert.ok(board);
  return board;
}

function cardOn(match: ReturnType<typeof createMatch>, id: string) {
  const board = boardOf(match);
  const piles = [
    board.corp.hand,
    board.corp.deck,
    board.corp.discard,
    ...board.servers.flatMap((server) => [server.ice, server.root]),
  ];
  const card = piles.flat().find((entry) => entry.id === id);
  assert.ok(card, id);
  return card;
}

test("a revealed card is written to every reader's log, and stays hidden on the board (CR 1.21.3)", async () => {
  const state = learnToPlaySetup(SEED);
  const atlas = instantiateCard("project-atlas", "atlas-1", "corp:score");
  atlas.faceup = true;
  atlas.agendaCounters = 1;
  state.cards["atlas-1"] = atlas;
  state.corp.scoreArea.push("atlas-1");
  const match = createMatch({ setup: () => state });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });

  // The search is a paid ability, so the Corp's first window stays open for it.
  let corp = engineSnapshot(match, "corp");
  const search = corp.legal.find((item) => item.intent.type === "use_paid_ability" && item.intent.cardId === "atlas-1");
  assert.ok(search, corp.legal.map((item) => item.label).join(" | "));
  await match.submit(match.tokens.corp, "search", search.intent);
  corp = engineSnapshot(match, "corp");
  const pick = corp.legal.find((item) => item.intent.type === "choose_option");
  assert.ok(pick && pick.intent.type === "choose_option");
  const id = pick.intent.optionId.replace(/^choose-card:/, "");
  const title = cardOn(match, id).title;
  await match.submit(match.tokens.corp, "pick", pick.intent);

  const line = `Project Atlas reveals ${title}`;
  for (const role of ["corp", "runner", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    assert.ok(shown.log.at(-1)?.summary.endsWith(line), `${role}: ${shown.log.at(-1)?.summary}`);
  }
  // The card went to HQ. The Runner read its name once and cannot follow it there.
  const runner = engineSnapshot(match, "runner");
  assert.equal(JSON.stringify(runner).includes(id), false);
  assert.equal(runner.glossary[id], undefined);
  assert.equal(cardOn(match, id).zone, "corp:hq");
  assert.equal(cardOn(match, id).faceup, false);
});

test("a Corp install says what it trashes, and the Runner is not told a facedown card's name (CR 8.5.6, 8.5.7)", async () => {
  const state = atCorpTakeAction();
  const place = (defId: string, id: string, zone: ZoneId) => {
    const card = instantiateCard(defId, id, zone);
    state.cards[id] = card;
    return card;
  };
  place("ice-wall", "hq-ice", "server:hq:ice");
  state.servers.hq.ice = ["hq-ice"];
  const oldAsset = place("pad-campaign", "old-asset", "server:remote-1:root");
  oldAsset.rezzed = true;
  oldAsset.faceup = true;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: ["old-asset"] };
  state.nextRemoteNumber = 2;
  state.corp.installed.push("hq-ice", "old-asset");
  place("enigma", "new-ice", "corp:hq");
  place("pad-campaign", "new-asset", "corp:hq");
  state.corp.hand.push("new-ice", "new-asset");
  state.corp.credits = 5;
  const match = createMatch({ setup: () => state });

  let corp = engineSnapshot(match, "corp");
  const trashFirst = corp.legal.find(
    (item) =>
      item.intent.type === "basic_install" &&
      item.intent.cardId === "new-ice" &&
      item.intent.destination.kind === "protect" &&
      item.intent.destination.serverId === "hq" &&
      item.intent.trashFirst === true,
  );
  assert.ok(trashFirst, corp.legal.map((item) => item.label).join(" | "));
  assert.match(trashFirst.label, /^Install Enigma protecting HQ, trashing cards there first/);
  const replace = corp.legal.find(
    (item) =>
      item.intent.type === "basic_install" &&
      item.intent.cardId === "new-asset" &&
      item.intent.destination.kind === "remote_root",
  );
  assert.ok(replace);
  // A hidden card going to a root that holds a card always asks what to
  // trash first, so the label does not show its type (CR 8.5.6a, 10.2.2a).
  assert.match(replace.label, /^Install PAD Campaign in remote 1, trashing cards there first/);

  // Trash the unrezzed ice first; the new ice then costs nothing (CR 8.5.6b).
  await match.submit(match.tokens.corp, "install-ice", trashFirst.intent);
  for (let n = 0; n < 3; n += 1) {
    corp = engineSnapshot(match, "corp");
    const options = corp.legal.filter((item) => item.intent.type === "choose_option");
    if (options.length === 0) break;
    const next =
      options.find((item) => item.intent.type === "choose_option" && item.intent.optionId === "cost-card:hq-ice") ??
      options.find((item) => item.intent.type === "choose_option" && item.intent.optionId === "cost-card-done");
    assert.ok(next, options.map((item) => item.label).join(" | "));
    await match.submit(match.tokens.corp, `trash-${n}`, next.intent);
  }
  const board = boardOf(match);
  assert.deepEqual(
    board.servers.find((server) => server.id === "hq")?.ice.map((card) => card.id),
    ["new-ice"],
  );
  assert.equal(cardOn(match, "hq-ice").zone, "corp:archives");
  assert.equal(cardOn(match, "hq-ice").faceup, false);
  assert.equal(board.corp.credits, 5);

  let runner = engineSnapshot(match, "runner");
  const corpLines = () => runner.log.filter((entry) => entry.seat === "corp").map((entry) => entry.summary);
  assert.ok(
    corpLines().some((line) => line.startsWith("Corp: Install a card protecting HQ, trashing cards there first")),
  );
  for (const line of corpLines()) {
    assert.equal(/Ice Wall|Enigma/.test(line), false, line);
  }
  const runnerView = runner.view as { opponent: { discardPileFaceup?: string[] } };
  assert.equal((runnerView.opponent.discardPileFaceup ?? []).includes("Ice Wall"), false);

  // The rezzed asset is replaced; both players can see it go (CR 8.5.6a).
  await passCorpWindow(match);
  corp = engineSnapshot(match, "corp");
  const replaceNow = corp.legal.find(
    (item) =>
      item.intent.type === "basic_install" &&
      item.intent.cardId === "new-asset" &&
      item.intent.destination.kind === "remote_root",
  );
  assert.ok(replaceNow);
  await match.submit(match.tokens.corp, "install-asset", replaceNow.intent);
  // The Corp picks the asset that must go itself (CR 8.5.6a).
  corp = engineSnapshot(match, "corp");
  const pickOld = corp.legal.find(
    (item) => item.intent.type === "choose_option" && item.intent.optionId === "cost-card:old-asset",
  );
  assert.ok(pickOld, corp.legal.map((item) => item.label).join(" | "));
  await match.submit(match.tokens.corp, "trash-old-asset", pickOld.intent);
  assert.deepEqual(
    boardOf(match)
      .servers.find((server) => server.id === "remote-1")
      ?.root.map((card) => card.id),
    ["new-asset"],
  );
  assert.equal(cardOn(match, "old-asset").zone, "corp:archives");
  assert.equal(cardOn(match, "old-asset").faceup, true);
  runner = engineSnapshot(match, "runner");
  assert.ok(
    corpLines().some((line) => line.startsWith("Corp: Install a card in remote 1, trashing cards there first")),
    corpLines().join(" | "),
  );
});

test("a hidden asset and a hidden upgrade installed over an asset look the same to the Runner, step by step (CR 8.5.6a, 10.2.2a)", async () => {
  /** The Corp installs `defId` from HQ into remote 1, which holds a rezzed PAD Campaign, and trashes it. */
  const play = async (defId: string) => {
    const state = atCorpTakeAction();
    const old = instantiateCard("pad-campaign", "old-asset", "server:remote-1:root");
    old.rezzed = true;
    old.faceup = true;
    state.cards["old-asset"] = old;
    state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: ["old-asset"] };
    state.nextRemoteNumber = 2;
    state.corp.installed.push("old-asset");
    state.cards["new-card"] = instantiateCard(defId, "new-card", "corp:hq");
    state.corp.hand.push("new-card");
    state.corp.credits = 5;
    const match = createMatch({ setup: () => state });
    const offers = engineSnapshot(match, "corp").legal.filter(
      (item) =>
        item.intent.type === "basic_install" &&
        item.intent.cardId === "new-card" &&
        item.intent.destination.kind === "remote_root" &&
        item.intent.destination.serverId === "remote-1",
    );
    // One offer for that root, whatever the card is.
    assert.equal(offers.length, 1, offers.map((item) => item.label).join(" | "));
    await match.submit(match.tokens.corp, "install", offers[0]!.intent);
    const seen: unknown[] = [];
    const runnerSees = () => {
      const runner = engineSnapshot(match, "runner");
      const view = runner.view as { pendingChoice?: unknown };
      seen.push({
        choice: view.pendingChoice ?? null,
        log: runner.log.filter((entry) => entry.seat === "corp").map((entry) => entry.summary),
      });
    };
    runnerSees();
    const pick = engineSnapshot(match, "corp").legal.find(
      (item) => item.intent.type === "choose_option" && item.intent.optionId === "cost-card:old-asset",
    );
    assert.ok(pick);
    await match.submit(match.tokens.corp, "trash-old", pick.intent);
    runnerSees();
    assert.equal(cardOn(match, "old-asset").zone, "corp:archives");
    return seen;
  };
  const asset = await play("launch-campaign");
  const upgrade = await play("manta-grid");
  assert.deepEqual(asset, upgrade);
});

test("Oaktown Renovation installed over a facedown asset or a facedown upgrade looks the same to the Runner and a spectator, step by step (CR 8.5.6a, 10.2.2a)", async () => {
  /** The Corp installs Oaktown Renovation, which installs only faceup, into remote 1, which holds facedown `rootDef`, and trashes it. */
  const play = async (rootDef: string) => {
    const state = atCorpTakeAction();
    state.cards["old-card"] = instantiateCard(rootDef, "old-card", "server:remote-1:root");
    state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: ["old-card"] };
    state.nextRemoteNumber = 2;
    state.corp.installed.push("old-card");
    state.cards["new-card"] = instantiateCard("oaktown-renovation", "new-card", "corp:hq");
    state.corp.hand.push("new-card");
    state.corp.credits = 5;
    const match = createMatch({ setup: () => state });
    const offers = engineSnapshot(match, "corp").legal.filter(
      (item) =>
        item.intent.type === "basic_install" &&
        item.intent.cardId === "new-card" &&
        item.intent.destination.kind === "remote_root" &&
        item.intent.destination.serverId === "remote-1",
    );
    // One offer for that root, whatever the facedown card is.
    assert.equal(offers.length, 1, offers.map((item) => item.label).join(" | "));
    await match.submit(match.tokens.corp, "install", offers[0]!.intent);
    const seen: unknown[] = [];
    const othersSee = () => {
      for (const role of ["runner", "spectator"] as const) {
        const snapshot = engineSnapshot(match, role);
        const view = snapshot.view as { pendingChoice?: unknown };
        seen.push({
          role,
          choice: view.pendingChoice ?? null,
          log: snapshot.log.filter((entry) => entry.seat === "corp").map((entry) => entry.summary),
        });
      }
    };
    othersSee();
    // The Runner is shown the choice (one hidden option), not nothing.
    const runner = engineSnapshot(match, "runner");
    assert.ok((runner.view as { pendingChoice?: unknown }).pendingChoice);
    // Oaktown Renovation installs faceup, so its name is open from step 8.5.16a (CR 10.2.3b).
    assert.ok(
      runner.log.some((entry) => entry.seat === "corp" && /Oaktown Renovation/.test(entry.summary)),
      runner.log.map((entry) => entry.summary).join(" | "),
    );
    const corpOptions = engineSnapshot(match, "corp")
      .legal.filter((item) => item.intent.type === "choose_option")
      .map((item) => (item.intent as { optionId: string }).optionId);
    const pick = engineSnapshot(match, "corp").legal.find(
      (item) => item.intent.type === "choose_option" && item.intent.optionId === "cost-card:old-card",
    );
    assert.ok(pick);
    await match.submit(match.tokens.corp, "trash-old", pick.intent);
    othersSee();
    assert.equal(cardOn(match, "old-card").zone, "corp:archives");
    assert.equal(cardOn(match, "new-card").zone, "server:remote-1:root");
    return { seen, corpOptions };
  };
  const asset = await play("pad-campaign");
  const upgrade = await play("manta-grid");
  assert.deepEqual(asset.seen, upgrade.seen);
  // The Corp's real options: the asset must go (CR 8.5.6a); the upgrade may stay.
  assert.ok(!asset.corpOptions.includes("cost-card-done"), asset.corpOptions.join(" | "));
  assert.ok(upgrade.corpOptions.includes("cost-card-done"), upgrade.corpOptions.join(" | "));
});

test("describeIntent names the two ways to finish a sabotage (CR 10.12.2)", () => {
  const state = learnToPlaySetup(SEED);
  assert.equal(
    describeIntent(state, { type: "resolve_sabotage", hqCardIds: [] }),
    "Sabotage: trash from the top of R&D",
  );
  assert.equal(
    describeIntent(state, { type: "resolve_sabotage", hqCardIds: ["x"] }),
    "Sabotage: trash the chosen HQ cards",
  );
});

/** Keep both hands, then have the Corp take credits until the Runner's turn. */
async function toRunnerTurn(match: ReturnType<typeof createMatch>): Promise<void> {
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

/** Board cards with the names the match itself knows. */
function named(cards: ReadonlyArray<{ id: string; title?: string }>): Array<{ id: string; title: string }> {
  return cards.map((card) => {
    assert.ok(card.title, card.id);
    return { id: card.id, title: card.title };
  });
}

/** A match whose R&D has this card on top once the Corp has drawn for the turn. */
function matchWithRdTop(defId: string, runnerCredits?: number) {
  const state = learnToPlaySetup(SEED);
  if (runnerCredits !== undefined) state.runner.credits = runnerCredits;
  state.cards["top-1"] = instantiateCard(defId, "top-1", "corp:rd");
  state.corp.deck.splice(1, 0, "top-1");
  return createMatch({ setup: () => state });
}

async function accessTopOfRd(match: ReturnType<typeof createMatch>) {
  await toRunnerTurn(match);
  assert.equal(boardOf(match).corp.deck[0]?.id, "top-1");
  const step = async (name: string, wanted: (intent: Intent) => boolean) => {
    const runner = engineSnapshot(match, "runner");
    const item = runner.legal.find((entry) => wanted(entry.intent));
    assert.ok(item, `${name}: ${runner.legal.map((entry) => entry.label).join(" | ")}`);
    return inEngineIds(match, "runner", await match.submit(match.tokens.runner, name, item.intent));
  };
  await step("run-rd", (intent) => intent.type === "basic_run" && intent.serverId === "rd");
  await step("continue-rd", (intent) => intent.type === "continue_run");
  await answerBreachQuestion(match);
  return step("access-rd", (intent) => intent.type === "access_card");
}

test("a breach of HQ offers one random card from HQ, names no card in HQ, and shows the Runner the card drawn when they take it (CR 7.3.4a)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(SEED) });
  await toRunnerTurn(match);
  const step = async (name: string, wanted: (intent: Intent) => boolean) => {
    const runner = engineSnapshot(match, "runner");
    const item = runner.legal.find((entry) => wanted(entry.intent));
    assert.ok(item, `${name}: ${runner.legal.map((entry) => entry.label).join(" | ")}`);
    return { runner, item };
  };
  const run = await step("run-hq", (intent) => intent.type === "basic_run" && intent.serverId === "hq");
  await match.submit(match.tokens.runner, "run-hq", run.item.intent);
  const onward = await step("continue-hq", (intent) => intent.type === "continue_run");
  await match.submit(match.tokens.runner, "continue-hq", onward.item.intent);
  await answerBreachQuestion(match);
  const hand = boardOf(match).corp.hand.map((card) => card.id);
  assert.ok(hand.length > 1);
  const { runner: breach, item: access } = await step("access-hq", (intent) => intent.type === "access_card");
  const offers = breach.legal.filter((entry) => entry.intent.type === "access_card");
  assert.equal(offers.length, 1);
  assert.deepEqual(access.intent, { type: "access_card", cardId: HQ_RANDOM_CANDIDATE });
  assert.equal(access.label, "Access a card from HQ");
  // Neither seat's view names a card in HQ as the one to be accessed.
  for (const role of ["runner", "corp"] as const) {
    const run = (engineSnapshot(match, role).view as { run?: unknown }).run;
    for (const id of hand) assert.equal(JSON.stringify(run).includes(id), false, `${role} ${id}`);
  }
  const after = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "access-hq", access.intent));
  const view = after.view as { run?: { accessingCardId?: string | null } };
  const accessedId = view.run?.accessingCardId;
  const seen = accessedId ? after.glossary[accessedId] : after.access;
  assert.ok(seen?.title);
  assert.equal(after.log.at(-1)?.summary, `Runner: Access ${seen.title}`);
  // The Corp may look at a card accessed from HQ (CR 7.1.2).
  const corp = engineSnapshot(match, "corp");
  const corpSeen = accessedId ? corp.glossary[accessedId] : corp.access;
  assert.equal(corpSeen?.title, seen.title);
  // The spectator may not, and its view names no card in HQ.
  const spectator = engineSnapshot(match, "spectator");
  assert.equal(spectator.log.at(-1)?.summary, "Runner: Access a card from HQ");
  assert.equal(spectator.access, undefined);
  if (accessedId) assert.equal(spectator.glossary[accessedId], undefined);
  const spectatorRun = JSON.stringify((spectator.view as { run?: unknown }).run ?? null);
  for (const id of hand) if (id !== accessedId) assert.equal(spectatorRun.includes(id), false, id);
});

test("the Corp is not shown a card the Runner accesses from R&D (CR 7.1.2)", async () => {
  const match = matchWithRdTop("hedge-fund");
  const runner = await accessTopOfRd(match);
  // The access stops for the Runner even with nothing to decide, so its
  // timing tells no seat about the card (CR 10.2.2b). The Runner sees it.
  assert.equal(runner.glossary["top-1"]?.title, "Hedge Fund");
  assert.equal(runner.log.at(-1)?.summary, "Runner: Access Hedge Fund");
  const unseen = (when: string) => {
    for (const role of ["corp", "spectator", "log"] as const) {
      const shown = engineSnapshot(match, role);
      assert.equal(shown.access, undefined, `${role} ${when}`);
      assert.equal(shown.glossary["top-1"], undefined, `${role} ${when}`);
      assert.equal(JSON.stringify(shown).includes("Hedge Fund"), false, `${role} ${when}`);
    }
  };
  unseen("at the stop");
  assert.equal(engineSnapshot(match, "corp").log.at(-1)?.summary, "Runner: Access the top card of R&D");
  const pass = runner.legal.find((entry) => entry.intent.type === "finish_access");
  assert.ok(pass, runner.legal.map((entry) => entry.label).join(" | "));
  await match.submit(match.tokens.runner, "finish-access", pass.intent);
  // The access is over: the card has no trash cost and stays in R&D.
  assert.equal(cardOn(match, "top-1").zone, "corp:rd");
  unseen("after the access");
});

test("the Corp is not shown a card the Runner is still accessing from R&D (CR 7.1.2)", async () => {
  const match = matchWithRdTop("pad-campaign");
  const runner = await accessTopOfRd(match);
  // The Runner has yet to decide whether to pay the trash cost.
  assert.equal((runner.view as { run?: { accessingCardId?: string } }).run?.accessingCardId, "top-1");
  assert.equal(runner.glossary["top-1"]?.title, "PAD Campaign");
  assert.equal(runner.log.at(-1)?.summary, "Runner: Access PAD Campaign");
  for (const role of ["corp", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    assert.equal(shown.glossary["top-1"], undefined, role);
    assert.equal(shown.log.at(-1)?.summary, "Runner: Access the top card of R&D", role);
    assert.equal(JSON.stringify(shown.log).includes("PAD Campaign"), false, role);
  }
});

test("the host leaves the Runner's stop at an R&D access to them, and the Corp, spectator and log see the same whatever the card is (CR 7.1.2, 10.2.2b)", async () => {
  const atStop = async (defId: string, runnerCredits?: number) => {
    const match = matchWithRdTop(defId, runnerCredits);
    const runner = await accessTopOfRd(match);
    // The engine stops for the Runner whatever the card is, and the host
    // does not pass that stop for them: it passes only a lone Pass.
    assert.equal((runner.view as { timingKey: string }).timingKey, "access.midAccess", defId);
    assert.equal((runner.view as { run?: { accessingCardId?: string } }).run?.accessingCardId, "top-1");
    return { match, runner };
  };
  type AtStop = Awaited<ReturnType<typeof atStop>>;
  /** Every seat but the Runner gets the same snapshot for both cards; table chat aside. */
  const sameForOthers = (a: AtStop, b: AtStop, when: string) => {
    for (const role of ["corp", "spectator", "log"] as const) {
      const left = { ...engineSnapshot(a.match, role), chat: [] };
      const right = { ...engineSnapshot(b.match, role), chat: [] };
      assert.deepEqual(left, right, `${role} ${when}`);
    }
  };
  const kinds = (side: AtStop) => side.runner.legal.map((entry) => entry.intent.type).sort();

  // An agenda and an operation with no trash cost: the Runner steals one and
  // passes on the other (CR 7.1.6).
  const agenda = await atStop("hostile-takeover");
  const operation = await atStop("hedge-fund");
  assert.ok(kinds(agenda).includes("steal_agenda"));
  assert.equal(kinds(agenda).includes("finish_access"), false);
  assert.ok(kinds(operation).includes("finish_access"));
  sameForOthers(agenda, operation, "agenda against operation");
  assert.equal(agenda.runner.glossary["top-1"]?.title, "Hostile Takeover");
  assert.equal(operation.runner.glossary["top-1"]?.title, "Hedge Fund");

  // A trash cost the Runner can pay, and one they cannot, against no trash
  // cost (CR 7.1.5). Credits are open, so each pair has the same.
  for (const credits of [10, 0]) {
    const asset = await atStop("pad-campaign", credits);
    const noCost = await atStop("hedge-fund", credits);
    assert.equal(kinds(asset).includes("trash_accessed"), credits > 0);
    assert.equal(kinds(noCost).includes("trash_accessed"), false);
    sameForOthers(asset, noCost, `${credits} credits, at the stop`);
    // The Runner passes both; the access is over and still looks the same.
    for (const side of [asset, noCost]) {
      const pass = side.runner.legal.find((entry) => entry.intent.type === "finish_access");
      assert.ok(pass);
      await side.match.submit(side.match.tokens.runner, "finish-access", pass.intent);
      assert.equal(cardOn(side.match, "top-1").zone, "corp:rd");
    }
    sameForOthers(asset, noCost, `${credits} credits, after the access`);
  }
});

test("the Runner's log reads the same when Pivot's search finds nothing, whether or not R&D held an operation or agenda (CR 8.7.2e, 10.2.2b)", async () => {
  async function pivotFindsNothing(withMatch: boolean): Promise<Record<string, string | undefined>> {
    const state = learnToPlaySetup(SEED);
    state.cards["pivot-1"] = instantiateCard("pivot", "pivot-1", "corp:hq");
    state.corp.hand.push("pivot-1");
    // R&D holds an operation (Hedge Fund) or nothing Pivot can find.
    state.corp.deck = state.corp.deck.filter((id) => {
      const type = state.cards[id]!.type;
      return type !== "operation" && type !== "agenda";
    });
    if (withMatch) {
      state.cards["hf-rd"] = instantiateCard("hedge-fund", "hf-rd", "corp:rd");
      state.corp.deck.push("hf-rd");
    }
    const match = createMatch({ setup: () => state });
    await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
    await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
    await passCorpWindow(match);
    let corp = engineSnapshot(match, "corp");
    const play = corp.legal.find((item) => item.intent.type === "play_operation" && item.intent.cardId === "pivot-1");
    assert.ok(play, corp.legal.map((item) => item.label).join(" | "));
    corp = inEngineIds(match, "corp", await match.submit(match.tokens.corp, "pivot", play.intent));
    const none = corp.legal.find(
      (item) => item.intent.type === "choose_option" && item.intent.optionId === "choose-cards-done",
    );
    assert.ok(none, corp.legal.map((item) => item.label).join(" | "));
    const own = inEngineIds(match, "corp", await match.submit(match.tokens.corp, "find-nothing", none.intent));
    // The Corp's own record names its pick.
    assert.match(own.log.at(-1)?.summary ?? "", /None/);
    const lines: Record<string, string | undefined> = {};
    for (const role of ["runner", "spectator", "log"] as const) {
      lines[role] = engineSnapshot(match, role).log.at(-1)?.summary;
    }
    return lines;
  }
  const withMatch = await pivotFindsNothing(true);
  const without = await pivotFindsNothing(false);
  assert.deepEqual(withMatch, without);
  assert.equal(without.runner, "Corp: Choose a hidden card");
});

test("only the Corp reads the cards it looks at in R&D (CR 1.21.2, 1.21.6)", async () => {
  const state = learnToPlaySetup(SEED);
  state.cards["precog-1"] = instantiateCard("precognition", "precog-1", "corp:hq");
  state.corp.hand.push("precog-1");
  const match = createMatch({ setup: () => state });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  await passCorpWindow(match);
  let corp = engineSnapshot(match, "corp");
  const play = corp.legal.find((item) => item.intent.type === "play_operation" && item.intent.cardId === "precog-1");
  assert.ok(play, corp.legal.map((item) => item.label).join(" | "));
  const top = named(boardOf(match).corp.deck.slice(0, 5));
  assert.equal(top.length, 5);
  corp = inEngineIds(match, "corp", await match.submit(match.tokens.corp, "precognition", play.intent));

  // The Corp reads the five cards, in its choices and in its own log line.
  const line = corp.log.at(-1)?.summary ?? "";
  assert.match(line, / — Precognition looks at /);
  for (const card of top) {
    assert.ok(line.includes(card.title), `${card.title}: ${line}`);
    assert.equal(corp.glossary[card.id]?.title, card.title);
  }
  assert.ok(corp.legal.some((item) => item.intent.type === "choose_option"));

  // Nobody else reads them: not in the log, the choice, or the glossary.
  const elsewhere = new Set([...boardOf(match).corp.hand, ...boardOf(match).corp.discard].map((card) => card.title));
  for (const role of ["runner", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    const text = JSON.stringify(shown);
    assert.equal(text.includes("looks at"), false, role);
    for (const card of top) {
      assert.equal(text.includes(`"${card.id}"`), false, `${role} ${card.id}`);
      assert.equal(shown.glossary[card.id], undefined, `${role} ${card.id}`);
      if (!elsewhere.has(card.title)) assert.equal(text.includes(card.title), false, `${role} ${card.title}`);
    }
  }

  // The look ends with the ability (CR 1.21.6).
  for (let i = 0; i < 6; i += 1) {
    const pick = corp.legal.find((item) => item.intent.type === "choose_option");
    if (!pick) break;
    corp = inEngineIds(match, "corp", await match.submit(match.tokens.corp, `arrange-${i}`, pick.intent));
  }
  assert.equal(
    corp.legal.some((item) => item.intent.type === "choose_option"),
    false,
  );
  for (const card of top) assert.equal(corp.glossary[card.id], undefined, card.id);
  for (const card of boardOf(match).corp.deck) assert.equal(card.faceup, false, card.id);
});

test("only the Corp reads the cards Accelerated Diagnostics offers to play, and it may play none (CR 1.21.2, 8.6.3)", async () => {
  const state = learnToPlaySetup(SEED);
  state.cards["ad-1"] = instantiateCard("accelerated-diagnostics", "ad-1", "corp:hq");
  state.corp.hand.push("ad-1");
  // The first card is the Corp's mandatory draw.
  const planted = [
    ["hedge-fund", "ad-draw"],
    ["beanstalk-royalties", "ad-top-1"],
    ["green-level-clearance", "ad-top-2"],
    ["project-atlas", "ad-top-3"],
  ] as const;
  for (const [defId, id] of [...planted].reverse()) {
    state.cards[id] = instantiateCard(defId, id, "corp:rd");
    state.corp.deck.unshift(id);
  }
  const match = createMatch({ setup: () => state });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  await passCorpWindow(match);
  let corp = engineSnapshot(match, "corp");
  const play = corp.legal.find((item) => item.intent.type === "play_operation" && item.intent.cardId === "ad-1");
  assert.ok(play, corp.legal.map((item) => item.label).join(" | "));
  const top = named(boardOf(match).corp.deck.slice(0, 3));
  assert.deepEqual(
    top.map((card) => card.id),
    ["ad-top-1", "ad-top-2", "ad-top-3"],
  );
  const archivesBefore = boardOf(match).corp.discard.length;
  corp = inEngineIds(match, "corp", await match.submit(match.tokens.corp, "diagnostics", play.intent));

  // The Corp is offered each operation by name, and may play none.
  const picks = corp.legal.filter((item) => item.intent.type === "choose_option");
  const optionIds = picks.map((item) => (item.intent.type === "choose_option" ? item.intent.optionId : ""));
  assert.deepEqual(
    [...optionIds].sort(),
    ["play-looked:ad-top-1", "play-looked:ad-top-2", "play-looked:none"],
    picks.map((item) => item.label).join(" | "),
  );
  assert.ok(picks.some((item) => item.label.includes("Beanstalk Royalties")));
  assert.ok(picks.some((item) => item.label.includes("Green Level Clearance")));

  // Nobody else reads the three cards.
  const elsewhere = new Set([...boardOf(match).corp.hand, ...boardOf(match).corp.discard].map((card) => card.title));
  for (const role of ["runner", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    const text = JSON.stringify(shown);
    assert.equal(text.includes("looks at"), false, role);
    for (const card of top) {
      assert.equal(text.includes(`"${card.id}"`), false, `${role} ${card.id}`);
      assert.equal(shown.glossary[card.id], undefined, `${role} ${card.id}`);
      if (!elsewhere.has(card.title)) assert.equal(text.includes(card.title), false, `${role} ${card.title}`);
    }
  }

  // Playing none trashes all three, facedown: the Runner never saw them (CR 4.4.6b).
  const none = picks.find(
    (item) => item.intent.type === "choose_option" && item.intent.optionId === "play-looked:none",
  );
  assert.ok(none);
  await match.submit(match.tokens.corp, "play-none", none.intent);
  const discard = boardOf(match).corp.discard;
  assert.equal(discard.length, archivesBefore + 4);
  for (const card of top) {
    const trashed = discard.find((item) => item.id === card.id);
    assert.ok(trashed, card.id);
    assert.equal(trashed.faceup, false, card.id);
  }
  const runner = JSON.stringify(engineSnapshot(match, "runner"));
  for (const card of top) {
    if (!elsewhere.has(card.title)) assert.equal(runner.includes(card.title), false, card.title);
  }
});

test("the Corp does not read the cards the Runner searches the stack for (CR 8.7.1, 1.21.3)", async () => {
  const state = learnToPlaySetup(SEED);
  state.cards["favor-1"] = instantiateCard("mutual-favor", "favor-1", "runner:grip");
  state.runner.hand.push("favor-1");
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  let runner = engineSnapshot(match, "runner");
  const play = runner.legal.find(
    (item) => item.intent.type === "play_event" && item.label.startsWith("Play Mutual Favor"),
  );
  assert.ok(play, runner.legal.map((item) => item.label).join(" | "));
  runner = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "favor", play.intent));
  const picks = runner.legal.filter((item) => item.intent.type === "choose_option");
  assert.ok(picks.length > 0, runner.legal.map((item) => item.label).join(" | "));
  const stack = named(boardOf(match).runner.deck);
  const breakers = stack.filter((card) => picks.some((item) => item.label.includes(card.title)));
  assert.ok(breakers.length > 0);

  // The Runner is looking at the cards on offer.
  for (const card of breakers) assert.equal(runner.glossary[card.id]?.title, card.title, card.id);

  // The Corp sees that a choice is open, and nothing about the stack.
  for (const role of ["corp", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    const text = JSON.stringify(shown);
    for (const card of stack) {
      assert.equal(text.includes(`"${card.id}"`), false, `${role} ${card.id}`);
      assert.equal(shown.glossary[card.id], undefined, `${role} ${card.id}`);
    }
    for (const card of breakers) assert.equal(text.includes(card.title), false, `${role} ${card.title}`);
  }

  // Taking a card reveals it, and then every reader's log names it (CR 1.21.3).
  const pick = picks.find((item) => breakers.some((card) => item.label.includes(card.title)));
  assert.ok(pick);
  const found = breakers.find((card) => pick.label.includes(card.title))!;
  await match.submit(match.tokens.runner, "take", pick.intent);
  for (const role of ["corp", "runner", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    assert.ok(
      shown.log.some((entry) => entry.summary.includes(`Mutual Favor reveals ${found.title}`)),
      `${role}: ${shown.log.at(-1)?.summary}`,
    );
  }
});

test("only the Runner reads the cards Keyhole looks at in R&D (CR 1.21.2)", async () => {
  const state = learnToPlaySetup(SEED);
  const keyhole = instantiateCard("keyhole", "keyhole-1", "runner:installed");
  keyhole.faceup = true;
  state.cards["keyhole-1"] = keyhole;
  state.runner.installed.push("keyhole-1");
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  const top = named(boardOf(match).corp.deck.slice(0, 3));
  let runner = engineSnapshot(match, "runner");
  const use = runner.legal.find((item) => "cardId" in item.intent && item.intent.cardId === "keyhole-1");
  assert.ok(use, runner.legal.map((item) => item.label).join(" | "));
  runner = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "keyhole", use.intent));
  for (let i = 0; i < 6 && !runner.legal.some((item) => item.intent.type === "choose_option"); i += 1) {
    const onward =
      runner.legal.find((item) => item.intent.type === "continue_run") ??
      runner.legal.find((item) => item.intent.type === "pass_window");
    assert.ok(onward, runner.legal.map((item) => item.label).join(" | "));
    runner = inEngineIds(match, "runner", await match.submit(match.tokens.runner, `onward-${i}`, onward.intent));
  }
  // Keyhole's "if successful" and the hidden question about installing a
  // grip card instead of breaching are pending together: the Runner picks
  // which resolves first (CR 9.2.8d). Keyhole first.
  const order = runner.legal.find((item) => item.intent.type === "choose_option" && item.label.endsWith(": Keyhole"));
  if (order) runner = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "order", order.intent));
  const picks = runner.legal.filter((item) => item.intent.type === "choose_option");
  assert.equal(picks.length, 3, runner.legal.map((item) => item.label).join(" | "));
  for (const card of top)
    assert.ok(
      picks.some((item) => item.label.includes(card.title)),
      card.title,
    );
  assert.ok(runner.log.some((entry) => entry.summary.includes(" — Keyhole looks at ")));

  const elsewhere = new Set([...boardOf(match).corp.hand, ...boardOf(match).corp.discard].map((card) => card.title));
  for (const role of ["corp", "spectator", "log"] as const) {
    const shown = engineSnapshot(match, role);
    const text = JSON.stringify(shown);
    assert.equal(text.includes("looks at"), false, role);
    for (const card of top) {
      assert.equal(shown.glossary[card.id], undefined, `${role} ${card.id}`);
      // The Corp knows its own HQ. A name it reads there is not a leak.
      if (role !== "corp" || !elsewhere.has(card.title)) {
        assert.equal(text.includes(card.title), false, `${role} ${card.title}`);
      }
    }
  }
});

test("Project Yagi-Uda offers the Corp only legal swaps, and the Runner does not read the HQ cards (CR 8.8.2, 1.21.2)", async () => {
  const state = learnToPlaySetup(SEED);
  const yagi = instantiateCard("project-yagi-uda", "yagi-1", "corp:score");
  yagi.agendaCounters = 1;
  state.cards["yagi-1"] = yagi;
  state.corp.scoreArea.push("yagi-1");
  const wall = instantiateCard("ice-wall", "yagi-wall", "server:hq:ice");
  wall.rezzed = true;
  wall.faceup = true;
  state.cards["yagi-wall"] = wall;
  state.servers.hq.ice.unshift("yagi-wall");
  for (const [defId, id] of [
    ["hostile-takeover", "yagi-agenda"],
    ["enigma", "yagi-hq-ice"],
  ] as const) {
    state.cards[id] = instantiateCard(defId, id, "corp:hq");
    state.corp.hand.push(id);
  }
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  let runner = engineSnapshot(match, "runner");
  const run = runner.legal.find((item) => item.intent.type === "basic_run" && item.intent.serverId === "hq");
  assert.ok(run, runner.legal.map((item) => item.label).join(" | "));
  await match.submit(match.tokens.runner, "run-hq", run.intent);

  // Pass windows until the Corp may use Yagi-Uda during the run.
  let use: (typeof runner.legal)[number] | undefined;
  for (let i = 0; i < 10 && !use; i += 1) {
    const corp = engineSnapshot(match, "corp");
    use = corp.legal.find((item) => item.intent.type === "use_paid_ability" && item.intent.cardId === "yagi-1");
    if (use) break;
    const seat = corp.legal.some((item) => item.intent.type === "pass_window") ? "corp" : "runner";
    const snap = engineSnapshot(match, seat);
    const next = snap.legal.find((item) => item.intent.type === "pass_window" || item.intent.type === "continue_run");
    assert.ok(next, `${seat}: ${snap.legal.map((item) => item.label).join(" | ")}`);
    await match.submit(match.tokens[seat], `${seat}-${i}`, next.intent);
  }
  assert.ok(use, "the Corp was never offered Project Yagi-Uda");
  const corp = inEngineIds(match, "corp", await match.submit(match.tokens.corp, "yagi", use.intent));

  // Ice for ice only: the agenda is never offered for an ice position or a root.
  const picks = corp.legal.filter((item) => item.intent.type === "choose_option");
  const optionIds = picks.map((item) => (item.intent.type === "choose_option" ? item.intent.optionId : ""));
  assert.ok(optionIds.includes("yagi:yagi-hq-ice:yagi-wall"), optionIds.join(" | "));
  assert.equal(
    optionIds.some((id) => id.startsWith("yagi:yagi-agenda:")),
    false,
    optionIds.join(" | "),
  );
  const ice = new Set(
    boardOf(match)
      .corp.hand.filter((card) => card.type === "ice")
      .map((card) => card.id),
  );
  for (const id of optionIds) assert.ok(ice.has(id.split(":")[1] ?? ""), id);

  // The Runner does not read which HQ cards the Corp may swap in.
  runner = engineSnapshot(match, "runner");
  const text = JSON.stringify(runner);
  for (const id of ["yagi-agenda", "yagi-hq-ice"]) assert.equal(text.includes(`"${id}"`), false, id);
});

test("Midori's swap trashes the trojan on the swapped-out ice, and every seat sees it in the heap (CR 8.8.4b)", async () => {
  const state = learnToPlaySetup(SEED);
  const midori = instantiateCard("midori", "mid-1", "server:hq:root");
  midori.rezzed = true;
  midori.faceup = true;
  state.cards["mid-1"] = midori;
  state.servers.hq.root.push("mid-1");
  // Enigma (strength 2) survives Parasite's first virus counter at turn start.
  const wall = instantiateCard("enigma", "mid-wall", "server:hq:ice");
  wall.rezzed = true;
  wall.faceup = true;
  state.cards["mid-wall"] = wall;
  state.servers.hq.ice.unshift("mid-wall");
  const parasite = instantiateCard("parasite", "mid-par", "runner:installed");
  parasite.hostId = "mid-wall";
  state.cards["mid-par"] = parasite;
  state.runner.installed.push("mid-par");
  state.cards["mid-new"] = instantiateCard("ice-wall", "mid-new", "corp:hq");
  state.corp.hand.push("mid-new");
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  const runner = engineSnapshot(match, "runner");
  const run = runner.legal.find((item) => item.intent.type === "basic_run" && item.intent.serverId === "hq");
  assert.ok(run, runner.legal.map((item) => item.label).join(" | "));
  await match.submit(match.tokens.runner, "run-hq", run.intent);

  // Pass windows until Midori offers the Corp the swap.
  let pick: (typeof runner.legal)[number] | undefined;
  for (let i = 0; i < 10 && !pick; i += 1) {
    const corp = engineSnapshot(match, "corp");
    pick = corp.legal.find((item) => item.intent.type === "choose_option" && item.intent.optionId === "mid-new");
    if (pick) break;
    const seat = corp.legal.some((item) => item.intent.type === "pass_window") ? "corp" : "runner";
    const snap = engineSnapshot(match, seat);
    const next = snap.legal.find((item) => item.intent.type === "pass_window" || item.intent.type === "continue_run");
    assert.ok(next, `${seat}: ${snap.legal.map((item) => item.label).join(" | ")}`);
    await match.submit(match.tokens[seat], `${seat}-${i}`, next.intent);
  }
  assert.ok(pick, "Midori never offered the swap");
  await match.submit(match.tokens.corp, "midori", pick.intent);

  const board = boardOf(match);
  const hq = board.servers.find((server) => server.id === "hq");
  assert.equal(hq?.ice[0]?.id, "mid-new");
  assert.ok(board.corp.hand.some((card) => card.id === "mid-wall"));
  // Parasite left play with its host, and both seats see it in the heap.
  const heaped = board.runner.discard.find((card) => card.id === "mid-par");
  assert.equal(heaped?.zone, "runner:heap");
  for (const role of ["runner", "corp"] as const) {
    const text = JSON.stringify(engineSnapshot(match, role));
    assert.ok(text.includes('"mid-par"'), role);
  }
});

// ---------------------------------------------------------------- legal anchors (product UI U0)

function anchorIds(entry: { anchor: LegalAnchor; target?: LegalAnchor }): string[] {
  return [entry.anchor, entry.target]
    .filter((where): where is LegalAnchor => Boolean(where))
    .flatMap((where) => ("cardId" in where ? [where.cardId] : []));
}

test("each legal entry has a group and an anchor, and exactly one is the default", () => {
  const match = createMatch({ setup: seededSetup });
  const corp = engineSnapshot(match, "corp");
  assert.ok(corp.legal.length > 0);
  for (const entry of corp.legal) {
    assert.ok(entry.group, entry.label);
    assert.ok(entry.anchor, entry.label);
  }
  const defaults = corp.legal.filter((entry) => entry.default);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0]!.intent.type, "keep_starting_hand");
  assert.equal(defaults[0]!.group, "window");
  // A seat with nothing to do has no default.
  const runner = engineSnapshot(match, "runner");
  if (runner.legal.length === 0)
    assert.equal(
      runner.legal.some((entry) => entry.default),
      false,
    );
});

test("an install anchors on the card in hand and targets its server", async () => {
  const match = createMatch({ setup: seededSetup });
  let corp = engineSnapshot(match, "corp");
  let step = 0;
  while (!corp.legal.some((entry) => entry.intent.type === "basic_install") && step < 10) {
    const seat = corp.legal.length ? "corp" : "runner";
    const snap = seat === "corp" ? corp : engineSnapshot(match, "runner");
    const pick = snap.legal.find((entry) => entry.default)!;
    await match.submit(match.tokens[seat], `u0-${step++}`, pick.intent);
    corp = engineSnapshot(match, "corp");
  }
  const hand = new Set(match.hiddenIds("corp").hand);
  const installs = corp.legal.filter((entry) => entry.intent.type === "basic_install");
  assert.ok(installs.length > 0);
  for (const entry of installs) {
    assert.equal(entry.group, "install");
    assert.equal(entry.anchor.kind, "card");
    assert.ok(hand.has((entry.anchor as { cardId: string }).cardId), entry.label);
    assert.ok(entry.target && ["server", "new_remote"].includes(entry.target.kind), entry.label);
  }
  const credit = corp.legal.find((entry) => entry.intent.type === "basic_gain_credit");
  assert.equal(credit?.group, "basic");
  assert.deepEqual(credit?.anchor, { kind: "none" });
  assert.equal(credit?.default, true, "in the action phase the primary button gains a credit");
  const run = corp.legal.find((entry) => entry.intent.type === "basic_run");
  assert.equal(run, undefined, "the Corp is offered no run");
});

test("an anchor never names a card the seat may not see (CR 10.2.2a, CR 4.1.5)", async () => {
  const match = createMatch({ setup: () => learnToPlaySetup(7) });
  const random = mulberry32(11);
  // The fuzz oracle, built from the raw state and the CR, not from the host's
  // own visibility code: ids in a hand or deck the seat may not see.
  const hiddenFor = (seat: "corp" | "runner") => {
    const state = (match as unknown as { state: GameState }).state;
    return new Set([...hiddenFrom(state, seat)].filter(([, hidden]) => hidden.idHidden).map(([id]) => id));
  };
  let checked = 0;
  for (let step = 0; step < 200 && !match.result().done; step++) {
    const snaps = {
      corp: engineSnapshot(match, "corp"),
      runner: engineSnapshot(match, "runner"),
    };
    for (const seat of ["corp", "runner"] as const) {
      const hidden = hiddenFor(seat);
      const legal = snaps[seat].legal;
      if (legal.length) assert.equal(legal.filter((entry) => entry.default).length, 1, `${seat} step ${step}`);
      for (const entry of legal) {
        for (const id of anchorIds(entry)) {
          checked += 1;
          assert.equal(hidden.has(id), false, `${seat} ${entry.label} names hidden ${id}`);
          assert.equal(id.startsWith("ref_"), false, `${seat} ${entry.label} anchors on a cloaked ref`);
        }
      }
    }
    const options = [
      ...snaps.corp.legal.map((entry) => ({ seat: "corp" as const, entry })),
      ...snaps.runner.legal.map((entry) => ({ seat: "runner" as const, entry })),
    ];
    if (!options.length) break;
    const pick = options[Math.floor(random() * options.length)]!;
    await match.submit(match.tokens[pick.seat], `walk-${step}`, pick.entry.intent).catch(() => undefined);
  }
  assert.ok(checked > 50, `checked ${checked} anchors`);
});

test("an access of a card still in R&D anchors on the server, not the card (CR 10.2.2a)", () => {
  const state = learnToPlaySetup(SEED);
  const top = state.corp.deck[0]!;
  (state as { run: unknown }).run = { attackedServerId: "rd", accessingCardId: null };
  const secrets = new Set([...state.corp.hand, ...state.corp.deck]);
  const placed = legalPlacement(state, { type: "access_card", cardId: top }, secrets);
  assert.deepEqual(placed, { group: "run", anchor: { kind: "server", serverId: "rd" } });
  // Once it is being accessed it is open to the Runner (CR 7.3.1a).
  secrets.delete(top);
  assert.deepEqual(legalPlacement(state, { type: "trash_accessed", cardId: top }, secrets).anchor, {
    kind: "card",
    cardId: top,
  });
  // A program install in the rig takes no second click.
  const grip = state.runner.hand[0]!;
  assert.deepEqual(
    legalPlacement(state, { type: "basic_install", cardId: grip, destination: { kind: "installed" } }, new Set()),
    { group: "install", anchor: { kind: "card", cardId: grip }, target: { kind: "none" } },
  );
});

test("the default prefers continuing the run, then passing, and bids nothing in a psi game", () => {
  const pass = { type: "pass_window" } as Intent;
  assert.equal(defaultIndex([{ type: "jack_out" }, pass, { type: "continue_run" }] as Intent[]), 2);
  assert.equal(defaultIndex([{ type: "basic_gain_credit" }, pass] as Intent[]), 1);
  assert.equal(
    defaultIndex([
      { type: "psi_runner_bid", amount: 2 },
      { type: "psi_runner_bid", amount: 0 },
      { type: "psi_runner_bid", amount: 1 },
    ] as Intent[]),
    1,
  );
  assert.equal(
    defaultIndex([
      { type: "choose_option", optionId: "a" },
      { type: "choose_option", optionId: "b" },
    ] as Intent[]),
    0,
  );
  assert.equal(defaultIndex([]), -1);
});

// ------------------------------------------- automatic passing on open information

/** Apply an action the way the host does: the engine, its walk, then the host's empty-window passes. */
function hostApply(state: GameState, action: Intent): GameState {
  const applied = applyIntent(state, action);
  assert.ok(applied.ok, applied.ok ? "" : applied.error);
  autoWalk(applied.state);
  return settleEmptyWindows(applied.state);
}

function playableNow(state: GameState) {
  return queryLegality(state).legal.filter((entry) => applyIntent(state, entry.action).ok);
}

/** A window where the host waited for a seat, and whether that seat had anything but Pass. */
interface Wait {
  at: string;
  hasPlay: boolean;
}

/**
 * Play on the way a passive seat would: whoever has priority passes, and in
 * an action window the active seat takes a credit. Returns each priority
 * window the host left open, as the opponent sees it (`at`), and whether the
 * waiting seat had a play there (`hasPlay`, hidden from the opponent).
 */
function playOn(
  state: GameState,
  done: (state: GameState) => boolean,
  limit = 80,
): { state: GameState; waits: Wait[] } {
  const waits: Wait[] = [];
  for (let i = 0; i < limit && !done(state); i += 1) {
    const legal = playableNow(state);
    const pass = legal.find((entry) => entry.action.type === "pass_window" && entry.actor !== "system");
    let next: Intent | undefined;
    if (pass) {
      const forActor = legal.filter((entry) => entry.actor === pass.actor);
      waits.push({ at: `${state.timingKey}:${pass.actor}`, hasPlay: forActor.length > 1 });
      next = pass.action;
    } else {
      next = (
        legal.find((entry) => entry.action.type === "basic_gain_credit") ??
        legal.find((entry) => entry.action.type === "continue_run") ??
        legal[0]
      )?.action;
    }
    assert.ok(next, `stuck at ${state.timingKey}`);
    state = hostApply(state, next);
  }
  assert.ok(done(state), `did not get there: ${state.timingKey}`);
  return { state, waits };
}

/** Learn to play deal with one card planted in a new remote, then both keep. */
function withRemoteCard(defId: string, patch: Partial<GameState["cards"][string]> = {}): GameState {
  const state = learnToPlaySetup(SEED);
  const card = instantiateCard(defId, "planted-1", "server:remote-1:root");
  Object.assign(card, { rezzed: false, faceup: false }, patch);
  state.cards[card.id] = card;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: [card.id] };
  state.nextRemoteNumber = 2;
  return hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
}

const atRunnerAction = (state: GameState) => state.timingKey === "runner.takeAction";
const backToCorp = (state: GameState) =>
  state.activeSide === "corp" && state.timingKey === "corp.takeAction" && state.turnNumber > 1;

test("a facedown remote card stops the Corp the same way whether it can be rezzed (CR 9.2.7c, 10.2.2a)", () => {
  // The Runner must not learn the card's type or rez cost from whether the
  // game waits for the Corp in the Runner's turn.
  const variants = {
    affordableAsset: withRemoteCard("nico-campaign"),
    unaffordableAsset: withRemoteCard("nico-campaign", { rezCost: 99 }),
    agenda: withRemoteCard("offworld-office"),
  };
  const runs = Object.fromEntries(
    Object.entries(variants).map(([name, state]) => {
      const toRunner = playOn(state, atRunnerAction);
      return [name, playOn(toRunner.state, backToCorp).waits];
    }),
  );
  const seen = (name: string) => runs[name]!.map((wait) => wait.at);
  assert.ok(seen("affordableAsset").includes("runner.actionPaw:corp"), seen("affordableAsset").join(" "));
  assert.deepEqual(seen("unaffordableAsset"), seen("affordableAsset"));
  assert.deepEqual(seen("agenda"), seen("affordableAsset"));
  // Only the affordable asset gave the Corp a real play there.
  const playAt = (name: string) => runs[name]!.find((wait) => wait.at === "runner.actionPaw:corp")!.hasPlay;
  assert.equal(playAt("affordableAsset"), true);
  assert.equal(playAt("unaffordableAsset"), false);
  assert.equal(playAt("agenda"), false);
});

test("approaching unrezzed ice stops the Corp the same way whether it can pay to rez it (CR 9.2.7e, 10.2.2a)", () => {
  const variants = { affordable: 1, unaffordable: 99 };
  const runs = Object.fromEntries(
    Object.entries(variants).map(([name, rezCost]) => {
      let state = learnToPlaySetup(SEED);
      const ice = instantiateCard("tithe", "planted-ice", "server:hq:ice");
      Object.assign(ice, { rezzed: false, faceup: false, rezCost });
      state.cards[ice.id] = ice;
      state.servers.hq.ice = [ice.id];
      state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
      state = playOn(state, atRunnerAction).state;
      const run = playableNow(state).find(
        (entry) => entry.action.type === "basic_run" && entry.action.serverId === "hq",
      );
      assert.ok(run);
      state = hostApply(state, run.action);
      return [name, playOn(state, (s) => !s.run).waits];
    }),
  );
  const seen = (name: string) => runs[name]!.map((wait) => wait.at);
  assert.ok(seen("affordable").includes("run.approachPaw:corp"), seen("affordable").join(" "));
  assert.deepEqual(seen("unaffordable"), seen("affordable"));
  const playAt = (name: string) => runs[name]!.find((wait) => wait.at === "run.approachPaw:corp")!.hasPlay;
  assert.equal(playAt("affordable"), true);
  assert.equal(playAt("unaffordable"), false);
});

test("approaching the server stops the Corp the same way whether a facedown ice is a Formicary (CR 10.2.2b, 10.2.3a)", () => {
  // A facedown ice protects R&D; the Runner runs HQ, which has none. Only a
  // Formicary could act when the Runner approaches HQ, but the pause there
  // must not depend on which ice it is.
  const variants = { formicary: "formicary", iceWall: "ice-wall" };
  const runs = Object.fromEntries(
    Object.entries(variants).map(([name, defId]) => {
      let state = learnToPlaySetup(SEED);
      const ice = instantiateCard(defId, "planted-ice", "server:rd:ice");
      Object.assign(ice, { rezzed: false, faceup: false });
      state.cards[ice.id] = ice;
      state.servers.rd.ice = [ice.id];
      state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
      state = playOn(state, atRunnerAction).state;
      const run = playableNow(state).find(
        (entry) => entry.action.type === "basic_run" && entry.action.serverId === "hq",
      );
      assert.ok(run);
      state = hostApply(state, run.action);
      return [name, playOn(state, (s) => !s.run).waits];
    }),
  );
  const seen = (name: string) => runs[name]!.map((wait) => wait.at);
  assert.ok(seen("formicary").includes("run.approachServerPaw:corp"), seen("formicary").join(" "));
  assert.deepEqual(seen("iceWall"), seen("formicary"));
  const playAt = (name: string) => runs[name]!.find((wait) => wait.at === "run.approachServerPaw:corp")!.hasPlay;
  assert.equal(playAt("formicary"), true);
  assert.equal(playAt("iceWall"), false);
});

test("an advanced facedown card stops the Corp the same way whether it can be scored (CR 9.2.7d, 10.2.2a)", () => {
  // Same public counters on each; only the hidden card differs.
  const variants = {
    scorable: withRemoteCard("superconducting-hub", { advancementCounters: 3 }),
    shortAgenda: withRemoteCard("offworld-office", { advancementCounters: 3 }),
    asset: withRemoteCard("nico-campaign", { advancementCounters: 3, rezCost: 99 }),
  };
  const runs = Object.fromEntries(
    Object.entries(variants).map(([name, state]) => [
      name,
      playOn(state, (s) => s.timingKey === "corp.takeAction").waits,
    ]),
  );
  const seen = (name: string) => runs[name]!.map((wait) => wait.at);
  assert.equal(seen("scorable")[0], "corp.drawPaw:corp", seen("scorable").join(" "));
  assert.deepEqual(seen("shortAgenda"), seen("scorable"));
  assert.deepEqual(seen("asset"), seen("scorable"));
  assert.equal(runs.scorable![0]!.hasPlay, true);
  assert.equal(runs.shortAgenda![0]!.hasPlay, false);
  assert.equal(runs.asset![0]!.hasPlay, false);
});

/**
 * The Runner breaks a subroutine on rezzed bioroid ice protecting HQ, whose
 * root holds one facedown card (`rootDefId`). Returns the state with the
 * engine's break window just opened, before the host's passing, so the
 * window is still open to look at.
 */
function openBreakWindow(rootDefId: string): GameState {
  let state = learnToPlaySetup(SEED);
  const ice = instantiateCard("ichi-1-0", "planted-ice", "server:hq:ice");
  Object.assign(ice, { rezzed: true, faceup: true });
  const root = instantiateCard(rootDefId, "planted-root", "server:hq:root");
  Object.assign(root, { rezzed: false, faceup: false });
  state.cards[ice.id] = ice;
  state.cards[root.id] = root;
  state.servers.hq.ice = [ice.id];
  state.servers.hq.root = [root.id];
  state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
  state = playOn(state, atRunnerAction).state;
  const run = playableNow(state).find((entry) => entry.action.type === "basic_run" && entry.action.serverId === "hq");
  assert.ok(run);
  state = hostApply(state, run.action);
  state = playOn(state, (s) => String(s.timingKey) === "run.encounterPaw").state;
  const broken = applyIntent(state, { type: "break_bioroid_subroutine", subIndex: 0 });
  assert.ok(broken.ok, broken.ok ? "" : broken.error);
  assert.ok(broken.state.pendingSubroutineBreak, `${rootDefId}: the break window is open`);
  return broken.state;
}

const breakWindowVariants = { tyrsHand: "tyrs-hand", breakerBayGrid: "breaker-bay-grid" };

test("the bioroid break window stops the Corp the same way whether the facedown root card is Tyr's Hand (CR 9.2.9c, 10.2.2a)", () => {
  // Only Tyr's Hand gives the Corp a play there, but whether the host waits
  // for the Corp must not show it.
  const stops = Object.values(breakWindowVariants).map((defId) => openStop(openBreakWindow(defId), "corp"));
  assert.deepEqual(stops[0], { reason: "break_interrupt", cite: "9.2.9c, 10.2.2a" });
  assert.deepEqual(stops[1], stops[0]);
});

test("in the bioroid break window the host passes for the Runner first, then waits for the Corp (CR 9.2.9c, 10.2.2a)", () => {
  // From engine v1.148.30 the Runner, the active player, gets priority
  // first; its pass gives the Corp priority instead of closing the window.
  const seen = Object.entries(breakWindowVariants).map(([name, defId]) => {
    const opened = openBreakWindow(defId);
    assert.equal(queryLegality(opened).priority, "runner", `${name}: the Runner holds priority first`);
    const passes: Intent[] = [];
    const settled = settleEmptyWindows(opened, passes);
    assert.ok(settled.pendingSubroutineBreak, `${name}: the Runner's pass does not close the window`);
    const priority = queryLegality(settled).priority;
    assert.equal(priority, "corp", `${name}: the host waits for the Corp`);
    // The Corp passes after receiving priority from the Runner: the window
    // closes and the subroutine is broken.
    const corpPass = playableNow(settled).find(
      (entry) => entry.actor === "corp" && entry.action.type === "pass_window",
    );
    assert.ok(corpPass, `${name}: the Corp may pass`);
    const closed = hostApply(settled, corpPass.action);
    assert.ok(!closed.pendingSubroutineBreak, `${name}: the Corp's pass closes the window`);
    return { passes: passes.map((action) => action.type), priority, timingKey: String(settled.timingKey) };
  });
  assert.deepEqual(seen[0]!.passes, ["pass_window"]);
  // The Runner sees the same thing whether the root card is Tyr's Hand.
  assert.deepEqual(seen[1], seen[0]);
});

test("after the Corp rezzes Tyr's Hand in the bioroid break window, the host still waits for the Corp (CR 9.2.9c, 10.2.2a)", () => {
  // Acting keeps priority with the Corp (CR 9.2.9c), and the break_interrupt
  // stop holds for as long as the window is open.
  const settled = settleEmptyWindows(openBreakWindow("tyrs-hand"));
  const rez = playableNow(settled).find(
    (entry) => entry.actor === "corp" && entry.action.type === "rez_asset" && entry.action.cardId === "planted-root",
  );
  assert.ok(rez, "the Corp may rez Tyr's Hand in the window");
  const rezzed = hostApply(settled, rez.action);
  assert.ok(rezzed.pendingSubroutineBreak, "the window is still open");
  assert.equal(queryLegality(rezzed).priority, "corp", "the Corp keeps priority after acting");
  assert.deepEqual(openStop(rezzed, "corp"), { reason: "break_interrupt", cite: "9.2.9c, 10.2.2a" });
});

test("a window that is empty on open information still passes by itself (host policy; CR 9.2.4b)", () => {
  // Nothing installed and no run: in the Runner's turn the Corp has no
  // facedown card that could give it a play, so neither seat is asked.
  let state = learnToPlaySetup(SEED);
  state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
  state = playOn(state, atRunnerAction).state;
  assert.deepEqual(
    Object.values(state.servers).flatMap((server) => [...server.root, ...server.ice]),
    [],
  );
  const clicks = state.runner.clicks;
  state = hostApply(state, { type: "basic_gain_credit" });
  assert.equal(state.timingKey, "runner.takeAction");
  assert.equal(state.runner.clicks, clicks - 1);
  assert.equal(openStop(state, "corp"), null);
});

test("a facedown card installed onto a root card stops the Corp in a rez window, whatever it is (CR 8.5.1a, 10.2.2a)", () => {
  // Full Immersion RecStudio, rezzed in a remote root, hosts a facedown
  // PAD Campaign the Corp cannot pay to rez. Before, the host paused only
  // when the Corp could rez it, which told the Runner what it was; now it
  // stops the Corp whatever the card is. Once the card is rezzed, no stop.
  let state = learnToPlaySetup(SEED);
  const studio = instantiateCard("full-immersion-recstudio", "planted-studio", "server:hq:root");
  const pad = instantiateCard("pad-campaign", "planted-hosted", "hosted:planted-studio" as ZoneId);
  Object.assign(studio, { rezzed: true, faceup: true, hostedCardIds: [pad.id] });
  Object.assign(pad, { hostId: studio.id, installedOnHost: true, rezzed: false, faceup: false });
  state.cards[studio.id] = studio;
  state.cards[pad.id] = pad;
  state.servers.hq.root = [studio.id];
  state.corp.credits = 0;
  state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
  // The Corp has nothing to play here, so without the stop the host would
  // pass this window by itself.
  assert.equal(state.timingKey, "corp.drawPaw");
  assert.deepEqual(
    playableNow(state)
      .filter((entry) => entry.actor === "corp")
      .map((entry) => entry.action.type),
    ["pass_window"],
  );
  assert.deepEqual(openStop(state, "corp"), { reason: "facedown_root", cite: "9.2.7c, 9.2.7d" });
  Object.assign(state.cards[pad.id]!, { rezzed: true, faceup: true });
  assert.equal(openStop(state, "corp"), null);
});

test("after yes to Comet the host waits for the Runner, whether or not the grip holds another event (CR 10.2.2a, 10.2.2b)", () => {
  // Pass is the Runner's only play when the grip holds no event they can
  // play. Passing it for them would tell the Corp so.
  const seen = [
    ["sure-gamble", "sure-gamble"],
    ["sure-gamble", "cleaver"],
  ].map((hand) => {
    const checked = checkScenario({
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: {
        identity: "the-syndicate-profit-over-principle",
        hand: ["hedge-fund"],
        deck: ["hedge-fund", "hedge-fund", "hedge-fund"],
      },
      runner: {
        identity: "the-catalyst-convention-breaker",
        credits: 6,
        clicks: 4,
        hand,
        deck: ["cleaver", "cleaver", "cleaver"],
        installed: [{ card: "comet" }],
      },
    });
    assert.ok(checked.ok, checked.ok ? "" : checked.error);
    let state = settleEmptyWindows(scenarioSetup(checked.scenario, SEED)());
    const first = playableNow(state).find((entry) => entry.action.type === "play_event");
    assert.ok(first, "the Runner may play Sure Gamble");
    state = hostApply(state, first.action);
    const yes = playableNow(state).find(
      (entry) => entry.action.type === "choose_option" && entry.action.optionId === "decl:comet",
    );
    assert.ok(yes, "Comet offers another event");
    state = hostApply(state, yes.action);
    const plays = playableNow(state).filter((entry) => entry.actor === "runner");
    return {
      events: plays.filter((entry) => entry.action.type === "play_event").length,
      pass: plays.some((entry) => entry.action.type === "pass_window"),
      stop: openStop(state, "runner"),
      timingKey: state.timingKey,
      priority: queryLegality(state).priority,
    };
  });
  const waits = {
    pass: true,
    stop: { reason: "second_event", cite: "10.2.2a, 10.2.2b" },
    timingKey: "runner.takeAction",
    priority: "runner",
  };
  assert.deepEqual(seen, [
    { events: 1, ...waits },
    { events: 0, ...waits },
  ]);
});

test("yes to Hippo removes it from the game and trashes the ice, and the run goes on (CR 4.9.2, 1.19.1, 6.2.7c)", () => {
  const checked = checkScenario({
    turn: "runner",
    start: "action",
    turnNumber: 3,
    corp: {
      identity: "the-syndicate-profit-over-principle",
      credits: 0,
      deck: ["hedge-fund", "hedge-fund", "hedge-fund"],
      hand: ["hedge-fund"],
      installed: [{ card: "ice-wall", server: "hq", slot: "ice", rezzed: true }],
    },
    runner: {
      identity: "the-catalyst-convention-breaker",
      credits: 6,
      clicks: 4,
      deck: ["cleaver", "cleaver", "cleaver"],
      installed: [{ card: "hippo" }, { card: "corroder" }],
    },
  });
  assert.ok(checked.ok, checked.ok ? "" : checked.error);
  let state = settleEmptyWindows(scenarioSetup(checked.scenario, SEED)());
  const take = (wanted: (entry: ReturnType<typeof playableNow>[number]) => boolean, what: string) => {
    const entry = playableNow(state).find(wanted);
    assert.ok(entry, `${what} is offered`);
    state = hostApply(state, entry.action);
  };
  take(({ action }) => action.type === "basic_run" && action.serverId === "hq", "the run on HQ");
  for (let step = 0; step < 6 && state.run?.phase !== "encounter_ice"; step += 1) {
    take(({ action }) => action.type === "pass_window" || action.type === "continue_run", "a pass");
  }
  take(({ action }) => action.type === "break_subroutine", "Corroder's break");
  take(({ action }) => action.type === "choose_option" && action.optionId.includes("hippo"), "Hippo");
  assert.deepEqual(state.servers.hq.ice, []);
  assert.ok(state.run, "the run goes on");
  assert.ok(playableNow(state).length > 0, "a player has a move");
  for (const viewer of ["corp", "runner", "spectator"] as const) {
    const match = createMatch({ setup: () => structuredClone(state) });
    const view = match.snapshotForRole(viewer).view as { removedFromGame: Array<{ title: string }> };
    assert.deepEqual(
      view.removedFromGame.map((card) => card.title),
      ["Hippo"],
      viewer,
    );
  }
  const archives = Object.values(state.cards)
    .filter((card) => card.zone === "corp:archives")
    .map((card) => card.title);
  assert.deepEqual(archives, ["Ice Wall"]);
  assert.ok(!Object.values(state.cards).some((card) => card.zone === "runner:heap"));
});

test("the host never auto-passes an action window (CR 9.2.6b)", () => {
  let state = learnToPlaySetup(SEED);
  state = hostApply(hostApply(state, { type: "keep_starting_hand" }), { type: "keep_starting_hand" });
  state = playOn(state, (s) => s.timingKey === "corp.takeAction").state;
  // An action window has no Pass, so settling leaves it as it is.
  assert.equal(settleEmptyWindows(state).timingKey, "corp.takeAction");
});

test("every hidden-card play in a priority window has an open-information stop (CR 10.2.2a, 10.2.2b)", () => {
  // Random play through both formats. Wherever a seat with priority could
  // pass but has a play naming a card its opponent cannot see, `openStop`
  // must already stop it, so the host never pauses only because of that card.
  for (const format of FUZZ_FORMATS) {
    for (const seed of [3, 5, 8]) {
      let state = setupFor(format, seed)();
      autoWalk(state);
      state = settleEmptyWindows(state);
      const random = mulberry32(seed * 7919);
      for (let step = 0; step < 120 && !state.done; step += 1) {
        const legal = playableNow(state);
        if (legal.length === 0) break;
        const pass = legal.find((entry) => entry.action.type === "pass_window" && entry.actor !== "system");
        if (pass && pass.actor !== "system") {
          const seat = pass.actor;
          const opponent = seat === "corp" ? "runner" : "corp";
          const hidden = hiddenFrom(state, opponent);
          for (const entry of legal) {
            if (entry.actor !== seat || entry.action.type === "pass_window") continue;
            const named = Object.values(entry.action).filter(
              (value): value is string => typeof value === "string" && hidden.has(value),
            );
            if (named.length === 0) continue;
            assert.ok(
              openStop(state, seat),
              `${format} seed ${seed} step ${step}: ${seat} at ${state.timingKey} may ${entry.action.type} on hidden ${named.join(",")} with no open stop`,
            );
          }
        }
        const choice = legal[Math.floor(random() * legal.length)]!;
        state = hostApply(state, choice.action);
      }
    }
  }
});

/** The Corp passes its windows until the Runner has an action (a facedown card the Corp may rez gives it one first). */
async function corpPassesToRunner(match: ReturnType<typeof createMatch>): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    if (engineSnapshot(match, "runner").legal.length > 0) return;
    const pass = engineSnapshot(match, "corp").legal.find((entry) => entry.intent.type === "pass_window");
    assert.ok(pass, "the Corp has no window to pass");
    await match.submit(match.tokens.corp, `corp-pass-${i}`, pass.intent);
  }
  assert.fail("the Runner never got an action");
}

test("a card behind an additional cost to access is not shown to the Runner before they pay, nor after they decline (CR 7.1.2, 7.4.3)", async () => {
  const state = learnToPlaySetup(SEED);
  state.cards[state.corp.identityId]!.additionalCreditsToAccessRemoteRoot = 1;
  const asset = instantiateCard("pad-campaign", "taxed-1", "server:remote-1:root");
  asset.rezzed = false;
  asset.faceup = false;
  state.cards["taxed-1"] = asset;
  state.servers["remote-1"] = { id: "remote-1", kind: "remote", ice: [], root: ["taxed-1"] };
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  await corpPassesToRunner(match);
  const step = async (name: string, wanted: (intent: Intent) => boolean) => {
    const runner = engineSnapshot(match, "runner");
    const item = runner.legal.find((entry) => wanted(entry.intent));
    assert.ok(item, `${name}: ${runner.legal.map((entry) => entry.label).join(" | ")}`);
    return inEngineIds(match, "runner", await match.submit(match.tokens.runner, name, item.intent));
  };
  await step("run-remote", (intent) => intent.type === "basic_run" && intent.serverId === "remote-1");
  for (let i = 0; i < 10; i += 1) {
    await corpPassesToRunner(match);
    const runner = engineSnapshot(match, "runner");
    if (runner.legal.some((entry) => entry.intent.type === "access_card")) break;
    const onward = runner.legal.find(
      (entry) => entry.intent.type === "continue_run" || entry.intent.type === "pass_window",
    );
    assert.ok(onward, runner.legal.map((entry) => entry.label).join(" | "));
    await match.submit(match.tokens.runner, `onward-${i}`, onward.intent);
  }
  const asked = await step("access-remote", (intent) => intent.type === "access_card" && intent.cardId === "taxed-1");
  // The Corp's identity asks for 1 credit before the access (CR 1.16.10).
  const decline = asked.legal.find(
    (entry) => entry.intent.type === "choose_option" && entry.intent.optionId === "access-tax-decline:taxed-1",
  );
  assert.ok(decline, asked.legal.map((entry) => entry.label).join(" | "));
  const unseen = (snap: ReturnType<typeof engineSnapshot>, when: string) => {
    assert.equal(snap.access, undefined, when);
    assert.equal(snap.glossary["taxed-1"], undefined, when);
    assert.equal(JSON.stringify(snap).includes("PAD Campaign"), false, when);
  };
  unseen(asked, "before paying");
  const declined = inEngineIds(match, "runner", await match.submit(match.tokens.runner, "decline", decline.intent));
  unseen(declined, "after declining");
});

async function pinholeAccessShown(rezzed: boolean): Promise<void> {
  const state = learnToPlaySetup(SEED);
  for (const [id, server] of [
    ["attacked-1", "remote-1"],
    ["other-1", "remote-2"],
  ] as const) {
    const card = instantiateCard("pad-campaign", id, `server:${server}:root`);
    card.rezzed = rezzed;
    card.faceup = rezzed;
    state.cards[id] = card;
    state.servers[server] = { id: server, kind: "remote", ice: [], root: [id] };
  }
  state.cards["pin-1"] = instantiateCard("pinhole-threading", "pin-1", "runner:grip");
  state.runner.hand.push("pin-1");
  // After paying for Pinhole Threading the Runner cannot pay PAD Campaign's
  // trash cost, so the access has nothing to decide. A rezzed card's access
  // ends within a step; a facedown card's stops once for the Runner, so its
  // timing tells no seat about it (CR 10.2.2b).
  state.runner.credits = 1;
  const match = createMatch({ setup: () => state });
  await toRunnerTurn(match);
  await corpPassesToRunner(match);
  const play = engineSnapshot(match, "runner").legal.find(
    (entry) =>
      entry.intent.type === "play_event" && entry.intent.cardId === "pin-1" && entry.intent.serverId === "remote-1",
  );
  assert.ok(play);
  await match.submit(match.tokens.runner, "pinhole", play.intent);
  /** The card a seat is shown for the access: while it waits, or once it is over. */
  const seenAccess = (role: "runner" | "corp" | "spectator") => {
    const snap = inEngineIds(match, role, engineSnapshot(match, role));
    const accessing = (snap.view as { run?: { accessingCardId?: string | null } }).run?.accessingCardId;
    return snap.access?.title ?? (accessing ? snap.glossary[accessing]?.title : undefined);
  };
  let shown: string | undefined;
  // The access can finish on either seat's step: the Runner's pass, or the
  // Corp's last pass, after which the host passes the Runner's empty windows.
  // A facedown card stops the access for the Runner (CR 10.2.2b), and the
  // Runner sees it there.
  for (let i = 0; i < 20 && !shown; i += 1) {
    const runner = engineSnapshot(match, "runner");
    const mine =
      runner.legal.find((entry) => entry.intent.type === "continue_run" || entry.intent.type === "pass_window") ??
      runner.legal.find((entry) => entry.intent.type === "choose_option");
    const corpPass = engineSnapshot(match, "corp").legal.find((entry) => entry.intent.type === "pass_window");
    if (runner.legal.length > 0 && !mine) {
      shown = seenAccess("runner");
      break;
    }
    if (mine) await match.submit(match.tokens.runner, `step-${i}`, mine.intent);
    else if (corpPass) await match.submit(match.tokens.corp, `corp-step-${i}`, corpPass.intent);
    else break;
    shown = seenAccess("runner");
  }
  assert.equal(shown, "PAD Campaign");
  // The Corp may look at its own installed card; the spectator may not.
  assert.equal(seenAccess("corp"), "PAD Campaign");
  assert.equal(seenAccess("spectator"), undefined);
  // A facedown card is named nowhere in the spectator's snapshot (CR 10.2.2a).
  if (!rezzed) assert.equal(JSON.stringify(engineSnapshot(match, "spectator")).includes("PAD Campaign"), false);
}

test("an access an ability gives, with nothing to decide, shows the Runner the card: Pinhole Threading (CR 7.1.2)", async () => {
  await pinholeAccessShown(false);
});

test("an access that finishes in a window the host passes for a seat is shown too: Pinhole Threading with nothing to rez (CR 7.1.2)", async () => {
  await pinholeAccessShown(true);
});
