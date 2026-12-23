/**
 * FX-card-id: a card seen once cannot be followed into a hidden zone
 * (CR 1.12.1, 10.2.2a).
 *
 * The engine names each card in a seat's snapshot by a ref that changes when
 * the card becomes a new object (engine `seatRefs`). These tests check the
 * fuzz's `followed` oracle catches a seat that could follow a card, and the
 * match end to end: what the Runner and the spectator are sent, and that an
 * intent sent by ref is applied.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { seatRefs, type GameState, type Intent } from "netrunner-engine";
import type { SeatSnapshot } from "../../src/match/match.js";
import { createMatch, forgetMatch } from "../../src/match/match.js";
import { FollowWatch, setupFor } from "../../src/visibility/visibility-fuzz.js";

/** A snapshot that names one card in one place, as the old wire did. */
function naming(name: string, where: "access" | "root"): SeatSnapshot {
  const body = where === "access" ? { access: { id: name } } : { view: { servers: [{ root: [{ id: name }] }] } };
  return body as unknown as SeatSnapshot;
}

/** A Learn to play opening with one HQ card the Runner accesses, then the Corp installs facedown. */
function accessThenInstall(): { before: GameState; after: GameState; card: string } {
  const before = setupFor("learn_to_play", 7)();
  const card = before.corp.hand[0]!;
  const after = structuredClone(before);
  after.corp.hand = after.corp.hand.filter((id) => id !== card);
  after.servers.hq!.root.push(card);
  after.cards[card]!.zone = "server:hq:root";
  after.cards[card]!.faceup = false;
  after.cards[card]!.rezzed = false;
  return { before, after, card };
}

test("the fuzz oracle flags a Runner who can follow the HQ card it accessed into a facedown install (CR 1.12.1, 10.2.2a)", () => {
  const { before, after, card } = accessThenInstall();
  const watch = new FollowWatch();
  watch.note(before);
  assert.deepEqual(
    watch.check("runner", before, naming(card, "access"), 1).filter((leak) => leak.kind === "followed"),
    [],
  );
  watch.note(after);
  const all = watch.check("runner", after, naming(card, "root"), 2);
  // The old wire named cards by engine id, which the oracle flags too.
  assert.ok(all.some((leak) => leak.kind === "engine_id"));
  const leaks = all.filter((leak) => leak.kind === "followed");
  assert.equal(leaks.length, 1);
  assert.equal(leaks[0]!.kind, "followed");
  assert.equal(leaks[0]!.cls, "facedown_installed");
  assert.equal(leaks[0]!.path, "{new object}");
});

test("the fuzz oracle flags a Runner who can tell a card it accesses in HQ is one it accessed before (CR 10.2.2a, 10.2.2b)", () => {
  const { before, card } = accessThenInstall();
  const watch = new FollowWatch();
  watch.note(before);
  watch.check("runner", before, naming(card, "access"), 1);
  watch.note(before);
  const leaks = watch.check("runner", before, naming(card, "access"), 3).filter((leak) => leak.kind === "followed");
  assert.equal(leaks.length, 1);
  assert.equal(leaks[0]!.path, "{same hidden card}");
});

test("the engine's refs pass the fuzz oracle across the same moves (CR 1.12.1)", () => {
  const { before, after, card } = accessThenInstall();
  before.viewEpoch = 1;
  after.viewEpoch = 2;
  const watch = new FollowWatch();
  const ref = (state: GameState) => seatRefs(state, "runner").byId.get(card)!;
  watch.note(before);
  watch.check("runner", before, naming(ref(before), "access"), 1);
  watch.note(after);
  assert.notEqual(ref(after), ref(before));
  assert.deepEqual(watch.check("runner", after, naming(ref(after), "root"), 2), []);
});

test("a facedown installed card keeps its name while it stays installed, so the oracle does not flag it (CR 1.12.1, 4.6.1)", () => {
  const { after, card } = accessThenInstall();
  const watch = new FollowWatch();
  const ref = seatRefs(after, "runner").byId.get(card)!;
  watch.note(after);
  watch.check("runner", after, naming(ref, "root"), 1);
  watch.note(after);
  assert.deepEqual(watch.check("runner", after, naming(ref, "root"), 2), []);
});

