/**
 * Visibility fuzz, hand-built scenarios (CR audit tool 1.7). Seeded Learn to
 * play and Startup matches rarely reach facedown Runner installs, facedown
 * set-aside cards, or grip reveals, so each test here builds a position
 * (verification table V3), plays chosen intents through `Match`, and runs the
 * fuzz oracle (`VisibilityWatch`) over the Corp, Runner and spectator
 * snapshots after every intent. See `visibility-fuzz.ts` for the oracle.
 *
 * What each seat may see (CR v26.03):
 * - Facedown cards in play or set aside are hidden information
 *   (CR 1.21.1, CR 10.2.2a). Their controller may look at them
 *   (CR 1.21.2a), the other player and the spectator may not.
 * - Cards set aside facedown stay facedown (CR 4.8.6, CR 4.8.7).
 * - The grip is hidden from the Corp (CR 10.2.2a) until a card reveals it.
 *   A revealed card is shown to all players (CR 1.21.3) until the ability
 *   finishes or the card moves (CR 1.21.6). The spectator sees open
 *   information only (CR 10.2.3a).
 *
 * Leaks found here live in `scenarios` in
 * `tests/baselines/visibility-leaks.json`. That list only shrinks: a leak it
 * does not list fails, and so does a listed leak a scenario no longer finds.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { seatRefs, type GameState } from "netrunner-engine";
import { createMatch, forgetMatch } from "../../src/match/match.js";
import { checkScenario, scenarioSetup } from "../../src/setup/scenario.js";
import {
  playMatch,
  readBaseline,
  scenarioLeakKey,
  VisibilityWatch,
  type HiddenClass,
  type LeakExample,
  type Viewer,
} from "../../src/visibility/visibility-fuzz.js";

function scenario(body: unknown) {
  const checked = checkScenario(body);
  if (!checked.ok) throw new Error(checked.error);
  return checked.scenario;
}

const CORP_DECK = ["hedge-fund", "hedge-fund", "hedge-fund", "hedge-fund", "hedge-fund"];
const RUNNER_DECK = ["sure-gamble", "sure-gamble", "sure-gamble", "sure-gamble", "sure-gamble"];
const SYNDICATE = "the-syndicate-profit-over-principle";
const CATALYST = "the-catalyst-convention-breaker";

function watch(setup: () => GameState, seed: number): VisibilityWatch {
  return new VisibilityWatch(createMatch({ setup, scenario: true }), "startup", seed);
}

/** Submit the legal intent whose label matches, from whichever seat lists it. */
async function pick(w: VisibilityWatch, pattern: RegExp): Promise<void> {
  for (const seat of ["corp", "runner"] as const) {
    const entry = w.snaps[seat].legal.find((item) => pattern.test(item.label));
    if (!entry) continue;
    assert.equal(await w.submit(seat, entry.intent), true, `rejected: ${entry.label}`);
    return;
  }
  const listed = (["corp", "runner"] as const).map(
    (seat) => `${seat}: ${w.snaps[seat].legal.map((e) => e.label).join(" | ")}`,
  );
  assert.fail(`no legal intent matches ${pattern}\n${listed.join("\n")}`);
}

function card(w: VisibilityWatch, title: string) {
  const found = Object.values(w.state.cards).filter((c) => c.title === title);
  assert.equal(found.length, 1, `one ${title}`);
  return found[0]!;
}

function titlesIn(w: VisibilityWatch, ids: readonly string[]): string[] {
  return ids.map((id) => w.state.cards[id]?.title ?? "");
}

/** Leaks the direct title checks found, by match. */
const direct = new WeakMap<VisibilityWatch, LeakExample[]>();

