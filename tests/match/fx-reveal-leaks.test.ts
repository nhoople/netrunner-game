/**
 * Three choices that told a seat what hidden HQ or the grip holds
 * (FX-reveal-leaks; engine fix in the pin this test lands with). Each opened,
 * or offered a count, depending on the hidden cards (CR 10.2.2a, 10.2.2b):
 *
 * - Meeting of Minds: "Reveal any number of cards with the chosen subtype in
 *   your grip": asked only while the grip held one, for "up to" the matches.
 * - Galahad (and Lancelot, Merlin): "you may reveal up to 2 pieces of grail
 *   ice in HQ": asked only while HQ held grail ice, for "up to" one or two.
 * - Plan B: "you may reveal and score an agenda from HQ": asked only while HQ
 *   held an agenda Plan B could score.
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
interface Seen {
  timing?: { label?: string; priority?: string };
  view?: { run?: { phase?: string } | null; pendingChoice?: unknown };
  legal?: Legal[];
  log?: Array<{ summary?: string }>;
}

/** Which listed move a seat takes: the first label matching, in order. */
type Picks = Record<Seat, RegExp[]>;

/**
 * Play `scenario` with each seat taking its first matching move, until
 * `done` says the part under test is over, and record what each of
 * `readers` sees at every step.
 */
async function play(
  scenario: Scenario,
  picks: Picks,
  readers: readonly Role[],
  done: (runnerLabels: string[], steps: number) => boolean,
) {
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
      seen[role]!.push(
        JSON.stringify({
          step: shown.timing?.label,
          priority: shown.timing?.priority,
          run: shown.view?.run?.phase ?? null,
          // The source's id is opaque and differs from match to match.
          choice: shown.view?.pendingChoice ? { ...(shown.view.pendingChoice as object), sourceId: undefined } : null,
          legal: (shown.legal ?? []).map((l) => l.label),
          log: (shown.log ?? []).map((line) => line.summary),
        }),
      );
    }
    const runner = (match.snapshotForRole("runner") as Seen).legal ?? [];
    if (
      done(
        runner.map((l) => l.label),
        i,
      )
    )
      return { seen, moves, match };
    const corp = (match.snapshotForRole("corp") as Seen).legal ?? [];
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

const corpSide = (hand: string[], installed: Scenario["corp"]["installed"] = []) => ({
  identity: "the-syndicate-profit-over-principle",
  credits: 5,
  hand,
  deck: ["hedge-fund", "hedge-fund", "hedge-fund"],
  installed,
});

const runnerSide = (hand: string[]) => ({
  identity: "the-catalyst-convention-breaker",
  credits: 5,
  clicks: 4,
  hand,
  deck: ["sure-gamble", "sure-gamble"],
});

/** After the Runner's first move, its next basic action means the event or run is over. */
const backToActions = (labels: string[], steps: number) => steps > 0 && labels.some((l) => /^Gain 1 credit/i.test(l));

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

// --- Meeting of Minds ------------------------------------------------------

const meetingOfMinds = (grip: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(["hedge-fund"]),
      runner: runnerSide(["meeting-of-minds", ...grip]),
    },
    {
      runner: [
        /^Play Meeting of Minds/i,
        /(^|: )Choose connection$/i,
        /Decline to search/i,
        /(^|: )(None|Done)$/i,
        /Pass|Continue|Done/i,
      ],
      corp: [/Pass|Continue|Done/i],
    },
    ["corp", "spectator"],
    backToActions,
  );

test("Meeting of Minds: the Corp and a spectator are shown the same thing whether the grip holds connection cards or not (CR 10.2.2a, 10.2.2b)", async () => {
  const withTwo = await meetingOfMinds(["kati-jones", "kati-jones"]);
  const withNone = await meetingOfMinds(["sure-gamble", "sure-gamble"]);
  assert.ok(
    withTwo.seen.corp!.some((line) => line.includes('"chooser":"runner"')),
    "a Runner choice is shown open to the Corp",
  );
  sameTraces(withTwo, withNone, ["corp", "spectator"]);
});

test("Meeting of Minds: the Corp and a spectator are shown the same thing whether the grip holds two connection cards or one (CR 10.2.2a, 10.2.2b)", async () => {
  const withTwo = await meetingOfMinds(["kati-jones", "kati-jones"]);
  const withOne = await meetingOfMinds(["kati-jones", "sure-gamble"]);
  sameTraces(withTwo, withOne, ["corp", "spectator"]);
});

// --- Grail ice ------------------------------------------------------------

const grail = (hq: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(hq, [{ card: "galahad", server: "hq", slot: "ice", rezzed: true }]),
      runner: runnerSide(["sure-gamble", "sure-gamble"]),
    },
    {
      runner: [/^Run HQ /, /Let .*fire|Resolve|Pass|Continue|Done|No action/i],
      corp: [/(^|: )(None|Done|Decline)$/i, /Pass|Continue|Done/i],
    },
    ["runner", "spectator"],
    backToActions,
  );

test("Galahad: the Runner and a spectator are shown the same thing whether HQ holds two grail ice or none (CR 10.2.2a, 10.2.2b)", async () => {
  const withTwo = await grail(["lancelot", "merlin", "hedge-fund"]);
  const withNone = await grail(["hedge-fund", "hedge-fund", "hedge-fund"]);
  assert.ok(
    withTwo.seen.runner!.some((line) => line.includes('"chooser":"corp"')),
    "a Corp choice is shown open to the Runner",
  );
  sameTraces(withTwo, withNone, ["runner", "spectator"]);
});

test("Galahad: the Runner and a spectator are shown the same thing whether HQ holds two grail ice or one (CR 10.2.2a, 10.2.2b)", async () => {
  const withTwo = await grail(["lancelot", "merlin", "hedge-fund"]);
  const withOne = await grail(["lancelot", "hedge-fund", "hedge-fund"]);
  sameTraces(withTwo, withOne, ["runner", "spectator"]);
});

// --- Plan B ---------------------------------------------------------------

const planB = (hq: string[]) =>
  play(
    {
      turn: "runner",
      start: "action",
      turnNumber: 2,
      corp: corpSide(hq, [{ card: "plan-b", server: "remote-1", slot: "root", advancements: 2 }]),
      runner: runnerSide(["sure-gamble", "sure-gamble"]),
    },
    {
      runner: [
        /^Run Server 1 |^Run remote-1 |^Run Remote 1 /i,
        /^(Don't trash|No action|Do not trash|Leave)/i,
        /Breach|Access|Pass|Continue|Done/i,
      ],
      corp: [/(^|: )(None|Done|Decline)$/i, /Pass|Continue|Done/i],
    },
    ["runner", "spectator"],
    backToActions,
  );

test("Plan B: the Runner and a spectator are shown the same thing whether HQ holds an agenda Plan B could score or not (CR 10.2.2a, 10.2.2b)", async () => {
  const withAgenda = await planB(["hostile-takeover", "hedge-fund"]);
  const without = await planB(["project-atlas", "hedge-fund"]);
  assert.ok(
    withAgenda.seen.runner!.some((line) => line.includes('"chooser":"corp"')),
    "a Corp choice is shown open to the Runner",
  );
  sameTraces(withAgenda, without, ["runner", "spectator"]);
});

test("Plan B: the Runner and a spectator are shown the same thing whether HQ holds an agenda or no agenda (CR 10.2.2a, 10.2.2b)", async () => {
  const withAgenda = await planB(["hostile-takeover", "hedge-fund"]);
  const without = await planB(["hedge-fund", "hedge-fund"]);
  sameTraces(withAgenda, without, ["runner", "spectator"]);
});