test("no seat or spectator snapshot names a card by its engine id, and an intent sent by ref is applied (CR 1.12.1, 10.2.2a)", async () => {
  const match = createMatch({ setup: setupFor("learn_to_play", 7) });
  try {
    const raw = () => (match as unknown as { state: GameState }).state;
    let state = raw();
    for (const role of ["corp", "runner", "spectator"] as const) {
      const text = JSON.stringify(match.snapshotForRole(role));
      for (const id of Object.keys(state.cards)) {
        assert.ok(!new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(text), `${role} sees ${id}`);
      }
    }
    // Play on until the Corp may install a card from HQ.
    let install: SeatSnapshot["legal"][number] | undefined;
    for (let step = 0; step < 30 && !install; step++) {
      for (const seat of ["corp", "runner"] as const) {
        const legal = match.snapshotForRole(seat).legal;
        install =
          seat === "corp" ? legal.find((entry) => (entry.intent as Intent).type === "basic_install") : undefined;
        if (install) break;
        const next = legal.find((entry) => !("cardId" in (entry.intent as object)));
        if (next) {
          await match.submit(match.tokens[seat], `fx-card-id-walk-${step}-${seat}`, next.intent as Intent);
          break;
        }
      }
    }
    assert.ok(install, "the Corp may install a card from HQ");
    state = raw();
    const sent = install.intent as Intent & { cardId: string };
    assert.ok(!state.cards[sent.cardId], "the intent names the card by its ref");
    const engineId = seatRefs(state, "corp").byRef.get(sent.cardId)!;
    await match.submit(match.tokens.corp, "fx-card-id-1", sent);
    const after = raw();
    assert.match(String(after.cards[engineId]!.zone), /^server:/);
    const logged = match.gameLog().at(-1)!;
    assert.equal((logged.intent as { cardId: string }).cardId, engineId, "the applied-intent log keeps engine ids");
  } finally {
    forgetMatch(match.id);
  }
});

// ---------------------------------------------------------------- the match, end to end

type Match = ReturnType<typeof createMatch>;
type Role = "corp" | "runner" | "spectator";

function rawState(match: Match): GameState {
  return (match as unknown as { state: GameState }).state;
}

/** Every string a role's snapshot holds, keys included: every name it may keep for a card. */
function names(match: Match, role: Role): Set<string> {
  const out = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.add(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        out.add(key);
        walk(inner);
      }
    }
  };
  walk(match.snapshotForRole(role));
  return out;
}

/** How `role`'s snapshot names `cardId` now. */
function nameOf(match: Match, role: Role, cardId: string): string {
  return seatRefs(rawState(match), role).byId.get(cardId)!;
}

/** The Learn to play opening, both hands kept, at the Corp's first action. */
async function opened(plant: (state: GameState) => void): Promise<Match> {
  const state = setupFor("learn_to_play", 7)();
  plant(state);
  const match = createMatch({ setup: () => state });
  await match.submit(match.tokens.corp, "keep-corp", { type: "keep_starting_hand" });
  await match.submit(match.tokens.runner, "keep-runner", { type: "keep_starting_hand" });
  return match;
}

/** A card moves from HQ to the outermost ice of R&D, facedown, as the Corp's install would leave it. */
function installFacedown(state: GameState, cardId: string): void {
  state.corp.hand = state.corp.hand.filter((id) => id !== cardId);
  state.servers.rd!.ice.unshift(cardId);
  const card = state.cards[cardId]!;
  card.zone = "server:rd:ice";
  card.faceup = false;
  card.rezzed = false;
}

test("the Runner cannot tell which facedown installed card is the HQ card it accessed (CR 1.12.1, 10.2.2a)", async () => {
  const match = await opened(() => {});
  const state = rawState(match);
  const [accessed, other] = state.corp.hand;
  // The Runner is accessing the HQ card (CR 7.1.2).
  state.run = {
    attackedServerId: "hq",
    accessCandidates: [],
    accessedCardIds: [],
    randomAccessLimit: null,
    accessingCardId: accessed,
  } as unknown as GameState["run"];
  const seen = names(match, "runner");
  state.run = null;
  installFacedown(state, accessed!);
  installFacedown(state, other!);
  const now = names(match, "runner");
  for (const id of [accessed!, other!]) {
    assert.ok(now.has(nameOf(match, "runner", id)), "the Runner sees the facedown ice");
    assert.ok(!seen.has(nameOf(match, "runner", id)), "nothing the Runner saw names it");
    assert.ok(!now.has(id));
  }
});

