/**
 * Six effects that told a seat what hidden cards are (FX-filter-leaks;
 * engine fix in the pin this test lands with). Each asked, skipped, or
 * moved a card depending on cards the other seat may not see (CR 10.2.2a,
 * 10.2.2b), or treated a facedown card as the card it hides (CR 8.1.4a):
 *
 * - Fear the Masses: "reveal any number of copies of Fear the Masses from
 *   your grip": asked only while the grip held a copy.
 * - Paige Piper: "search your stack for any number of copies of that card":
 *   asked only while the stack held a copy.
 * - Tech Startup: "search R&D for an asset, reveal it, and install it":
 *   asked only while R&D held an asset.
 * - Emergent Creativity: "Trash any number of programs and/or pieces of
 *   hardware from your grip": the Corp saw the choice collapse to "done"
 *   once the grip held no more of them.
 * - Brahman: "add 1 installed non-virus program to the top of your stack":
 *   offered a facedown card that hides a program.
 * - Sherlock 2.0: "add 1 installed program to the bottom of the Runner's
 *   stack": moved a facedown card that hides a program.
 *
 * Each match is played from a scenario through the seats' own moves, and the
 * other seat and a spectator must be shown the same thing at every step,
 * whichever hidden cards are there. The positions differ only in hidden
 * cards, never in how many (CR 10.2.3a).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMatch } from "../../src/match/match.js";
import { setupForOpening } from "../../src/setup/decks.js";
import { checkScenario } from "../../src/setup/scenario.js";
import type { Scenario } from "../../src/setup/scenario.js";

type Seat = "corp" | "runner";
type Role = Seat | "spectator";
interface Legal {
  label: string;
  intent: unknown;
}
/** One side of the board as a reader sees it: a seat's `self` or `opponent`, or a spectator's `corp` or `runner`. */
interface SideSeen {
  credits?: number;
  tags?: number;
  handCount?: number;
  deckCount?: number;
  discardPileCount?: number;
  installed?: unknown[];
}
interface Seen {
  timing?: { label?: string; priority?: string };
  view?: {
    run?: { phase?: string } | null;
    pendingChoice?: unknown;
    self?: SideSeen;
    opponent?: SideSeen;
    corp?: SideSeen;
    runner?: SideSeen;
  };
  legal?: Legal[];
  log?: Array<{ summary?: string }>;
}

/** Which listed move a seat takes: the first label matching, in order. */
type Picks = Record<Seat, RegExp[]>;

/** Where the match stands when `play` asks whether the part under test is over. */
interface Progress {
  runner: string[];
  corp: string[];
  moves: string[];
}

/** The counts a reader sees of one side, and its installed cards without their opaque ids. */
function side(seen: SideSeen | undefined) {
  if (!seen) return null;
  return {
    credits: seen.credits,
    tags: seen.tags,
    hand: seen.handCount,
    deck: seen.deckCount,
    discard: seen.discardPileCount,
    installed: (seen.installed ?? []).map((card) =>
      typeof card === "object" && card !== null ? { ...card, id: undefined } : "card",
    ),
  };
}

/**
 * Play `scenario` with each seat taking its first matching move, until
 * `done` says the part under test is over, and record what each of
 * `readers` sees at every step.
 */