/** Snapshot paths (normalized as the oracle does) whose string mentions `title`. */
function titlePaths(
  state: GameState,
  value: unknown,
  title: string,
  path = "",
): Array<{ path: string; value: string }> {
  if (typeof value === "string") return value.includes(title) ? [{ path, value }] : [];
  if (Array.isArray(value)) return value.flatMap((item) => titlePaths(state, item, title, `${path}[]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const part = state.cards[key] || key.startsWith("ref_") ? "{id}" : /^remote-\d+$/.test(key) ? "remote-N" : key;
    return titlePaths(state, item, title, path ? `${path}.${part}` : part);
  });
}

/**
 * A direct check beside the oracle: the title appears nowhere in these
 * viewers' snapshots. The oracle trusts the engine's zones; this check
 * follows the card text, so it also catches a card the engine put in the
 * wrong zone. A hit is recorded as a leak and settled against the baseline.
 */
function absentFrom(w: VisibilityWatch, title: string, viewers: readonly Viewer[], cls: HiddenClass): void {
  const found = direct.get(w) ?? [];
  direct.set(w, found);
  for (const viewer of viewers) {
    for (const hit of titlePaths(w.state, w.snaps[viewer], title)) {
      // The record of a reveal stays open: both players saw it (CR 1.21.3).
      if (revealed(w.state, title) && inRevealRecord(hit.path, hit.value, title)) continue;
      found.push({
        viewer,
        kind: "title",
        cls,
        path: hit.path,
        format: w.format,
        seed: w.seed,
        step: w.steps - 1,
        card: title,
        value: hit.value.slice(0, 160),
      });
    }
  }
}

/** True when the game's reveal record holds `title` (CR 1.21.3). */
function revealed(state: GameState, title: string): boolean {
  return (state.reveals ?? []).some((event) => event.cards.some((card) => card.title === title));
}

/** A title named in the view's reveal record, or in the "reveals" part of a log line. */
function inRevealRecord(path: string, value: string, title: string): boolean {
  if (path.startsWith("view.reveals[]")) return true;
  if (path !== "log[].summary") return false;
  const at = value.indexOf(" reveals ");
  return at >= 0 && value.slice(at).includes(title);
}

/** Compare a scenario's leaks with its baseline entries. */
function settle(name: string, leaks: readonly LeakExample[]): void {
  const recorded = new Set(
    (readBaseline().scenarios ?? []).filter((e) => e.scenario === name).map((e) => scenarioLeakKey(name, e)),
  );
  const found = new Map(leaks.map((leak) => [scenarioLeakKey(name, leak), leak]));
  const added = [...found.keys()]
    .filter((key) => !recorded.has(key))
    .map(
      (key) =>
        `${key} (step ${found.get(key)!.step} ${found.get(key)!.card}: ${JSON.stringify(found.get(key)!.value)})`,
    );
  const gone = [...recorded].filter((key) => !found.has(key));
  assert.deepEqual(added, [], "new visibility leaks");
  assert.deepEqual(gone, [], "fixed leaks still in tests/baselines/visibility-leaks.json scenarios: remove them");
}

async function finish(name: string, w: VisibilityWatch): Promise<void> {
  forgetMatch(w.match.id);
  settle(name, [...w.leaks, ...(direct.get(w) ?? [])]);
}

// ------------------------------------------------- facedown Runner installs

test("Apex installs a grip card facedown: hidden from the Corp and the spectator (CR 1.21.1, CR 1.21.2a)", async () => {
  const name = "apex-facedown-install";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "turn",
        turnNumber: 2,
        corp: { identity: SYNDICATE, hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: "apex-invasive-predator",
          credits: 5,
          hand: ["sure-gamble", "jailbreak", "cleaver"],
          deck: RUNNER_DECK,
        },
      }),
      31,
    ),
    31,
  );
  // The Runner's own choice names the card: the Runner may see it (CR 1.21.2a).
  await pick(w, /Apex.*Install 1 card from grip facedown/);
  await pick(w, /Install Jailbreak facedown/);
  const jailbreak = card(w, "Jailbreak");
  assert.equal(jailbreak.zone, "runner:installed");
  assert.equal(jailbreak.faceup, false);
  absentFrom(w, "Jailbreak", ["corp", "spectator"], "facedown_installed"); // CR 1.21.1, CR 10.2.2a
  assert.ok(JSON.stringify(w.snaps.runner).includes("Jailbreak"), "the Runner may look at it (CR 1.21.2a)");
  // The turn-begin ability resolves once; the turn goes on to the action phase (CR 9.6.6).
  assert.ok(!w.snaps.runner.legal.some((e) => /Apex/.test(e.label)), "Apex is not offered again");
  assert.notEqual(w.state.timingKey, "runner.turnBegins");
  await finish(name, w);
});

test("facedown installed Runner cards stay hidden through a played-out match (CR 1.21.1, CR 10.2.2a)", async () => {
  const name = "facedown-runner-installs-played";
  const base = scenarioSetup(
    scenario({
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: {
        identity: SYNDICATE,
        credits: 8,
        hand: ["hedge-fund", "ice-wall", "offworld-office"],
        deck: [...CORP_DECK, "ice-wall", "tithe", "palisade", ...CORP_DECK],
        installed: [{ card: "ice-wall", server: "hq", rezzed: true }],
      },
      runner: {
        identity: CATALYST,
        clicks: 4,
        credits: 6,
        hand: ["sure-gamble", "jailbreak"],
        deck: [...RUNNER_DECK, "jailbreak", ...RUNNER_DECK],
        installed: [{ card: "cleaver" }, { card: "docklands-pass" }],
      },
    }),
    37,
  );
  // As if Apex or Reboot installed them facedown: the scenario places
  // Runner cards faceup, so turn these two over.
  const setup = () => {
    const state = base();
    for (const id of state.runner.installed) state.cards[id]!.faceup = false;
    return state;
  };
  // Seat driver only: `scenario.test.ts` already runs a scenario through the debug driver.
  const result = await playMatch("startup", 37, 60, "seat", setup);
  assert.notEqual(result.ended, "crash", result.detail ?? "");
  assert.ok(result.steps > 10, `${result.steps} steps`);
  settle(name, result.leaks);
});

test("Read-Write Share hosts a grip card facedown, then shuffles it into the stack (Startup; CR 1.21.1, CR 1.21.2a)", async () => {
  const name = "read-write-share-facedown-host";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: SYNDICATE, hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: CATALYST,
          clicks: 4,
          credits: 5,
          hand: ["read-write-share", "jailbreak", "cleaver"],
          deck: RUNNER_DECK,
        },
      }),
      41,
    ),
    41,
  );
  await pick(w, /Install Read-Write Share/);
  await pick(w, /Read-Write Share: Host Jailbreak facedown/);
  const jailbreak = card(w, "Jailbreak");
  assert.equal(jailbreak.faceup, false);
  assert.match(String(jailbreak.zone), /^hosted:/);
  absentFrom(w, "Jailbreak", ["corp", "spectator"], "facedown_installed"); // CR 1.21.1, CR 10.2.2a
  await pick(w, /Read-Write Share: \[trash\]/);
  // [trash] sets the hosted card aside as the cost is paid, then shuffles it
  // into the stack (CR 9.5.5, card text).
  assert.equal(card(w, "Jailbreak").zone, "runner:stack");
  absentFrom(w, "Jailbreak", ["corp", "spectator"], "deck"); // CR 4.1.5, CR 10.2.2a
  await finish(name, w);
});

test("Bookmark hosts grip cards facedown and returns them (CR 1.21.1, CR 1.21.2a)", async () => {
  const name = "bookmark-facedown-host";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: SYNDICATE, hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: CATALYST,
          clicks: 4,
          credits: 5,
          hand: ["sure-gamble", "jailbreak", "cleaver"],
          deck: RUNNER_DECK,
          installed: [{ card: "bookmark" }],
        },
      }),
      43,
    ),
    43,
  );
  await pick(w, /Bookmark: \[click\]: Host up to 3/);
  await pick(w, /Host Jailbreak facedown/);
  await pick(w, /Host Cleaver facedown/);
  await pick(w, /Done hosting/);
  for (const title of ["Jailbreak", "Cleaver"]) {
    assert.equal(card(w, title).faceup, false);
    absentFrom(w, title, ["corp", "spectator"], "facedown_installed"); // CR 1.21.1, CR 10.2.2a
  }
  await pick(w, /^Pass/);
  await pick(w, /Bookmark: \[click\]: Add all hosted/);
  for (const title of ["Jailbreak", "Cleaver"]) {
    assert.equal(card(w, title).zone, "runner:grip");
    absentFrom(w, title, ["corp", "spectator"], "hand"); // CR 10.2.2a
  }
  await finish(name, w);
});

// ------------------------------------------------- facedown set-aside cards

test("Ayla's facedown set-aside cards stay hidden, also when one moves to the grip (CR 4.8.6, CR 4.8.7)", async () => {
  const name = "ayla-facedown-set-aside";
  const base = scenarioSetup(
    scenario({
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: { identity: SYNDICATE, hand: ["hedge-fund"], deck: CORP_DECK },
      runner: {
        identity: "ayla-bios-rahim-simulant-specialist",
        clicks: 4,
        credits: 5,
        hand: ["sure-gamble"],
        deck: ["jailbreak", "cleaver", "creative-commission", "vrcation", ...RUNNER_DECK],
      },
    }),
    47,
  );
  // Ayla sets aside before the starting hand (startIdentitySetup); a
  // scenario skips the opening, so set the top four aside facedown here.
  const setup = () => {
    const state = base();
    const aside = state.runner.deck.splice(0, 4);
    state.runner.setAside = aside;
    for (const id of aside) {
      state.cards[id]!.zone = "runner:set-aside";
      state.cards[id]!.faceup = false;
    }
    return state;
  };
  const w = watch(setup, 47);
  const titles = ["Jailbreak", "Cleaver", "Creative Commission", "VRcation"];
  for (const title of titles) absentFrom(w, title, ["corp", "spectator"], "facedown_set_aside"); // CR 4.8.6
  assert.ok(JSON.stringify(w.snaps.runner).includes("Cleaver"), "Ayla's Runner may look at them (CR 1.21.2)");
  await pick(w, /Ayla.*Add 1 card from set-aside to grip/);
  await pick(w, /Ayla.*Add Cleaver to grip/);
  assert.equal(card(w, "Cleaver").zone, "runner:grip");
  for (const title of titles) absentFrom(w, title, ["corp", "spectator"], "facedown_set_aside"); // CR 4.8.6, CR 10.2.2a
  await finish(name, w);
});

// ------------------------------------------------- trashed cards set aside or shuffled away

test("Skorpios sets aside the grip cards meat damage trashes, faceup, and the Corp removes one from the game (CR 4.8.6, CR 10.2.2a)", async () => {
  const name = "skorpios-set-aside";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "corp",
        start: "action",
        turnNumber: 3,
        corp: {
          identity: "skorpios-defense-systems-persuasive-power",
          clicks: 3,
          credits: 10,
          hand: ["scorched-earth"],
          deck: CORP_DECK,
        },
        runner: {
          identity: CATALYST,
          credits: 5,
          tags: 1,
          hand: ["sure-gamble", "jailbreak", "cleaver", "vrcation", "creative-commission"],
          deck: ["diesel", "diesel", "diesel", "diesel", "diesel"],
        },
      }),
      53,
    ),
    53,
  );
  const grip = ["Sure Gamble", "Jailbreak", "Cleaver", "VRcation", "Creative Commission"];
  for (const title of grip) absentFrom(w, title, ["corp", "spectator"], "hand"); // CR 10.2.2a
  await pick(w, /Play Scorched Earth/);
  while (!w.state.pendingChoice?.options.some((o) => o.id.startsWith("skorpios-rfg:"))) {
    await pick(w, /^Pass|^Continue|^Done/);
  }
  // Meat damage trashes at random (CR 10.4.2a): four of the five are set
  // aside faceup in a public zone (CR 4.8.6, 4.1.4), the fifth stays hidden.
  const aside = (w.state.runner.setAside ?? []).map((id) => w.state.cards[id]!.title);
  assert.equal(aside.length, 4);
  for (const title of grip.filter((t) => !aside.includes(t))) {
    absentFrom(w, title, ["corp", "spectator"], "hand"); // CR 10.2.2a
  }
  await pick(w, new RegExp(`Remove ${aside[0]} from the game`));
  assert.equal(card(w, aside[0]!).zone, "removed-from-game");
  for (const title of aside.slice(1)) assert.equal(card(w, title).zone, "runner:heap");
  await finish(name, w);
});

test("Marilyn Campaign trashed from a remote is shuffled into R&D, and no seat can follow it there (CR 4.1.5, CR 10.2.2b)", async () => {
  const name = "marilyn-rd";
  const base = scenarioSetup(
    scenario({
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: {
        identity: SYNDICATE,
        hand: ["hedge-fund"],
        deck: CORP_DECK,
        installed: [{ card: "marilyn-campaign", server: "remote-1", slot: "root", rezzed: true }],
      },
      runner: { identity: CATALYST, clicks: 4, credits: 10, hand: ["sure-gamble"], deck: RUNNER_DECK },
    }),
    59,
  );
  // Rezzing loads 8 credits (a scenario places it rezzed without the rez).
  const setup = () => {
    const state = base();
    for (const c of Object.values(state.cards)) if (c.title === "Marilyn Campaign") c.hostedCredits = 8;
    return state;
  };
  const w = watch(setup, 59);
  await pick(w, /^Run remote 1/);
  while (!w.state.pendingChoice?.options.some((o) => o.id.startsWith("marilyn-rd:"))) {
    await pick(w, /^Pay 3.*trash|^Trash Marilyn|^Access|^Pass|^Continue/);
  }
  await pick(w, /Shuffle Marilyn Campaign into R&D/);
  assert.equal(card(w, "Marilyn Campaign").zone, "corp:rd");
  // A step later, the card in R&D is still one no seat may follow: the
  // oracle checks its refs. The log keeps the Corp's choice, which every
  // seat saw made on a faceup card (CR 10.2.3a); the board names it nowhere.
  await pick(w, /^Gain 1 credit/);
  for (const viewer of ["runner", "spectator"] as const) {
    assert.deepEqual(titlePaths(w.state, w.snaps[viewer].view, "Marilyn Campaign"), [], viewer); // CR 4.1.5
  }
  await finish(name, w);
});

test("Behold! accessed in R&D stays revealed to both players for the whole access, after its tags ability resolves (CR 1.21.7, CR 10.2.3a)", async () => {
  const name = "behold-rd-access";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: SYNDICATE, credits: 10, hand: ["hedge-fund"], deck: ["behold", ...CORP_DECK] },
        runner: { identity: CATALYST, clicks: 4, credits: 5, hand: ["sure-gamble"], deck: RUNNER_DECK },
      }),
      59,
    ),
    59,
  );
  await pick(w, /^Run R&D/);
  while (w.state.run?.accessingCardId !== card(w, "Behold!").id) await pick(w, /Breach R&D|^Access|^Pass|^Continue/);
  // "While the Runner is accessing this asset in R&D, they must reveal it":
  // the Corp pays 4 for 2 tags, and that ability finishes while the access
  // goes on. The card stays revealed (CR 1.21.7): every seat may name it,
  // which the oracle checked after each intent above and checks here.
  await pick(w, /Behold!.*(Pay|pay)/);
  const behold = card(w, "Behold!");
  assert.equal(behold.zone, "corp:rd");
  assert.equal(w.state.run?.accessingCardId, behold.id, "the access goes on");
  assert.ok(!behold.revealing, "the ability that recorded the reveal has finished");
  for (const viewer of ["corp", "runner", "spectator"] as const) {
    assert.ok(titlePaths(w.state, w.snaps[viewer], "Behold!").length > 0, `${viewer} sees Behold! (CR 1.21.7)`);
  }
  // After the access it is a card in R&D again: the snapshot names it nowhere
  // (CR 4.1.5). The log and the reveal record keep what every seat saw while
  // it was revealed (CR 1.21.3).
  while (w.state.run) await pick(w, /^Finish access|^Done|^Continue|^Pass/);
  assert.equal(card(w, "Behold!").zone, "corp:rd");
  for (const viewer of ["corp", "runner", "spectator"] as const) {
    const board = titlePaths(w.state, w.snaps[viewer], "Behold!").filter(
      (hit) => !hit.path.startsWith("log") && !hit.path.startsWith("view.reveals[]"),
    );
    assert.deepEqual(board, [], viewer);
  }
  await finish(name, w);
});

// ------------------------------------------------- choices about grip cards

test("Bazaar offers the second copy of a mod once per icebreaker, and only the Runner reads the offer (CR 8.5.16b, CR 10.2.2a)", async () => {
  const name = "bazaar-mod-per-icebreaker";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: SYNDICATE, hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: CATALYST,
          clicks: 4,
          credits: 10,
          hand: ["the-personal-touch", "the-personal-touch"],
          deck: RUNNER_DECK,
          installed: [{ card: "bazaar" }, { card: "corroder" }, { card: "gordian-blade" }],
        },
      }),
      61,
    ),
    61,
  );
  // The install's label does not name the host, so pick by the intent's.
  const corroder = seatRefs(w.state, "runner").byId.get(card(w, "Corroder").id);
  const install = w.snaps.runner.legal.find((e) => JSON.stringify(e.intent).includes(`"${corroder}"`));
  assert.ok(install, "an install of The Personal Touch on Corroder");
  assert.equal(await w.submit("runner", install.intent), true);
  type Choice = { chooser?: string; options?: Array<{ label: string }> } | null | undefined;
  const offer = (viewer: Viewer) =>
    ((w.snaps[viewer].view as { pendingChoice?: Choice }).pendingChoice?.options ?? []).map((o) => o.label);
  // The Runner picks the icebreaker for the copy as it is installed (CR
  // 8.5.16b): one option per icebreaker, and one to decline.
  const runner = offer("runner");
  assert.ok(
    runner.some((label) => /Corroder/.test(label)),
    runner.join(" | "),
  );
  assert.ok(
    runner.some((label) => /Gordian Blade/.test(label)),
    runner.join(" | "),
  );
  // The copy is still in the grip: the Corp and a spectator do not learn it
  // is there, nor which icebreakers it could go on (CR 10.2.2a).
  for (const viewer of ["corp", "spectator"] as const) {
    const labels = offer(viewer);
    assert.ok(labels.length > 0, `${viewer} sees a choice open`);
    for (const label of labels) assert.doesNotMatch(label, /Personal Touch|Corroder|Gordian/, `${viewer}: ${label}`);
  }
  await pick(w, /Gordian Blade/);
  const copies = Object.values(w.state.cards).filter((c) => c.title === "The Personal Touch");
  assert.deepEqual(copies.map((c) => (c.hostId ? w.state.cards[c.hostId]!.title : c.zone)).sort(), [
    "Corroder",
    "Gordian Blade",
  ]);
  await finish(name, w);
});

// ------------------------------------------------- grip reveals

test("Touch-ups reveals the grip to both players at that step only (Startup; CR 1.21.3, CR 1.21.6)", async () => {
  const name = "touch-ups-grip-reveal";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "corp",
        start: "action",
        turnNumber: 3,
        corp: {
          identity: SYNDICATE,
          clicks: 3,
          credits: 12,
          hand: ["touch-ups", "hedge-fund"],
          deck: CORP_DECK,
          installed: [{ card: "offworld-office", server: "remote-1" }],
        },
        runner: { identity: CATALYST, credits: 0, hand: ["sure-gamble", "jailbreak", "cleaver"], deck: RUNNER_DECK },
      }),
      53,
    ),
    53,
  );
  await pick(w, /Play Touch-ups/);
  // The advancement counter goes on a card the Corp chooses, asked even with
  // one candidate when a facedown card is among them (engine v1.148.40, row
  // 651; CR 10.2.2b).
  await pick(w, /Touch-ups: Place on Offworld Office/);
  await pick(w, /Touch-ups: Choose event/);
  assert.ok(
    (w.state.reveals ?? []).some((event) => event.cards.some((c) => c.title === "Cleaver")),
    "the whole grip is revealed (CR 1.21.3)",
  );
  // The Corp chooses up to 2 revealed cards of that type (card text; CR 1.15.2).
  assert.ok(
    w.snaps.corp.legal.some((e) => /Touch-ups: Sure Gamble/.test(e.label)),
    "the Corp picks",
  );
  assert.ok(!w.snaps.runner.legal.some((e) => /Touch-ups: Sure Gamble/.test(e.label)), "the Runner does not pick");
  await pick(w, /Touch-ups: Sure Gamble/);
  await pick(w, /Touch-ups: Done/);
  assert.ok(!titlesIn(w, w.state.runner.hand).includes("Sure Gamble"), "Sure Gamble left the grip");
  // After the ability, the grip is hidden again (CR 1.21.6); the oracle checks
  // every new string from here on. The Corp has a facedown card installed,
  // so its (R)(S) window waits for it first (CR 5.6.2a, 10.2.2a).
  await pick(w, /^Pass$/);
  await pick(w, /Gain 1 credit/);
  await finish(name, w);
});

test("Invasion of Privacy reveals the grip (CR 1.21.3, CR 1.21.6)", async () => {
  const name = "invasion-of-privacy-grip-reveal";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "corp",
        start: "action",
        turnNumber: 3,
        corp: {
          identity: SYNDICATE,
          clicks: 3,
          credits: 12,
          hand: ["invasion-of-privacy", "hedge-fund"],
          deck: CORP_DECK,
        },
        runner: { identity: CATALYST, credits: 0, hand: ["sure-gamble", "jailbreak", "cleaver"], deck: RUNNER_DECK },
      }),
      59,
    ),
    59,
  );
  await pick(w, /Play Invasion of Privacy/);
  // The Corp may trash a revealed event: its option is usable (CR 1.21.3).
  await pick(w, /Invasion of Privacy: Trash Sure Gamble/);
  assert.ok(titlesIn(w, w.state.runner.discardPile).includes("Sure Gamble"), "Sure Gamble is in the heap");
  if (w.snaps.corp.legal.some((e) => /Invasion of Privacy: Done/.test(e.label))) {
    await pick(w, /Invasion of Privacy: Done/);
  }
  await pick(w, /Gain 1 credit/);
  absentFrom(w, "Cleaver", ["corp", "spectator"], "hand"); // the reveal ended with the ability (CR 1.21.6)
  await finish(name, w);
});

test("Harishchandra Ent. plays the grip revealed only while the Runner is tagged (CR 1.21.3, CR 10.2.2a)", async () => {
  const name = "harishchandra-tagged-grip";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: "harishchandra-ent-where-youre-the-star", hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: CATALYST,
          clicks: 4,
          credits: 5,
          tags: 1,
          hand: ["sure-gamble", "jailbreak", "cleaver"],
          deck: RUNNER_DECK,
        },
      }),
      61,
    ),
    61,
  );
  // While tagged, the Corp may see the grip (CR 1.21.3), a card drawn into it
  // included. The spectator sees it too: both players can (CR 10.2.3a).
  await pick(w, /Draw 1 card/);
  await pick(w, /Play Sure Gamble/);
  await pick(w, /Gain 1 credit/);
  await finish(name, w);
});

test.todo(
  "Harishchandra Ent.: the Corp's snapshot shows the revealed grip while the Runner is tagged (CR 1.21.3). " +
    "The engine's view lists it in `opponent.revealedHand`, but the game strips the ids to null.",
);

test("Harishchandra Ent.: after the Runner removes the tag, the grip is hidden again (CR 5.2.7g, CR 10.2.2a)", async () => {
  const name = "harishchandra-remove-tag";
  const w = watch(
    scenarioSetup(
      scenario({
        turn: "runner",
        start: "action",
        turnNumber: 2,
        corp: { identity: "harishchandra-ent-where-youre-the-star", hand: ["hedge-fund"], deck: CORP_DECK },
        runner: {
          identity: CATALYST,
          clicks: 4,
          credits: 5,
          tags: 1,
          hand: ["sure-gamble", "jailbreak", "cleaver"],
          deck: RUNNER_DECK,
        },
      }),
      67,
    ),
    67,
  );
  // Removing a tag is a Runner basic action (CR 5.2.7g).
  await pick(w, /Remove 1 tag/);
  assert.equal(w.state.runner.tags, 0);
  // Untagged, the grip is hidden from the Corp again (CR 10.2.2a); the oracle
  // checks every snapshot from here on, a newly drawn card included.
  await pick(w, /Draw 1 card/);
  absentFrom(w, "Cleaver", ["corp", "spectator"], "hand");
  await finish(name, w);
});