test("the Corp cannot tell which installed card came from the grip it saw revealed (CR 1.12.1, 10.2.2a)", async () => {
  const match = await opened((state) => {
    // Harishchandra Ent.: "While the Runner is tagged, they play with the grip revealed."
    const id = state.corp.identityId;
    (state.cards[id] as { revealGripWhileRunnerTagged?: boolean }).revealGripWhileRunnerTagged = true;
    state.runner.tags = 1;
  });
  const state = rawState(match);
  const shown = names(match, "corp");
  const gripCard = state.runner.hand[0]!;
  assert.ok(shown.has(nameOf(match, "corp", gripCard)), "the Corp sees the revealed grip");
  // Apex installs it facedown.
  state.runner.hand = state.runner.hand.filter((id) => id !== gripCard);
  state.runner.installed.push(gripCard);
  state.cards[gripCard]!.zone = "runner:installed";
  state.cards[gripCard]!.faceup = false;
  const ref = nameOf(match, "corp", gripCard);
  assert.ok(names(match, "corp").has(ref));
  assert.ok(!shown.has(ref));
  assert.ok(!names(match, "corp").has(gripCard));
});

test("the spectator cannot tell that a facedown ice is the rezzed ice it saw go back to HQ (CR 1.12.1, 10.2.2a, 10.2.3a)", async () => {
  const match = await opened(() => {});
  /** The Corp installs `ice` from HQ to protect R&D, through its own legal list. */
  const install = async (ice: string, id: string) => {
    const legal = match.snapshotForRole("corp").legal.find((entry) => {
      const intent = entry.intent as Intent & { cardId?: string; destination?: { kind: string; serverId?: string } };
      return (
        intent.type === "basic_install" &&
        intent.cardId === nameOf(match, "corp", ice) &&
        intent.destination?.kind === "protect" &&
        intent.destination.serverId === "rd"
      );
    });
    assert.ok(legal, "the Corp may install the ice on R&D");
    await match.submit(match.tokens.corp, id, legal.intent as Intent);
    assert.equal(rawState(match).cards[ice]!.zone, "server:rd:ice");
  };
  const ice = rawState(match).corp.hand.find((id) => rawState(match).cards[id]!.type === "ice")!;
  assert.ok(ice, "the Corp holds an ice");
  await install(ice, "install-1");
  // Rezzed: the spectator sees it (CR 4.6.3).
  rawState(match).cards[ice]!.rezzed = true;
  rawState(match).cards[ice]!.faceup = true;
  const seen = names(match, "spectator");
  assert.ok(seen.has(nameOf(match, "spectator", ice)));
  // An effect adds it to HQ, and the Corp installs it again, unrezzed.
  const state = rawState(match);
  state.servers.rd!.ice = state.servers.rd!.ice.filter((id) => id !== ice);
  state.corp.hand.push(ice);
  state.cards[ice]!.zone = "corp:hq";
  state.cards[ice]!.rezzed = false;
  state.cards[ice]!.faceup = false;
  await match.submit(match.tokens.corp, "gain", { type: "basic_gain_credit" });
  assert.ok(
    !names(match, "spectator").has(nameOf(match, "spectator", ice)),
    "in HQ the spectator holds no name for it",
  );
  await install(ice, "install-2");
  const ref = nameOf(match, "spectator", ice);
  assert.ok(names(match, "spectator").has(ref));
  assert.ok(!seen.has(ref));
});

test("the order of a snapshot's card glossary says nothing about which card is which (CR 1.12.1, 10.2.2b)", async () => {
  const match = await opened(() => {});
  for (const role of ["corp", "runner", "spectator"] as const) {
    const keys = Object.keys(match.snapshotForRole(role).glossary);
    assert.ok(keys.length >= 2, role);
    assert.deepEqual(keys, [...keys].sort(), role);
  }
});