async function play(scenario: Scenario, picks: Picks, readers: readonly Role[], done: (now: Progress) => boolean) {
  const checked = checkScenario(scenario);
  if (!checked.ok) throw new Error(checked.error);
  const match = createMatch({
    setup: setupForOpening({ seed: 7, scenario: checked.scenario } as never),
    scenario: true,
  });
  const seen: Record<string, string[]> = Object.fromEntries(readers.map((r) => [r, []]));
  const moves: string[] = [];
  for (let i = 0; i < 60; i++) {
    for (const role of readers) {
      const shown = match.snapshotForRole(role) as Seen;
      const view = shown.view;
      seen[role]!.push(
        JSON.stringify({
          step: shown.timing?.label,
          priority: shown.timing?.priority,
          run: view?.run?.phase ?? null,
          // The source's id is opaque and differs from match to match.
          choice: view?.pendingChoice ? { ...(view.pendingChoice as object), sourceId: undefined } : null,
          legal: (shown.legal ?? []).map((l) => l.label),
          log: (shown.log ?? []).map((line) => line.summary),
          board: [side(view?.self ?? view?.corp), side(view?.opponent ?? view?.runner)],
          // Card ids (in option ids such as `brahman:<id>`) are opaque too.
        }).replace(/obj[0-9a-f]{16}/g, "obj"),
      );
    }
    const runner = (match.snapshotForRole("runner") as Seen).legal ?? [];
    const corp = (match.snapshotForRole("corp") as Seen).legal ?? [];
    if (done({ runner: runner.map((l) => l.label), corp: corp.map((l) => l.label), moves })) {
      return { seen, moves, match };
    }
    const seat: Seat = runner.length ? "runner" : "corp";
    const legal = seat === "runner" ? runner : corp;
    assert.ok(legal.length, "a seat has a move");
    const pick = picks[seat].map((re) => legal.find((l) => re.test(l.label))).find(Boolean);
    assert.ok(pick, `no move for the ${seat} among: ${legal.map((l) => l.label).join(" | ")}`);
    moves.push(`${seat}: ${pick.label}`);
    await match.submit(match.tokens[seat], `step-${i}`, pick.intent as never);
  }
  throw new Error(`the part under test did not end: ${moves.join(" ; ")}`);
}

/** Once a move matching `move` was played, the active seat's next basic action means it is over. */
const backAfter =
  (move: RegExp, seat: Seat = "runner") =>
  (now: Progress) =>
    now.moves.some((m) => move.test(m)) && now[seat].some((l) => /^Gain 1 credit/i.test(l));

/** The trace each reader saw, and the moves played, for two positions. */
function sameTraces(
  a: Awaited<ReturnType<typeof play>>,
  b: Awaited<ReturnType<typeof play>>,
  readers: readonly Role[],
) {
  for (const role of readers) {
    assert.deepEqual(b.seen[role], a.seen[role], `${role}: ${a.moves.join(" ; ")} vs ${b.moves.join(" ; ")}`);
  }
}

/** The Runner's installed cards by card id, facedown ones marked. */
function runnerInstalled(played: Awaited<ReturnType<typeof play>>) {
  const state = played.match.stateCopy();
  return state.runner.installed.map((id) => `${state.cards[id]!.defId}${state.cards[id]!.faceup ? "" : " (facedown)"}`);
}

const corpSide = (
  hand: string[],
  installed: Scenario["corp"]["installed"] = [],
  deck = ["hedge-fund", "hedge-fund", "hedge-fund"],
) => ({
  identity: "the-syndicate-profit-over-principle",
  credits: 5,
  hand,
  deck,
  installed,
});

/** A Runner whose identity has no ability on runs or installs. */
const runnerSide = (hand: string[], deck = ["sure-gamble", "sure-gamble"]) => ({
  identity: "kate-mac-mccaffrey-digital-tinker",
  credits: 5,
  clicks: 4,
  hand,
  deck,
});

/** Moves that carry a run or an open choice on without choosing anything. */
const carryOn = /^(Pass|Continue|Done|Access a card)/i;
/** Takes nothing from a search or an "any number" choice. */
const none = /(^|: )(None|Done|Find nothing|Decline)$/i;

// --- Fear the Masses -------------------------------------------------------

const fearTheMasses = (grip: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(["hedge-fund"]),
      runner: runnerSide(["fear-the-masses", ...grip]),
    },
    {
      // Kate's prompt names the card played; the reveal is then declined in
      // both positions, since a revealed copy is open information.
      runner: [/^Play Fear the Masses/i, /^Kate .*: Fear the Masses$/i, none, /Breach HQ$/i, carryOn],
      corp: [carryOn],
    },
    ["corp", "spectator"],
    backAfter(/^runner: Play Fear the Masses/i),
  );

test("Fear the Masses: the Corp and a spectator are shown the same thing whether the grip holds another copy or not (CR 10.2.2a, 10.2.2b)", async () => {
  const withCopy = await fearTheMasses(["fear-the-masses"]);
  const without = await fearTheMasses(["sure-gamble"]);
  sameTraces(withCopy, without, ["corp", "spectator"]);
  for (const played of [withCopy, without]) {
    assert.ok(
      played.moves.includes("runner: Fear the Masses: None"),
      "the Runner is asked to reveal, whether the grip holds a copy or not, and reveals none",
    );
  }
});

// --- Paige Piper -----------------------------------------------------------

const paigePiper = (stack: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(["hedge-fund"]),
      runner: runnerSide(["paige-piper", "sure-gamble"], stack),
    },
    {
      runner: [/^Install Paige Piper/i, /Search stack for copies/i, none, carryOn],
      corp: [carryOn],
    },
    ["corp", "spectator"],
    backAfter(/^runner: Install Paige Piper/i),
  );

test("Paige Piper: the Corp and a spectator are shown the same thing whether the stack holds a copy of the installed card or not (CR 10.2.2a, 10.2.2b)", async () => {
  const withCopy = await paigePiper(["sure-gamble", "paige-piper", "sure-gamble"]);
  const without = await paigePiper(["sure-gamble", "sure-gamble", "sure-gamble"]);
  assert.ok(
    withCopy.moves.some((m) => /Search stack for copies/i.test(m)),
    "the Runner chose to search",
  );
  sameTraces(withCopy, without, ["corp", "spectator"]);
  assert.ok(
    without.moves.some((m) => none.test(m.replace(/^runner: /, ""))),
    "with no copy in the stack, the Runner is still asked and finds none",
  );
});

// --- Tech Startup ----------------------------------------------------------

const techStartup = (rd: string[]) =>
  play(
    {
      turn: "corp",
      start: "turn",
      turnNumber: 3,
      corp: corpSide(["hedge-fund"], [{ card: "tech-startup", server: "remote-1", slot: "root", rezzed: true }], rd),
      runner: runnerSide(["sure-gamble"]),
    },
    {
      runner: [carryOn],
      corp: [/^Trash Tech Startup/i, none, carryOn],
    },
    ["runner", "spectator"],
    backAfter(/^corp: Trash Tech Startup/i, "corp"),
  );

test("Tech Startup: the Runner and a spectator are shown the same thing whether R&D holds an asset or not, when the Corp installs none (CR 10.2.2b, 8.7.2e)", async () => {
  const withAsset = await techStartup(["hedge-fund", "pad-campaign", "hedge-fund"]);
  const without = await techStartup(["hedge-fund", "hedge-fund", "hedge-fund"]);
  sameTraces(withAsset, without, ["runner", "spectator"]);
  for (const played of [withAsset, without]) {
    assert.ok(
      played.moves.some((m) => /^corp: Tech Startup: (None|Find nothing)$/i.test(m)),
      "the Corp is asked to search and finds nothing",
    );
  }
});

// --- Emergent Creativity ---------------------------------------------------

const emergentCreativity = (grip: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(["hedge-fund"]),
      runner: runnerSide(["emergent-creativity", ...grip]),
    },
    {
      runner: [
        /^Play Emergent Creativity/i,
        /then search$/i,
        /Trash Corroder/i,
        /Done trashing/i,
        /(^|: )Find nothing$/i,
        carryOn,
      ],
      corp: [carryOn],
    },
    ["corp", "spectator"],
    backAfter(/^runner: Play Emergent Creativity/i),
  );

test("Emergent Creativity: the Corp and a spectator are shown the same thing whether the grip holds another program or not (CR 10.2.2a)", async () => {
  const twoPrograms = await emergentCreativity(["corroder", "gordian-blade"]);
  const oneProgram = await emergentCreativity(["corroder", "sure-gamble"]);
  assert.ok(
    twoPrograms.moves.some((m) => /Trash Corroder/i.test(m)),
    "the Runner trashed a program from the grip",
  );
  sameTraces(twoPrograms, oneProgram, ["corp", "spectator"]);
});

// --- Facedown cards (Apex) -------------------------------------------------

/**
 * Apex installs `facedown` from the grip as its turn begins, then the Runner
 * runs HQ past `ice`. The Corp takes the first of `corpPicks` it is offered.
 */
const apexRun = (facedown: string, ice: string, installed: string[], runnerPicks: RegExp[], corpPicks: RegExp[] = []) =>
  play(
    {
      turn: "runner",
      start: "turn",
      turnNumber: 2,
      corp: corpSide(["hedge-fund"], [{ card: ice, server: "hq", slot: "ice", rezzed: true }]),
      runner: {
        identity: "apex-invasive-predator",
        credits: 5,
        hand: [facedown],
        deck: ["sure-gamble", "sure-gamble"],
        installed: installed.map((card) => ({ card })),
      },
    },
    {
      runner: [/: Install 1 card from grip facedown$/i, /facedown$/i, /^Run HQ/i, ...runnerPicks, carryOn],
      corp: [...corpPicks, carryOn],
    },
    ["runner", "corp", "spectator"],
    backAfter(/^runner: Run HQ/i),
  );

const brahman = (facedown: string) =>
  apexRun(facedown, "ice-wall", ["brahman"], [/^Break subroutine 1 with Brahman/i, /^Add Brahman to top of stack$/i]);

test("Brahman: a facedown card is no program, so it is not offered, and the Corp and a spectator are shown the same thing whatever it hides (CR 8.1.4a, 10.2.2a)", async () => {
  const program = await brahman("corroder");
  const other = await brahman("sure-gamble");
  sameTraces(program, other, ["corp", "spectator"]);
  for (const played of [program, other]) {
    assert.ok(
      played.moves.some((m) => /Break subroutine 1 with Brahman/i.test(m)),
      "Brahman broke a subroutine",
    );
    assert.ok(
      played.seen.runner!.every((line) => !/Add (?!Brahman )[^"]* to top of stack/i.test(line)),
      "the facedown card is not offered",
    );
  }
  assert.ok(runnerInstalled(program).includes("corroder (facedown)"), runnerInstalled(program).join(", "));
  assert.ok(runnerInstalled(other).includes("sure-gamble (facedown)"), runnerInstalled(other).join(", "));
});

const sherlock = (facedown: string) => apexRun(facedown, "sherlock-2-0", [], []);

test("Sherlock 2.0: a facedown card is no program, so it stays installed, and the Corp and a spectator are shown the same thing whatever it hides (CR 8.1.4a, 10.2.2a)", async () => {
  const program = await sherlock("corroder");
  const other = await sherlock("sure-gamble");
  sameTraces(program, other, ["corp", "spectator"]);
  for (const played of [program, other]) {
    assert.ok(played.match.stateCopy().runner.tags > 0, "Sherlock 2.0's subroutines resolved");
  }
  assert.deepEqual(runnerInstalled(program), ["corroder (facedown)"]);
  assert.deepEqual(runnerInstalled(other), ["sure-gamble (facedown)"]);
});

// --- Holmegaard (FX-hidden-sweep-1b) ----------------------------------------

/**
 * Holmegaard: "Trash 1 installed icebreaker." A facedown card has no
 * subtypes (CR 8.1.4a), so with only a facedown card installed there is no
 * icebreaker to trash, whatever the card hides.
 */
const holmegaard = (facedown: string) => apexRun(facedown, "holmegaard", [], [], [/^Holmegaard: Trash /i]);

test("Holmegaard: a facedown card is no icebreaker, so it stays installed, and the Corp and a spectator are shown the same thing whatever it hides (CR 8.1.4a, 10.2.2a)", async () => {
  const breaker = await holmegaard("corroder");
  const other = await holmegaard("sure-gamble");
  sameTraces(breaker, other, ["corp", "spectator"]);
  for (const played of [breaker, other]) {
    assert.ok(
      played.moves.every((m) => !/^corp: Holmegaard: Trash /i.test(m)),
      "the Corp is never offered the facedown card, as there is no icebreaker to trash",
    );
  }
  assert.deepEqual(runnerInstalled(breaker), ["corroder (facedown)"]);
  assert.deepEqual(runnerInstalled(other), ["sure-gamble (facedown)"]);
});
